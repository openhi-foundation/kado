import type { LeaseRef } from "@kado/protocol";
import { ACTIVE_STATES, isActive } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkerRecord } from "../../../substrate/types/org";
import { describeAssignment, getAssignment } from "../tasks/queries";

export const fence = (worker: WorkerRecord, lease: LeaseRef) => ({
  condition:
    "generation = :gen AND leaseOwner = :w AND currentAttemptId = :att AND #state IN (:s0, :s1, :s2)",
  names: { "#state": "state" },
  values: {
    ":gen": lease.generation,
    ":w": worker.workerId,
    ":att": lease.attemptId,
    ":s0": ACTIVE_STATES[0],
    ":s1": ACTIVE_STATES[1],
    ":s2": ACTIVE_STATES[2],
  },
});

export const staleOwner = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<CoordinatorError> => {
  const current = await getAssignment(ctx, assignmentId);

  if (!current) {
    return new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  return new CoordinatorError(
    "stale_owner",
    "this worker no longer owns the assignment; reconcile before continuing",
    current.state,
  );
};

export const leaseValues = (ctx: CoordinatorContext) => {
  const now = ctx.now();

  return {
    now: now.toISOString(),
    expiresAt: new Date(now.getTime() + ctx.leaseMs).toISOString(),
  };
};

export const hasUnexpiredLease = (
  assignment: Pick<AssignmentRecord, "leaseExpiresAt">,
  now: Date,
): boolean => {
  if (!assignment.leaseExpiresAt) {
    return false;
  }

  const expiresAtMs = Date.parse(assignment.leaseExpiresAt);

  return Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime();
};

export const isOwnedActiveLease = (
  assignment: AssignmentRecord | undefined,
  workerId: string,
  now: Date,
): boolean =>
  Boolean(
    assignment &&
    isActive(assignment.state) &&
    assignment.leaseOwner === workerId &&
    hasUnexpiredLease(assignment, now),
  );

const canReconcileAttempt = (
  assignment: AssignmentRecord,
  workerId: string,
  attempts: ReadonlyArray<StoredTableItem>,
): boolean =>
  assignment.state === "reconciliation_required" &&
  Boolean(assignment.currentAttemptId) &&
  attempts.some(
    (attempt) =>
      attempt.attemptId === assignment.currentAttemptId &&
      attempt.workerId === workerId &&
      !attempt.finishedAt &&
      !attempt.abandonedAt,
  );

export const leasedTo = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<void> => {
  const assignment = await getAssignment(ctx, assignmentId);

  if (isOwnedActiveLease(assignment, worker.workerId, ctx.now())) {
    return;
  }

  if (assignment?.state === "reconciliation_required") {
    const described = await describeAssignment(ctx, assignmentId);

    if (
      canReconcileAttempt(
        described.assignment,
        worker.workerId,
        described.attempts,
      )
    ) {
      return;
    }
  }

  throw new CoordinatorError("not_found", "no such assignment for this worker");
};

export const assertUploadWorkerAccess = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  assignmentId: string,
): Promise<void> => {
  const { assignment, attempts } = await describeAssignment(ctx, assignmentId);

  if (
    isOwnedActiveLease(assignment, worker.workerId, ctx.now()) ||
    canReconcileAttempt(assignment, worker.workerId, attempts)
  ) {
    return;
  }

  throw new CoordinatorError(
    "stale_owner",
    "another worker holds that assignment",
  );
};
