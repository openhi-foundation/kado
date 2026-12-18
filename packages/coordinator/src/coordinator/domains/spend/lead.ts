import type { Usage } from "@kado/protocol";
import { leadBudgetUsd, leadNearBudget } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { monthOf } from "../../../budget";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { getOrgSettings, spendItem } from "../budget/spend-view";
import { priced, spendAdd } from "./metering";

export const countLeadCall = async (
  ctx: CoordinatorContext,
  org: string,
  usage: Usage,
): Promise<void> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "countLeadCall",
    owner: org,
  });

  const resolved = await priced(ctx, usage);

  await ctx.client.send(
    new UpdateCommand(
      spendAdd(ctx, {
        repository: `${org}/_lead`,
        usage: resolved,
        now: ctx.now().toISOString(),
        runs: 0,
        leadUsd: resolved.costUsd ?? 0,
      }).Update,
    ),
  );
};

export const leadSpend = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<{
  readonly spentUsd: number;
  readonly budgetUsd: number;
  readonly near: boolean;
  readonly over: boolean;
}> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "read",
    operation: "leadSpend",
    owner,
  });

  const scope = await ctx.kadoOrgs.kadoOrgFor({ githubOwner: owner });
  const month = monthOf(ctx.now());

  const [settings, items] = await Promise.all([
    getOrgSettings(ctx, scope.id, scope),
    Promise.all(scope.githubOrgs.map((login) => spendItem(ctx, month, login))),
  ]);

  const spentUsd = items.reduce((sum, i) => sum + Number(i?.leadUsd ?? 0), 0);
  const budgetUsd = leadBudgetUsd(settings, ctx.defaultCapUsd);

  return {
    spentUsd,
    budgetUsd,
    near: leadNearBudget(spentUsd, settings, ctx.defaultCapUsd),
    over: spentUsd >= budgetUsd,
  };
};
