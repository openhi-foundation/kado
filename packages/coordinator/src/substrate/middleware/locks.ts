import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../errors";
import { newId } from "../../ids";
import { key } from "../../table";
import type { CoordinatorStoreDeps } from "./context";

export interface AcquireLockInput {
  readonly name: string;
  readonly ttlMs: number;
  readonly waitMs?: number;
}

interface PutLockAttempt {
  readonly name: string;
  readonly owner: string;
  readonly ttlMs: number;
}

const tryPutLock = async (
  deps: CoordinatorStoreDeps,
  attempt: PutLockAttempt,
): Promise<boolean> => {
  const now = deps.now();

  try {
    await deps.client.send(
      new PutCommand({
        TableName: deps.tableName,
        Item: {
          ...key.lock(attempt.name),
          type: "lock",
          owner: attempt.owner,
          expiresAt: new Date(now.getTime() + attempt.ttlMs).toISOString(),
        },
        ConditionExpression: "attribute_not_exists(pk) OR expiresAt < :now",
        ExpressionAttributeValues: { ":now": now.toISOString() },
      }),
    );

    return true;
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    return false;
  }
};

const LOCK_POLL_INTERVAL_MS = 1000;

const sleepMs = (ms: number): Promise<void> =>
  new Promise((wake) => {
    setTimeout(wake, ms);
  });

interface AcquireState {
  readonly attempt: PutLockAttempt;
  readonly deadline: number;
  status: "acquired" | "expired" | "retry";
}

const tryAcquireOrWait = async (
  deps: CoordinatorStoreDeps,
  state: AcquireState,
): Promise<void> => {
  if (await tryPutLock(deps, state.attempt)) {
    state.status = "acquired";

    return;
  }

  const remaining = state.deadline - Date.now();

  if (remaining <= 0) {
    state.status = "expired";

    return;
  }

  await sleepMs(Math.max(0, Math.min(LOCK_POLL_INTERVAL_MS, remaining)));
};

const acquireLoop = async (
  deps: CoordinatorStoreDeps,
  attempt: PutLockAttempt,
  deadline: number,
): Promise<string | undefined> => {
  const state: AcquireState = { attempt, deadline, status: "retry" };

  while (state.status === "retry") {
    await tryAcquireOrWait(deps, state);
  }

  return state.status === "acquired" ? attempt.owner : undefined;
};

/**
 * Exclusive lease on a named lock, so background sweeps and handlers run
 * one at a time. Waits up to `waitMs`; returns the owner token, or
 * undefined if another holder kept it. An expired lock is taken over.
 */
export const acquireLock = async (
  deps: CoordinatorStoreDeps,
  input: AcquireLockInput,
): Promise<string | undefined> => {
  const owner = newId("lck");
  const deadline = Date.now() + (input.waitMs ?? 0);

  return acquireLoop(
    deps,
    { name: input.name, owner, ttlMs: input.ttlMs },
    deadline,
  );
};

export const releaseLock = async (
  deps: CoordinatorStoreDeps,
  name: string,
  owner: string,
): Promise<void> => {
  try {
    await deps.client.send(
      new DeleteCommand({
        TableName: deps.tableName,
        Key: key.lock(name),
        ConditionExpression: "#owner = :owner",
        ExpressionAttributeNames: { "#owner": "owner" },
        ExpressionAttributeValues: { ":owner": owner },
      }),
    );
  } catch (error) {
    // Someone took it over after it expired; nothing of ours to release.
    if (!isConditionalFailure(error)) {
      throw error;
    }
  }
};
