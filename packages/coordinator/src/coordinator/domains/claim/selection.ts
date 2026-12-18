import { LOCAL_AGENT } from "@kado/protocol";
import {
  imageForRole,
  modelsOfWork,
  pickRun,
  prefersFree,
  roleOfWork,
} from "../../../roles";
import type { ResolvedLoopAndHooks } from "../../../workflows/agent-loop-config";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { tryReadAssignment } from "../../../substrate/types/readers";
import type { CandidateSelection, ClaimContext } from "./context";
import {
  checkBudgetAndMatch,
  resolveCentralPick,
  shouldDeferForFreeHeadStart,
} from "./gates";
import { matchesClaim } from "./matching";

const hasSlotForCandidate = (ctx: ClaimContext, candidate: AssignmentRecord) =>
  ctx.member || candidate.kind === "converse"
    ? Promise.resolve(true)
    : ctx.roomForOther();

const resolveRunModel = (
  ctx: ClaimContext,
  picked: NonNullable<ReturnType<typeof pickRun>>,
): string | undefined =>
  (picked.agent === LOCAL_AGENT ? ctx.request.localModel?.model : undefined) ??
  picked.model?.model;

const buildSelectionIfPolicyMatches = (
  ctx: ClaimContext,
  args: {
    readonly candidate: AssignmentRecord;
    readonly rawItem: StoredTableItem;
    readonly budget: NonNullable<
      Awaited<ReturnType<typeof checkBudgetAndMatch>>
    >;
    readonly role: ReturnType<typeof roleOfWork>;
    readonly picked: NonNullable<ReturnType<typeof pickRun>>;
    readonly loopAndHooks: ResolvedLoopAndHooks;
  },
): CandidateSelection | undefined => {
  const policyOk = matchesClaim({
    candidate: args.candidate,
    request: ctx.asked,
    member: Boolean(ctx.member),
    policy: {
      loopAndHooks: args.loopAndHooks,
      pickedAgent: args.picked.agent,
      anyAgent: Boolean(ctx.able.anyAgent),
    },
  });

  if (!policyOk) {
    return undefined;
  }

  return {
    candidate: args.candidate,
    rawItem: args.rawItem,
    reached: args.budget.reached,
    tier: args.budget.tier,
    model: args.budget.model,
    role: args.role,
    picked: args.picked,
    runModel: resolveRunModel(ctx, args.picked),
    loopAndHooks: args.loopAndHooks,
  };
};

const finalizeSelection = async (
  ctx: ClaimContext,
  args: {
    readonly candidate: AssignmentRecord;
    readonly rawItem: StoredTableItem;
    readonly budget: NonNullable<
      Awaited<ReturnType<typeof checkBudgetAndMatch>>
    >;
    readonly role: ReturnType<typeof roleOfWork>;
    readonly models: ReturnType<typeof modelsOfWork>;
    readonly localAllowed: boolean;
    readonly picked: NonNullable<ReturnType<typeof pickRun>>;
    readonly loopAndHooks: ResolvedLoopAndHooks;
  },
): Promise<CandidateSelection | undefined> => {
  const defer = await shouldDeferForFreeHeadStart(ctx, {
    candidate: args.candidate,
    rawItem: args.rawItem,
    role: args.role,
    picked: args.picked,
    localAllowed: args.localAllowed,
    free: prefersFree(args.role, args.models),
  });

  return defer ? undefined : buildSelectionIfPolicyMatches(ctx, args);
};

const resolveCandidatePick = async (
  ctx: ClaimContext,
  candidate: AssignmentRecord,
) => {
  const role = roleOfWork(candidate);
  const models = modelsOfWork(candidate);
  const localAllowed = !(await ctx.caches.localStopped(candidate.repository));
  const image = imageForRole(ctx.pool, role, candidate.roleImage);

  const initialPick = pickRun(role, candidate, models, ctx.able, {
    localAllowed,
    image,
  });

  if (!initialPick) {
    return undefined;
  }

  const central = await resolveCentralPick(ctx, {
    candidate,
    role,
    models,
    localAllowed,
    image,
    initialPick,
  });

  return central ? { role, models, localAllowed, ...central } : undefined;
};

const checkCandidateEligibility = async (
  ctx: ClaimContext,
  rawItem: StoredTableItem,
) => {
  const candidate = tryReadAssignment(rawItem);

  if (!candidate) {
    return undefined;
  }

  const budget = await checkBudgetAndMatch(ctx, candidate);

  if (!budget || !(await hasSlotForCandidate(ctx, candidate))) {
    return undefined;
  }

  return { candidate, budget };
};

export const selectCandidateRun = async (
  ctx: ClaimContext,
  rawItem: StoredTableItem,
): Promise<CandidateSelection | undefined> => {
  const eligible = await checkCandidateEligibility(ctx, rawItem);

  const picked = eligible
    ? await resolveCandidatePick(ctx, eligible.candidate)
    : undefined;

  return eligible && picked
    ? finalizeSelection(ctx, {
        candidate: eligible.candidate,
        rawItem,
        budget: eligible.budget,
        ...picked,
      })
    : undefined;
};
