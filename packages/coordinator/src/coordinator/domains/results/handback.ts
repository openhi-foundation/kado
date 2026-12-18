import type { ReconcileResponse, ResultRequest } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkerRecord } from "../../../substrate/types/org";
import { biggerPool } from "../../../pools/bigger-pool";
import { spendAdd } from "../spend/metering";
import {
  diffBaseForCarry,
  loadAnsweredHandback,
  nextHandbackCounts,
  resolveWaitCarryResume,
} from "./assignment-transitions";
import { finishAttempt } from "./finish";
import { sendFinishTx } from "./finish-updates";
import {
  buildContinueFrom,
  buildStoppedResult,
  stoppedOutcome,
  stopReasonForHandback,
  uploadPartialArtifacts,
} from "./partials";
import {
  buildAbandonedAttemptUpdate,
  buildRequeueAssignmentUpdate,
  isWaitHandback,
} from "./reconcile-partial";
import type { ReconcileContext } from "./types";

const reconcileConflict = async (): Promise<never> => {
  throw new CoordinatorError(
    "conflict",
    "the assignment changed while reconciling; retry",
  );
};

export const acceptReconciledResult = async (
  ctx: CoordinatorContext,
  reconcileCtx: ReconcileContext,
  result: Omit<ResultRequest, "generation">,
): Promise<ReconcileResponse> => ({
  decision: "accepted",
  state: (
    await finishAttempt(ctx, {
      assignmentId: reconcileCtx.assignmentId,
      result,
      condition: reconcileCtx.condition,
      names: reconcileCtx.names,
      values: reconcileCtx.values,
      onConflict: reconcileConflict,
    })
  ).state,
});

type PartialArtifacts = Awaited<ReturnType<typeof uploadPartialArtifacts>>;

interface HandbackRequeueArgs extends PartialArtifacts {
  readonly reconcileCtx: ReconcileContext;
  readonly continueFrom: ReturnType<typeof buildContinueFrom>;
  readonly bigger: Awaited<ReturnType<typeof biggerPool>>;
  readonly counts: { readonly timeLimits: number; readonly lost: number };
}

const attemptHandbackRequeue = async (
  ctx: CoordinatorContext,
  args: HandbackRequeueArgs,
): Promise<boolean> => {
  const { reconcileCtx, continueFrom } = args;

  const resume = isWaitHandback(reconcileCtx.assignment)
    ? await resolveWaitCarryResume(
        ctx,
        reconcileCtx.assignment,
        diffBaseForCarry(reconcileCtx.assignment, continueFrom),
      )
    : undefined;

  const now = ctx.now().toISOString();

  return sendFinishTx(ctx, [
    buildRequeueAssignmentUpdate(ctx, {
      ctx: reconcileCtx,
      continueFrom,
      bigger: args.bigger,
      resume,
      ...args.counts,
      now,
    }),
    buildAbandonedAttemptUpdate(ctx, {
      ctx: reconcileCtx,
      partial: args.partial,
      partialWorkspace: args.partialWorkspace,
      now,
    }),
    spendAdd(ctx, {
      repository: reconcileCtx.assignment.repository,
      usage: reconcileCtx.usage,
      now,
    }),
  ]);
};

const requeueWithPartial = async (
  ctx: CoordinatorContext,
  reconcileCtx: ReconcileContext,
  counts: { readonly timeLimits: number; readonly lost: number },
): Promise<ReconcileResponse> => {
  const { partial, partialWorkspace } = await uploadPartialArtifacts(
    ctx,
    reconcileCtx.assignmentId,
    reconcileCtx.request,
  );

  const continueFrom = buildContinueFrom({
    repository: reconcileCtx.assignment.repository,
    partial,
    partialWorkspace,
    earlier: reconcileCtx.assignment.continueFrom,
  });

  const bigger =
    reconcileCtx.request.handback === "time_limit"
      ? await biggerPool(ctx, reconcileCtx.assignment)
      : undefined;

  const base = { continueFrom, partial, partialWorkspace, bigger, counts };

  if (await attemptHandbackRequeue(ctx, { ...base, reconcileCtx })) {
    return { decision: "requeued", state: "queued" };
  }

  const retryCtx = await loadAnsweredHandback(ctx, reconcileCtx);

  return retryCtx &&
    (await attemptHandbackRequeue(ctx, { ...base, reconcileCtx: retryCtx }))
    ? { decision: "requeued", state: "queued" }
    : reconcileConflict();
};

export const reconcileHandback = (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  reconcileCtx: ReconcileContext,
): Promise<ReconcileResponse> => {
  const early = stoppedOutcome(reconcileCtx.assignment);

  if (early) {
    return acceptReconciledResult(ctx, reconcileCtx, {
      ...buildStoppedResult(worker, reconcileCtx, early.summary),
      outcome: early,
    });
  }

  const counts = nextHandbackCounts(reconcileCtx);

  const stopFor = stopReasonForHandback(
    reconcileCtx.request,
    counts.timeLimits,
    counts.lost,
  );

  return stopFor
    ? acceptReconciledResult(
        ctx,
        reconcileCtx,
        buildStoppedResult(worker, reconcileCtx, stopFor),
      )
    : requeueWithPartial(ctx, reconcileCtx, counts);
};
