import { MAX_STEERING_CHARS } from "@kado/protocol";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  AssignmentRecord,
  SteeringRecord,
} from "../../../substrate/types/assignment";
import {
  MAX_STEERING_MESSAGES,
  STEERABLE_STATES,
} from "../../../substrate/types/assignment";

export { STEERABLE_STATES };

export const isLiveSteer = (
  assignment: AssignmentRecord,
  taken: number,
): boolean => {
  if (taken >= MAX_STEERING_MESSAGES) {
    return false;
  }

  if (assignment.state === "running") {
    return assignment.steerable === true;
  }

  if (assignment.state === "queued") {
    return true;
  }

  return assignment.state === "claimed" && assignment.leaseAgent === "claude";
};

export const buildSteeringRecord = (
  ctx: CoordinatorContext,
  message: {
    readonly id: string;
    readonly author: string;
    readonly body: string;
  },
  live: boolean,
): SteeringRecord => {
  const base: SteeringRecord = {
    id: message.id,
    author: message.author,
    body: message.body.slice(0, MAX_STEERING_CHARS),
    at: ctx.now().toISOString(),
  };

  return live ? base : { ...base, queued: true };
};
