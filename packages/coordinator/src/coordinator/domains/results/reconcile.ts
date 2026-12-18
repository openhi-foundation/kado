import type {
  ReconcileRequest,
  ReconcileResponse,
  Usage,
} from "@kado/protocol";
import { ACTIVE_STATES, isTerminal } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import { auditLeaseWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkerRecord } from "../../../substrate/types/org";
import { countLateUsage, priced } from "../spend/metering";
import { getAssignment } from "../tasks/queries";
import { markAbandoned } from "./bundles";
import { acceptReconciledResult, reconcileHandback } from "./handback";
import { requireWorkerAttempt } from "./report";
import type { ReconcileContext } from "./types";

const activeReconcileContext = (args: {
  readonly assignmentId: string;
  readonly assignment: AssignmentRecord;
  readonly request: ReconcileRequest;
  readonly usage: Usage | undefined;
}): ReconcileContext => ({
  ...args,
  condition:
    "generation = :gen AND currentAttemptId = :att AND #state IN (:r, :s0, :s1, :s2)",
  names: { "#state": "state" },
  values: {
    ":gen": args.assignment.generation,
    ":att": args.request.attemptId,
    ":r": "reconciliation_required",
    ":s0": ACTIVE_STATES[0],
    ":s1": ACTIVE_STATES[1],
    ":s2": ACTIVE_STATES[2],
  },
});

const resolveEarlyReconcile = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignment: AssignmentRecord;
    readonly attemptId: string;
    readonly finishedAt?: string;
    readonly usage: Usage | undefined;
  },
): Promise<ReconcileResponse | undefined> => {
  if (args.finishedAt) {
    return { decision: "already_final", state: args.assignment.state };
  }

  if (isTerminal(args.assignment.state)) {
    await countLateUsage(ctx, {
      assignment: args.assignment,
      attemptId: args.attemptId,
      usage: args.usage,
    });

    return { decision: "already_final", state: args.assignment.state };
  }

  if (args.assignment.currentAttemptId !== args.attemptId) {
    await markAbandoned(ctx, args.assignment.assignmentId, args.attemptId);
    await countLateUsage(ctx, {
      assignment: args.assignment,
      attemptId: args.attemptId,
      usage: args.usage,
    });

    return { decision: "superseded", state: args.assignment.state };
  }

  return undefined;
};

const dispatchReconcile = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly assignment: AssignmentRecord;
    readonly request: ReconcileRequest;
    readonly usage: Usage | undefined;
  },
): Promise<ReconcileResponse> => {
  const reconcileCtx = activeReconcileContext(args);

  if (args.request.result) {
    const finished = args.usage
      ? {
          ...args.request.result,
          usage: args.usage,
          attemptId: args.request.attemptId,
        }
      : { ...args.request.result, attemptId: args.request.attemptId };

    return acceptReconciledResult(ctx, reconcileCtx, finished);
  }

  return reconcileHandback(ctx, args.worker, reconcileCtx);
};

const loadReconcileTargets = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly attemptId: string;
  },
) => {
  const attempt = await requireWorkerAttempt(ctx, args);
  const assignment = await getAssignment(ctx, args.assignmentId);

  if (!assignment) {
    throw new CoordinatorError("not_found", "no such attempt for this worker");
  }

  return { attempt, assignment };
};

export const reconcile = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly request: ReconcileRequest;
  },
): Promise<ReconcileResponse> => {
  await auditLeaseWrite(ctx, "reconcile", args.assignmentId);

  const { attempt, assignment } = await loadReconcileTargets(ctx, {
    worker: args.worker,
    assignmentId: args.assignmentId,
    attemptId: args.request.attemptId,
  });

  const usage = await priced(
    ctx,
    args.request.result?.usage ?? args.request.usage,
    attempt.model,
  );

  const early = await resolveEarlyReconcile(ctx, {
    assignment,
    attemptId: args.request.attemptId,
    finishedAt: attempt.finishedAt,
    usage,
  });

  return early ?? dispatchReconcile(ctx, { ...args, assignment, usage });
};
