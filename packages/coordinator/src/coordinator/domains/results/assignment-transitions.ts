import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { sessionOf } from "../artifacts/sessions";
import { getAssignment } from "../tasks/queries";
import type { ReconcileContext } from "./types";

export const PER_ATTEMPT_REMOVALS =
  "currentAttemptId, cancelRequested, guardDenied, outboundAllowed, question, answer, answeredBy, steerable";

export const LEASE_AND_ATTEMPT_REMOVALS = `leaseOwner, leaseExpiresAt, ${PER_ATTEMPT_REMOVALS}`;

export const diffBaseForCarry = (
  assignment: Pick<AssignmentRecord, "repository" | "continueFrom" | "resume">,
  continueFrom?: AssignmentRecord["continueFrom"],
): string | undefined => {
  const entries = continueFrom ?? assignment.continueFrom ?? [];
  const matched = entries.find((c) => c.repository === assignment.repository);

  return matched ? matched.baseSha : assignment.resume?.diffBase;
};

type CarrySessionMeta = {
  readonly agent?: string;
  readonly sessionId?: string;
};

const resolveFallbackSession = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
): Promise<CarrySessionMeta> => {
  const saved = await sessionOf(ctx, assignment);

  return {
    agent: assignment.sessionAgent ?? saved?.agent,
    sessionId: assignment.sessionId ?? saved?.sessionId,
  };
};

const resolveCarrySession = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
): Promise<CarrySessionMeta> => {
  if (!assignment.sessionRef) {
    return {};
  }

  const { sessionAgent, sessionId } = assignment;

  return sessionAgent && sessionId
    ? { agent: sessionAgent, sessionId }
    : resolveFallbackSession(ctx, assignment);
};

const sessionCarryFields = (
  assignmentId: string,
  hasRef: boolean,
  session: CarrySessionMeta,
) => ({
  ...(session.agent ? { agent: session.agent } : undefined),
  ...(session.sessionId ? { sessionId: session.sessionId } : undefined),
  hasSession: hasRef,
  ...(hasRef ? { sessionFrom: assignmentId } : undefined),
});

export const resolveWaitCarryResume = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  diffBase: string | undefined,
) => {
  if (!assignment.question || assignment.answer === undefined) {
    return undefined;
  }

  const session = await resolveCarrySession(ctx, assignment);

  return {
    question: assignment.question,
    answer: assignment.answer,
    ...(diffBase ? { diffBase } : undefined),
    ...sessionCarryFields(
      assignment.assignmentId,
      Boolean(assignment.sessionRef),
      session,
    ),
  };
};

export const isSameAttempt = (
  a: Pick<AssignmentRecord, "generation" | "currentAttemptId">,
  b: AssignmentRecord | undefined,
): b is AssignmentRecord =>
  Boolean(
    b &&
    b.generation === a.generation &&
    b.currentAttemptId === a.currentAttemptId,
  );

const isAnsweredHandback = (
  a: AssignmentRecord,
  latest: AssignmentRecord | undefined,
): latest is AssignmentRecord =>
  isSameAttempt(a, latest) &&
  latest.answer !== undefined &&
  !latest.cancelRequested &&
  latest.guardDenied === undefined;

const isUnansweredWait = (a: AssignmentRecord): boolean =>
  Boolean(
    a.question &&
    a.answer === undefined &&
    (a.state === "reconciliation_required" || a.state === "waiting_for_input"),
  );

export const loadAnsweredHandback = async (
  ctx: CoordinatorContext,
  reconcileCtx: ReconcileContext,
): Promise<ReconcileContext | undefined> => {
  const a = reconcileCtx.assignment;

  if (!isUnansweredWait(a)) {
    return undefined;
  }

  const latest = await getAssignment(ctx, reconcileCtx.assignmentId);

  return isAnsweredHandback(a, latest)
    ? { ...reconcileCtx, assignment: latest }
    : undefined;
};

export const nextHandbackCounts = (ctx: ReconcileContext) => {
  const { assignment, request } = ctx;
  const isTimeLimit = request.handback === "time_limit";

  return {
    timeLimits: (assignment.timeLimitHandbacks ?? 0) + (isTimeLimit ? 1 : 0),
    lost: (assignment.lostAttempts ?? 0) + (request.handback ? 0 : 1),
  };
};
