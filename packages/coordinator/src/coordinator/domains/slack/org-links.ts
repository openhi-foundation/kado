import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { OrgLinkRecord } from "../../../substrate/types/org";
import { readOrgLink, readOrgLinks } from "../../../substrate/types/readers";
import { sendOrThrow } from "../../../substrate/utils/conditional";
import { getItem } from "../../../substrate/utils/dynamo";
import { ensureTeamKadoOrg } from "./kado-org";
import { updateWorkspaceOwners } from "./workspaces";

export const getOrgLink = async (
  ctx: CoordinatorContext,
  org: string,
): Promise<OrgLinkRecord | undefined> => {
  const Item = await getItem(ctx, key.orgLink(org));

  return Item ? readOrgLink(Item) : undefined;
};

export const listOrgLinks = async (
  ctx: CoordinatorContext,
): Promise<Array<OrgLinkRecord>> =>
  readOrgLinks(await scanType(ctx, "org_link"));

const writeOrgLink = async (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<OrgLinkRecord> => {
  const record: OrgLinkRecord = {
    org: input.org.toLowerCase(),
    team: input.team,
    linkedBy: input.linkedBy,
    linkedAt: ctx.now().toISOString(),
  };

  await sendOrThrow(
    () =>
      ctx.client.send(
        new PutCommand({
          TableName: ctx.tableName,
          Item: { ...key.orgLink(input.org), type: "org_link", ...record },
          ConditionExpression: "attribute_not_exists(pk) OR team = :team",
          ExpressionAttributeValues: { ":team": input.team },
        }),
      ),
    () =>
      new CoordinatorError(
        "conflict",
        `${input.org} belongs to another workspace`,
      ),
  );

  return record;
};

const assertOrgLinkNotSeededElsewhere = async (
  ctx: CoordinatorContext,
  org: string,
  team: string,
): Promise<void> => {
  const existingId = (await ctx.kadoOrgs.kadoOrgFor({ slackTeam: team }))?.id;
  const current = await ctx.kadoOrgs.kadoOrgFor({ githubOwner: org });

  if (current.seeded && current.id !== existingId) {
    throw new CoordinatorError(
      "conflict",
      `${org.toLowerCase()} belongs to another Kado org`,
    );
  }
};

const assertOrgLinkAvailable = async (
  ctx: CoordinatorContext,
  org: string,
  team: string,
): Promise<void> => {
  const linked = await getOrgLink(ctx, org);

  if (linked && linked.team !== team) {
    throw new CoordinatorError(
      "conflict",
      `${org} belongs to another workspace`,
    );
  }

  await assertOrgLinkNotSeededElsewhere(ctx, org, team);
};

export const linkOrg = async (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly team: string;
    readonly linkedBy: string;
  },
): Promise<OrgLinkRecord> => {
  await assertOrgLinkAvailable(ctx, input.org, input.team);

  const kadoOrg = await ensureTeamKadoOrg(ctx, input);

  await ctx.kadoOrgs.connect(
    kadoOrg,
    { provider: "github", accountId: input.org },
    input.linkedBy,
  );
  ctx.roles.clear();

  const record = await writeOrgLink(ctx, input);

  await updateWorkspaceOwners(ctx, input.team, (owners) => [
    ...new Set([...owners, input.org.toLowerCase()]),
  ]);

  return record;
};
