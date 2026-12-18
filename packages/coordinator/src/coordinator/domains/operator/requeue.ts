import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key, queueFor } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import {
  PER_ATTEMPT_REMOVALS,
  diffBaseForCarry,
  resolveWaitCarryResume,
} from "../results/assignment-transitions";
import { markAbandoned } from "../results/bundles";
import { getAssignment } from "../tasks/queries";

const resumeClause = (
  assignment: AssignmentRecord,
  resume: Awaited<ReturnType<typeof resolveWaitCarryResume>>,
) => {
  if (resume) {
    return {
      set: ", #resume = :resume",
      guard: "",
      extraNames: { "#resume": "resume" },
      values: { ":resume": resume },
    };
  }

  return {
    set: "",
    guard: assignment.question ? " AND attribute_not_exists(answer)" : "",
    extraNames: undefined,
    values: undefined,
  };
};

const buildRequeueCommandInput = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  args: {
    readonly now: string;
    readonly resume: Awaited<ReturnType<typeof resolveWaitCarryResume>>;
  },
) => {
  const extra = resumeClause(assignment, args.resume);

  return {
    TableName: ctx.tableName,
    Key: key.assignment(assignment.assignmentId),
    UpdateExpression: `SET #state = :queued, generation = :bump, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason${extra.set} REMOVE ${PER_ATTEMPT_REMOVALS}`,
    ConditionExpression: `generation = :gen AND #state = :r${extra.guard}`,
    ExpressionAttributeNames: { "#state": "state", ...extra.extraNames },
    ExpressionAttributeValues: {
      ":queued": "queued",
      ":bump": assignment.generation + 1,
      ":now": args.now,
      ":q": queueFor(assignment.poolId),
      ":qsk": `${args.now}#${assignment.assignmentId}`,
      ":reason": "reassigned by an operator",
      ":gen": assignment.generation,
      ":r": "reconciliation_required",
      ...extra.values,
    },
  };
};

const commitRequeueOnce = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  now: string,
): Promise<boolean> => {
  const resume = await resolveWaitCarryResume(
    ctx,
    assignment,
    diffBaseForCarry(assignment),
  );

  try {
    await ctx.client.send(
      new UpdateCommand(
        buildRequeueCommandInput(ctx, assignment, { now, resume }),
      ),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};

const isAnsweredRequeue = (
  prev: AssignmentRecord,
  latest: AssignmentRecord | undefined,
): latest is AssignmentRecord =>
  Boolean(
    latest &&
    latest.state === "reconciliation_required" &&
    latest.generation === prev.generation &&
    latest.answer !== undefined,
  );

const loadAnsweredRequeue = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
): Promise<AssignmentRecord | undefined> => {
  if (!assignment.question || assignment.answer !== undefined) {
    return undefined;
  }

  const latest = await getAssignment(ctx, assignment.assignmentId);

  return isAnsweredRequeue(assignment, latest) ? latest : undefined;
};

const commitRequeue = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  now: string,
): Promise<void> => {
  if (await commitRequeueOnce(ctx, assignment, now)) {
    return;
  }

  const retryTarget = await loadAnsweredRequeue(ctx, assignment);

  if (retryTarget && (await commitRequeueOnce(ctx, retryTarget, now))) {
    return;
  }

  throw new CoordinatorError("conflict", "the assignment changed; retry");
};

export const requeue = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "requeue",
    owner: "*",
    subject: assignmentId,
  });

  const assignment = await getAssignment(ctx, assignmentId);

  if (!assignment) {
    throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  if (assignment.state !== "reconciliation_required") {
    throw new CoordinatorError(
      "conflict",
      `only work waiting for reconciliation can be requeued (state is ${assignment.state})`,
      assignment.state,
    );
  }

  await commitRequeue(ctx, assignment, ctx.now().toISOString());

  if (assignment.currentAttemptId) {
    await markAbandoned(ctx, assignmentId, assignment.currentAttemptId);
  }
};
