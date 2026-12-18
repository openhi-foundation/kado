import type { RepositorySettings } from "@kado/protocol";
import {
  AssignmentStateSchema,
  isTerminal,
  TERMINAL_STATES,
} from "@kado/protocol";
import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { orgOf } from "../../../budget";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { itemsOfType, key } from "../../../table";
import { auditTask } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { scanType } from "../../../substrate/middleware/store";
import type { RepositoryRecord } from "../../../substrate/types/common";
import {
  readRepository,
  tryReadRepository,
} from "../../../substrate/types/readers";
import { sameIgnoreCase } from "../../../substrate/utils/strings";

const OptionalString = z.string().optional().catch(undefined);

const LiveAssignmentState = AssignmentStateSchema.optional().catch(undefined);

export const putRepository = async (
  ctx: CoordinatorContext,
  name: string,
  settings: RepositorySettings,
): Promise<RepositoryRecord> => {
  const record: RepositoryRecord = {
    name,
    settings,
    updatedAt: ctx.now().toISOString(),
  };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...key.repository(name), type: "repository", ...record },
    }),
  );

  return record;
};

export const getRepository = async (
  ctx: CoordinatorContext,
  name: string,
): Promise<RepositoryRecord | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.repository(name) }),
  );

  return Item?.settings ? readRepository(Item) : undefined;
};

export const listRepositories = async (
  ctx: CoordinatorContext,
): Promise<Array<RepositoryRecord>> => {
  const items = await scanType(ctx, "repository");

  const repos = items.flatMap((item) => {
    const repo = item.settings ? tryReadRepository(item) : undefined;

    return repo ? [repo] : [];
  });

  return repos.toSorted((a, b) => a.name.localeCompare(b.name));
};

export const removeRepository = async (
  ctx: CoordinatorContext,
  name: string,
): Promise<void> => {
  try {
    await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.repository(name),
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw new CoordinatorError("not_found", `no settings for ${name}`);
    }

    throw error;
  }
};

const extractOwnerRepos = (
  items: ReadonlyArray<StoredTableItem>,
  field: "name" | "repository",
  owner: string,
): Array<string> =>
  items.flatMap((item) => {
    const value = OptionalString.parse(item[field]);

    return value !== undefined && sameIgnoreCase(orgOf(value), owner)
      ? [value]
      : [];
  });

const scanRepoSources = (ctx: CoordinatorContext) => {
  const terminalPlaceholders = TERMINAL_STATES.map((_, i) => `:t${i}`);

  const terminalValues = Object.fromEntries(
    TERMINAL_STATES.map((state, i) => [`:t${i}`, state]),
  );

  return Promise.all([
    itemsOfType(ctx.client, ctx.tableName, "repository", {
      projection: "#name",
      names: { "#name": "name" },
      filter: "attribute_exists(settings)",
    }),
    itemsOfType(ctx.client, ctx.tableName, "pull_request", {
      projection: "repository",
      filter: "attribute_exists(repository)",
    }),
    itemsOfType(ctx.client, ctx.tableName, "slack_channel", {
      projection: "repository",
      filter: "attribute_exists(repository)",
    }),
    itemsOfType(ctx.client, ctx.tableName, "assignment", {
      projection: "#state, repository",
      names: { "#state": "state" },
      filter: `attribute_exists(repository) AND NOT (#state IN (${terminalPlaceholders.join(", ")}))`,
      values: terminalValues,
    }),
  ]);
};

export const collectRepositoryNames = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<Array<string>> => {
  const [repos, pulls, channels, assignments] = await scanRepoSources(ctx);

  const liveAssignments = assignments.filter((item) => {
    const state = LiveAssignmentState.parse(item.state);

    return state !== undefined && !isTerminal(state);
  });

  return [
    ...new Set([
      ...extractOwnerRepos(repos, "name", owner),
      ...extractOwnerRepos(pulls, "repository", owner),
      ...extractOwnerRepos(channels, "repository", owner),
      ...extractOwnerRepos(liveAssignments, "repository", owner),
    ]),
  ].toSorted();
};

export const repositoriesOf = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<Array<string>> => {
  await auditTask(ctx, { operation: "repositoriesOf", action: "read", owner });

  return collectRepositoryNames(ctx, owner);
};
