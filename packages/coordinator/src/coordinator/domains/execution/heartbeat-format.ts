import type { HeartbeatResponse } from "@kado/protocol";
import { GuardDenial } from "@kado/protocol";
import { z } from "zod";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { SteeringRecord } from "../../../substrate/types/assignment";

const parseHeartbeatAnswer = (attrs?: StoredTableItem): string | undefined => {
  if (attrs?.state !== "waiting_for_input" || !attrs.answer) {
    return undefined;
  }

  return String(attrs.answer);
};

const parseHeartbeatSteering = (attrs?: StoredTableItem) => {
  if (!attrs?.steering) {
    return undefined;
  }

  const parsed = z.array(SteeringRecord).safeParse(attrs.steering);

  if (!parsed.success) {
    return undefined;
  }

  return parsed.data
    .filter((m) => !m.queued)
    .map(({ id, author, body, at }) => ({ id, author, body, at }));
};

const parseGuardDenied = (attrs?: StoredTableItem) => {
  const denied = GuardDenial.safeParse(attrs?.guardDenied);

  return denied.success ? { denied: denied.data } : undefined;
};

export const formatHeartbeatResponse = (
  expiresAt: string,
  attrs?: StoredTableItem,
): HeartbeatResponse => {
  const answer = parseHeartbeatAnswer(attrs);
  const steering = parseHeartbeatSteering(attrs);

  return {
    expiresAt,
    cancelRequested: Boolean(attrs?.cancelRequested),
    ...(answer ? { answer } : undefined),
    ...parseGuardDenied(attrs),
    ...(steering ? { steering } : undefined),
  };
};
