import type { OrgSettings, OrgSpend } from "@kado/protocol";
import { StoredOrgSettings } from "@kado/protocol";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { monthOf } from "../../../budget";
import type { KadoOrgScope } from "../../../kado-orgs";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { OrgSettingsReader } from "../../../substrate/types/common";
import { round4 } from "../../../substrate/utils/dynamo";

const spendOf = (
  ctx: CoordinatorContext,
  input: {
    readonly scope: KadoOrgScope;
    readonly month: string;
    readonly cap: number | undefined;
    readonly items: ReadonlyArray<{
      readonly org: string;
      readonly item?: StoredTableItem;
    }>;
  },
): OrgSpend => {
  const capUsd = input.cap ?? ctx.defaultCapUsd;

  const githubOrgs = input.items.map(({ org, item }) => ({
    org,
    costUsd: round4(Number(item?.costUsd ?? 0)),
    runs: Number(item?.runs ?? 0),
  }));

  const costUsd = round4(githubOrgs.reduce((sum, g) => sum + g.costUsd, 0));

  const reconciledUsd = round4(
    input.items.reduce((sum, i) => sum + Number(i.item?.reconciledUsd ?? 0), 0),
  );

  const base: OrgSpend = {
    org: input.scope.id,
    month: input.month,
    costUsd,
    runs: githubOrgs.reduce((sum, g) => sum + g.runs, 0),
    capUsd,
    defaultCap: input.cap === undefined,
    percent: capUsd > 0 ? Math.round((costUsd / capUsd) * 100) : 100,
  };

  const withSeed = input.scope.seeded
    ? { ...base, name: input.scope.name, githubOrgs }
    : base;

  return reconciledUsd ? { ...withSeed, reconciledUsd } : withSeed;
};

export const spendItem = async (
  ctx: CoordinatorContext,
  month: string,
  org: string,
) => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.spend(month, org),
    }),
  );

  return Item;
};

export const getOrgSettings = async (
  ctx: CoordinatorContext,
  owner: string,
  scope?: KadoOrgScope,
): Promise<OrgSettings> => {
  const Item = await ctx.kadoOrgs.getScoped(
    scope ?? (await ctx.kadoOrgs.resolve(owner)),
    "SETTINGS",
  );

  return StoredOrgSettings.parse(Item?.settings ?? {});
};

export const spendFor = async (
  ctx: CoordinatorContext,
  scope: KadoOrgScope,
  readOrgSettings?: OrgSettingsReader,
): Promise<OrgSpend> => {
  const month = monthOf(ctx.now());

  const [settings, items] = await Promise.all([
    readOrgSettings
      ? readOrgSettings(scope.id, scope)
      : getOrgSettings(ctx, scope.id, scope),
    Promise.all(
      scope.githubOrgs.map(async (login) => ({
        org: login,
        item: await spendItem(ctx, month, login),
      })),
    ),
  ]);

  return spendOf(ctx, {
    scope,
    month,
    cap: settings.monthlyCapUsd,
    items,
  });
};

export const orgSpend = async (
  ctx: CoordinatorContext,
  org: string,
): Promise<OrgSpend> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "read",
    operation: "orgSpend",
    owner: org,
  });

  return spendFor(ctx, await ctx.kadoOrgs.resolve(org));
};
