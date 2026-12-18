import type { SlackWorkspaceSettings } from "@kado/protocol";
import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key, TableKey } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll, scanType } from "../../../substrate/middleware/store";
import { getItem } from "../../../substrate/utils/dynamo";
import {
  readSlackChannels,
  readSlackWorkspace,
  readSlackWorkspaces,
} from "../../../substrate/types/readers";
import type { SlackWorkspaceRecord } from "../../../substrate/types/slack";

export const putSlackWorkspace = async (
  ctx: CoordinatorContext,
  team: string,
  settings: SlackWorkspaceSettings,
): Promise<SlackWorkspaceRecord> => {
  const record: SlackWorkspaceRecord = {
    team,
    ...settings,
    owners: settings.owners.map((o) => o.toLowerCase()),
    updatedAt: ctx.now().toISOString(),
  };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.slackWorkspace(team),
        type: "slack_workspace",
        ...record,
      },
    }),
  );

  return record;
};

export const getSlackWorkspace = (
  ctx: CoordinatorContext,
  team: string,
): Promise<SlackWorkspaceRecord | undefined> =>
  getItem(ctx, key.slackWorkspace(team), true).then((item) =>
    item ? readSlackWorkspace(item) : undefined,
  );

export const updateWorkspaceOwners = async (
  ctx: CoordinatorContext,
  team: string,
  change: (
    owners: ReadonlyArray<string>,
    workspace: SlackWorkspaceRecord | undefined,
  ) => ReadonlyArray<string> | undefined,
): Promise<void> => {
  const workspace = await getSlackWorkspace(ctx, team);
  const owners = change(workspace ? workspace.owners : [], workspace);

  if (!owners) {
    return;
  }

  const name = workspace?.name;

  await putSlackWorkspace(
    ctx,
    team,
    name ? { owners: [...owners], name } : { owners: [...owners] },
  );
};

export const listSlackWorkspaces = async (ctx: CoordinatorContext) => {
  const [teams, channels] = await Promise.all([
    scanType(ctx, "slack_workspace").then(readSlackWorkspaces),
    scanType(ctx, "slack_channel").then(readSlackChannels),
  ]);

  return teams
    .toSorted((a, b) => a.team.localeCompare(b.team))
    .map((t) => ({
      ...t,
      channels: channels.filter((c) => c.team === t.team),
    }));
};

export const removeSlackWorkspace = async (
  ctx: CoordinatorContext,
  team: string,
): Promise<void> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": key.slackWorkspace(team).pk },
    ConsistentRead: true,
  });

  if (items.length === 0) {
    throw new CoordinatorError("not_found", `${team} is not served`);
  }

  await Promise.all(
    items.map((item) =>
      ctx.client.send(
        new DeleteCommand({
          TableName: ctx.tableName,
          Key: TableKey.parse(item),
        }),
      ),
    ),
  );
};
