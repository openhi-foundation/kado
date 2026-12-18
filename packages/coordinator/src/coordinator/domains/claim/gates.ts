import type { OrgSpend } from "@kado/protocol";
import { sizeNeeded } from "@kado/protocol";
import { orgOf } from "../../../budget";
import type { modelsOfWork, pickRun, roleOfWork } from "../../../roles";
import { headStartOf } from "../../../roles";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { queuedAt } from "../../../substrate/utils/dynamo";
import { budgetReached } from "../budget/cap";
import { holdForBudget } from "../budget/holds";
import { selectCentralHooksPick } from "./central-hooks";
import { resolveLoopAndHooksSafely } from "./central-hooks-policy";
import type { ClaimContext } from "./context";
import { matchesClaim } from "./matching";

const budgetTierAndModel = (
  reached: OrgSpend | undefined,
  candidate: AssignmentRecord,
) => ({
  reached,
  tier: reached ? ("small" as const) : candidate.tier,
  model: reached ? undefined : candidate.model,
});

export const checkBudgetAndMatch = async (
  ctx: ClaimContext,
  candidate: AssignmentRecord,
) => {
  const reached = await budgetReached(ctx.deps, orgOf(candidate.repository), {
    seen: ctx.caches.budgets,
    readOrgSettings: ctx.caches.readOrgSettings,
  });

  if (reached && candidate.kind !== "converse") {
    await holdForBudget(ctx.deps, candidate, reached);

    return undefined;
  }

  const matches = matchesClaim({
    candidate,
    request: ctx.asked,
    member: Boolean(ctx.member),
  });

  return matches ? budgetTierAndModel(reached, candidate) : undefined;
};

const hasPoolWorker = (ctx: ClaimContext): boolean =>
  Boolean(ctx.worker.poolId) && Boolean(ctx.pool);

const isPoolFreeHeadStartCandidate = (
  ctx: ClaimContext,
  args: {
    readonly picked: NonNullable<ReturnType<typeof pickRun>>;
    readonly localAllowed: boolean;
    readonly free: boolean;
  },
): boolean =>
  args.free &&
  args.localAllowed &&
  args.picked.model?.cost !== "free" &&
  hasPoolWorker(ctx);

export const shouldDeferForFreeHeadStart = async (
  ctx: ClaimContext,
  args: {
    readonly candidate: AssignmentRecord;
    readonly rawItem: StoredTableItem;
    readonly role: ReturnType<typeof roleOfWork>;
    readonly picked: NonNullable<ReturnType<typeof pickRun>>;
    readonly localAllowed: boolean;
    readonly free: boolean;
  },
): Promise<boolean> => {
  if (!isPoolFreeHeadStartCandidate(ctx, args) || !ctx.pool) {
    return false;
  }

  const elapsed = ctx.deps.now().getTime() - queuedAt(args.rawItem);

  if (elapsed >= headStartOf(ctx.pool, args.candidate)) {
    return false;
  }

  return ctx.caches.localWaiting(sizeNeeded(args.role, args.candidate.tier));
};

export const resolveCentralPick = async (
  ctx: ClaimContext,
  args: {
    readonly candidate: AssignmentRecord;
    readonly role: ReturnType<typeof roleOfWork>;
    readonly models: ReturnType<typeof modelsOfWork>;
    readonly localAllowed: boolean;
    readonly image: string | undefined;
    readonly initialPick: NonNullable<ReturnType<typeof pickRun>>;
  },
) => {
  const [loopOrgSettings, loopRepoRecord] = await Promise.all([
    ctx.caches.readOrgSettings(orgOf(args.candidate.repository)),
    ctx.caches.readRepository(args.candidate.repository),
  ]);

  const loopAndHooks = resolveLoopAndHooksSafely(
    args.candidate.assignmentId,
    args.candidate.repository,
    {
      orgSettings: loopOrgSettings,
      repoSettings: loopRepoRecord?.settings,
      kind: args.candidate.kind ?? "code",
    },
  );

  if (!loopAndHooks) {
    return undefined;
  }

  const { able, asked } = ctx;
  const { role, candidate, models, localAllowed, image } = args;

  const picked = selectCentralHooksPick(
    { role, candidate, models, able, asked, localAllowed, image, loopAndHooks },
    args.initialPick,
  );

  return picked ? { picked, loopAndHooks } : undefined;
};
