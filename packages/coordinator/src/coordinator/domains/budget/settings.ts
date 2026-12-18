import type { OrgSpend } from "@kado/protocol";
import { OrgSettings, StoredOrgSettings } from "@kado/protocol";
import type { PutCommandInput } from "@aws-sdk/lib-dynamodb";
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { KadoOrgScope } from "../../../kado-orgs";
import { key } from "../../../table";
import { auditBudget } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import {
  occCondition,
  occRefOf,
  occVersionOf,
  retryOcc,
} from "../../../substrate/utils/occ";
import { releaseHeld } from "./release";
import { getOrgSettings, spendFor } from "./spend-view";

export const putOrgSettings = async (
  ctx: CoordinatorContext,
  owner: string,
  settings: OrgSettings,
): Promise<OrgSettings> => {
  const parsed = OrgSettings.parse(settings);
  const scope = await ctx.kadoOrgs.resolve(owner);

  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.scoped(scope.pk, "SETTINGS"),
      UpdateExpression:
        "SET #type = :type, #owner = :owner, settings = :settings, updatedAt = :now ADD #v :one",
      ExpressionAttributeNames: {
        "#type": "type",
        "#owner": "owner",
        "#v": "version",
      },
      ExpressionAttributeValues: {
        ":type": "org_settings",
        ":owner": scope.id,
        ":settings": parsed,
        ":now": ctx.now().toISOString(),
        ":one": 1,
      },
    }),
  );

  await releaseHeld(ctx, scope.id);

  return parsed;
};

const settingsPutInput = (
  ctx: CoordinatorContext,
  args: {
    readonly scope: KadoOrgScope;
    readonly next: OrgSettings;
    readonly ownItem: StoredTableItem | undefined;
  },
): PutCommandInput => {
  const version = occVersionOf(args.ownItem);

  return {
    TableName: ctx.tableName,
    Item: {
      ...key.scoped(args.scope.pk, "SETTINGS"),
      type: "org_settings",
      owner: args.scope.id,
      settings: args.next,
      updatedAt: ctx.now().toISOString(),
      version: (version ?? 0) + 1,
    },
    ...occCondition(args.ownItem ? occRefOf(args.ownItem) : undefined),
  };
};

const readCapSettings = async (
  ctx: CoordinatorContext,
  org: string,
  scope: KadoOrgScope,
) => {
  const { Item: ownItem } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.scoped(scope.pk, "SETTINGS"),
      ConsistentRead: true,
    }),
  );

  return {
    ownItem,
    current: ownItem
      ? StoredOrgSettings.parse(ownItem.settings ?? {})
      : await getOrgSettings(ctx, org, scope),
  };
};

const trySetMonthlyCap = async (
  ctx: CoordinatorContext,
  args: {
    readonly org: string;
    readonly scope: KadoOrgScope;
    readonly usd: number;
  },
): Promise<OrgSettings> => {
  const { ownItem, current } = await readCapSettings(ctx, args.org, args.scope);
  const next = OrgSettings.parse({ ...current, monthlyCapUsd: args.usd });

  await ctx.client.send(
    new PutCommand(settingsPutInput(ctx, { scope: args.scope, next, ownItem })),
  );

  return next;
};

export const setMonthlyCap = async (
  ctx: CoordinatorContext,
  org: string,
  usd: number,
): Promise<OrgSpend> => {
  await auditBudget(ctx, {
    action: "write",
    operation: "setMonthlyCap",
    owner: org,
  });

  const scope = await ctx.kadoOrgs.resolve(org);

  const saved = await retryOcc(`settings for ${scope.id}`, () =>
    trySetMonthlyCap(ctx, { org, scope, usd }),
  );

  await releaseHeld(ctx, scope.id);

  return spendFor(ctx, scope, () => Promise.resolve(saved));
};
