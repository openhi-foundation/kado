import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AssignmentRecord,
  SteeringRecord,
} from "../../../substrate/types/assignment";
import { MAX_STEERING_RECORDS } from "../../../substrate/types/assignment";
import { getAssignment } from "../tasks/queries";
import { foldSteeringOverflow } from "./steering-overflow";
import {
  STEERABLE_STATES,
  buildSteeringRecord,
  isLiveSteer,
} from "./steering-policy";

export const MAX_STEER_RETRIES = 8;

export interface SteerMessage {
  readonly id: string;
  readonly author: string;
  readonly body: string;
}

interface SteerAttempt {
  readonly assignmentId: string;
  readonly message: SteerMessage;
  done: boolean;
  result: "live" | "queued" | undefined;
}

const commitAppendSteering = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  record: SteeringRecord,
) =>
  ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.assignment(assignment.assignmentId),
      UpdateExpression:
        "SET steering = list_append(if_not_exists(steering, :none), :message), updatedAt = :now",
      ConditionExpression:
        "#state = :state AND (attribute_not_exists(steering) OR size(steering) = :size)",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: {
        ":none": [],
        ":message": [record],
        ":now": record.at,
        ":state": assignment.state,
        ":size": assignment.steering?.length ?? 0,
      },
    }),
  );

const appendSteeringRecord = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  record: SteeringRecord,
): Promise<"live" | "queued" | "conflict"> => {
  try {
    await commitAppendSteering(ctx, assignment, record);
  } catch (error) {
    if (isConditionalFailure(error)) {
      return "conflict";
    }

    throw error;
  }

  return record.queued ? "queued" : "live";
};

const routeSteerMutation = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  message: SteerMessage,
): Promise<"live" | "queued" | "conflict"> => {
  const stored = assignment.steering ?? [];
  const existing = stored.find((m) => m.id === message.id);

  if (existing) {
    return Promise.resolve(existing.queued ? "queued" : "live");
  }

  const live = isLiveSteer(assignment, stored.length);
  const record = buildSteeringRecord(ctx, message, live);

  return stored.length >= MAX_STEERING_RECORDS
    ? foldSteeringOverflow(ctx, { assignment, message, record })
    : appendSteeringRecord(ctx, assignment, record);
};

const runSteerAttempt = async (
  ctx: CoordinatorContext,
  attempt: SteerAttempt,
): Promise<void> => {
  const assignment = await getAssignment(ctx, attempt.assignmentId);

  if (!assignment || !STEERABLE_STATES.has(assignment.state)) {
    attempt.done = true;

    return;
  }

  const outcome = await routeSteerMutation(ctx, assignment, attempt.message);

  if (outcome !== "conflict") {
    attempt.result = outcome;
    attempt.done = true;
  }
};

export const steer = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  message: SteerMessage,
): Promise<"live" | "queued" | undefined> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "steer",
    owner: "*",
    subject: assignmentId,
  });

  const attempt: SteerAttempt = {
    assignmentId,
    message,
    done: false,
    result: undefined,
  };

  for (let i = 0; i < MAX_STEER_RETRIES && !attempt.done; i++) {
    await runSteerAttempt(ctx, attempt);
  }

  if (!attempt.done) {
    throw new CoordinatorError(
      "conflict",
      `assignment ${assignmentId} kept changing while steering`,
    );
  }

  return attempt.result;
};
