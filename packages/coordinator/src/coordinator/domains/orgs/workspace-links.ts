import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { OrgLinkRecord } from "../../../substrate/types/org";
import { tryConditional } from "../../../substrate/utils/conditional";
import { getOrgLink } from "../slack/org-links";
import { updateWorkspaceOwners } from "../slack/workspaces";

const putOrgLinkIfUnclaimed = async (
  ctx: CoordinatorContext,
  input: {
    readonly login: string;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<boolean> => {
  const record: OrgLinkRecord = {
    org: input.login,
    team: input.team,
    linkedBy: input.linkedBy,
    linkedAt: ctx.now().toISOString(),
  };

  return tryConditional(
    async () => {
      await ctx.client.send(
        new PutCommand({
          TableName: ctx.tableName,
          Item: { ...key.orgLink(input.login), type: "org_link", ...record },
          ConditionExpression: "attribute_not_exists(pk) OR team = :team",
          ExpressionAttributeValues: { ":team": input.team },
        }),
      );

      return true;
    },
    () => false,
  );
};

const ensureOrgLink = async (
  ctx: CoordinatorContext,
  input: {
    readonly login: string;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<boolean> => {
  const link = await getOrgLink(ctx, input.login);

  return link ? link.team === input.team : putOrgLinkIfUnclaimed(ctx, input);
};

export const linkWorkspace = async (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<void> => {
  const login = input.org.toLowerCase();

  const ok = await ensureOrgLink(ctx, {
    login,
    team: input.team,
    linkedBy: input.linkedBy,
  });

  if (ok) {
    await updateWorkspaceOwners(ctx, input.team, (owners) =>
      owners.includes(login) ? undefined : [...owners, login],
    );
  }
};

const deleteOrgLinkIfTeam = async (
  ctx: CoordinatorContext,
  login: string,
  team: string,
): Promise<void> => {
  const link = await getOrgLink(ctx, login);

  if (link?.team !== team) {
    return;
  }

  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.orgLink(login),
    }),
  );
};

export const unlinkWorkspace = async (
  ctx: CoordinatorContext,
  org: string,
  team: string,
): Promise<void> => {
  const login = org.toLowerCase();

  await deleteOrgLinkIfTeam(ctx, login, team);

  await updateWorkspaceOwners(ctx, team, (owners) =>
    owners.includes(login) ? owners.filter((o) => o !== login) : undefined,
  );
};
