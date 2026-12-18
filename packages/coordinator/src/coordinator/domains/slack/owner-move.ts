import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key, TableKey } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll } from "../../../substrate/middleware/store";
import { tryConditional } from "../../../substrate/utils/conditional";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { getOrgLink } from "./org-links";
import { updateWorkspaceOwners } from "./workspaces";

const buildMovedItem = (item: StoredTableItem, to: string): StoredTableItem => {
  const { pk: _pk, ...rest } = item;
  const baseItem = { ...rest, pk: key.owner(to).pk };

  return "owner" in rest ? { ...baseItem, owner: to.toLowerCase() } : baseItem;
};

const movePartitionItem = async (
  ctx: CoordinatorContext,
  item: StoredTableItem,
  to: string,
): Promise<number> => {
  const itemKey = TableKey.parse(item);
  const nextItem = buildMovedItem(item, to);

  if (itemKey.pk === nextItem.pk) {
    return 0;
  }

  const put = await tryConditional(() =>
    ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: nextItem,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    ),
  );

  await ctx.client.send(
    new DeleteCommand({ TableName: ctx.tableName, Key: itemKey }),
  );

  return put ? 1 : 0;
};

const syncMovedKadoOrg = async (
  ctx: CoordinatorContext,
  input: { readonly from: string; readonly to: string; readonly team: string },
): Promise<void> => {
  const kadoOrg = await ctx.kadoOrgs.kadoOrgFor({ slackTeam: input.team });

  if (!kadoOrg) {
    return;
  }

  if (await ctx.kadoOrgs.getConnection(kadoOrg.id, "github", input.from)) {
    await ctx.kadoOrgs.disconnect(kadoOrg.id, "github", input.from);
  }

  if (!(await ctx.kadoOrgs.getConnection(kadoOrg.id, "github", input.to))) {
    await ctx.kadoOrgs.connect(
      kadoOrg.id,
      { provider: "github", accountId: input.to },
      "move",
    );
  }
};

const findUnlinkedOwner = (
  fromLink: { readonly team: string } | undefined,
  toLink: { readonly team: string } | undefined,
  input: { readonly from: string; readonly to: string; readonly team: string },
): string | undefined => {
  if (fromLink?.team !== input.team) {
    return input.from;
  }

  return toLink?.team !== input.team ? input.to : undefined;
};

const assertLinkedToTeam = async (
  ctx: CoordinatorContext,
  input: { readonly from: string; readonly to: string; readonly team: string },
): Promise<void> => {
  const [fromLink, toLink] = await Promise.all([
    getOrgLink(ctx, input.from),
    getOrgLink(ctx, input.to),
  ]);

  const bad = findUnlinkedOwner(fromLink, toLink, input);

  if (bad) {
    throw new CoordinatorError(
      "bad_request",
      `${bad} isn't linked to this workspace`,
    );
  }
};

export const moveOwner = async (
  ctx: CoordinatorContext,
  input: {
    readonly from: string;
    readonly to: string;
    readonly team: string;
  },
): Promise<number> => {
  await assertLinkedToTeam(ctx, input);

  if (sameIgnoreCase(input.from, input.to)) {
    return 0;
  }

  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": key.owner(input.from).pk },
    ConsistentRead: true,
  });

  const counts = await Promise.all(
    items.map((item) => movePartitionItem(ctx, item, input.to)),
  );

  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.orgLink(input.from),
    }),
  );
  await syncMovedKadoOrg(ctx, input);
  ctx.roles.clear();
  await updateWorkspaceOwners(ctx, input.team, (owners, workspace) =>
    workspace
      ? owners.filter((o) => !sameIgnoreCase(o, input.from))
      : undefined,
  );

  return counts.reduce((sum, n) => sum + n, 0);
};
