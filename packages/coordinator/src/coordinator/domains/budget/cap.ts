import type { OrgSpend } from "@kado/protocol";
import { atCap } from "../../../budget";
import type { KadoOrgScope } from "../../../kado-orgs";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { OrgSettingsReader } from "../../../substrate/types/common";
import { spendFor } from "./spend-view";

const fetchAndCacheSpend = async (
  ctx: CoordinatorContext,
  args: {
    readonly scope: KadoOrgScope;
    readonly seen?: Map<string, OrgSpend>;
    readonly readOrgSettings?: OrgSettingsReader;
  },
): Promise<OrgSpend> => {
  const spend = await spendFor(ctx, args.scope, args.readOrgSettings);

  args.seen?.set(args.scope.pk, spend);

  return spend;
};

const resolveCachedSpend = (
  ctx: CoordinatorContext,
  scope: KadoOrgScope,
  options?: {
    readonly seen?: Map<string, OrgSpend>;
    readonly readOrgSettings?: OrgSettingsReader;
  },
): Promise<OrgSpend> => {
  const seen = options?.seen;
  const cached = seen?.get(scope.pk);

  return cached
    ? Promise.resolve(cached)
    : fetchAndCacheSpend(ctx, {
        scope,
        seen,
        readOrgSettings: options?.readOrgSettings,
      });
};

export const budgetReached = async (
  ctx: CoordinatorContext,
  org: string,
  options?: {
    readonly seen?: Map<string, OrgSpend>;
    readonly readOrgSettings?: OrgSettingsReader;
  },
): Promise<OrgSpend | undefined> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "read",
    operation: "budgetReached",
    owner: org,
  });

  const scope = await ctx.kadoOrgs.kadoOrgFor({ githubOwner: org });
  const spend = await resolveCachedSpend(ctx, scope, options);

  return atCap(spend) ? spend : undefined;
};
