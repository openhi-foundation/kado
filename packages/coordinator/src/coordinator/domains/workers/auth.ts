import { CoordinatorError } from "../../../errors";
import {
  parseNotesToken,
  parseWorkerToken,
  safeEqual,
  sha256,
} from "../../../ids";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { AttemptRecord } from "../../../substrate/types/attempt";
import type { WorkerRecord } from "../../../substrate/types/org";
import { readWorker, readWorkers } from "../../../substrate/types/readers";
import { getItem } from "../../../substrate/utils/dynamo";
import { isOwnedActiveLease } from "../execution/fencing";
import { getAssignment, getAttempt } from "../tasks/queries";

export const stripWorkerTokenHash = ({
  tokenHash: _hash,
  ...rest
}: WorkerRecord): Omit<WorkerRecord, "tokenHash"> => rest;

export const getWorker = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<WorkerRecord | undefined> => {
  const Item = await getItem(ctx, key.worker(workerId), true);

  return Item ? readWorker(Item) : undefined;
};

export const authenticateWorker = async (
  ctx: CoordinatorContext,
  token: string,
): Promise<WorkerRecord> => {
  const parsed = parseWorkerToken(token);

  if (!parsed) {
    throw new CoordinatorError("unauthorized", "invalid token");
  }

  const worker = await getWorker(ctx, parsed.workerId);

  if (!worker || !safeEqual(worker.tokenHash, sha256(parsed.secret))) {
    throw new CoordinatorError("unauthorized", "invalid token");
  }

  if (worker.revokedAt) {
    throw new CoordinatorError("unauthorized", "this worker was revoked");
  }

  return worker;
};

const assertNotesAttemptToken = async (
  ctx: CoordinatorContext,
  parsed: NonNullable<ReturnType<typeof parseNotesToken>>,
): Promise<AttemptRecord> => {
  const attempt = await getAttempt(ctx, parsed.assignmentId, parsed.attemptId);

  if (
    !attempt?.notesTokenHash ||
    !safeEqual(attempt.notesTokenHash, sha256(parsed.secret))
  ) {
    throw new CoordinatorError("unauthorized", "invalid token");
  }

  return attempt;
};

const assertActiveWorker = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  const worker = await getWorker(ctx, workerId);

  if (!worker) {
    throw new CoordinatorError("unauthorized", "invalid token");
  }

  if (worker.revokedAt) {
    throw new CoordinatorError("unauthorized", "this worker was revoked");
  }
};

export const authenticateNotesToken = async (
  ctx: CoordinatorContext,
  token: string,
): Promise<AssignmentRecord> => {
  const parsed = parseNotesToken(token);

  if (!parsed) {
    throw new CoordinatorError("unauthorized", "invalid token");
  }

  const attempt = await assertNotesAttemptToken(ctx, parsed);
  await assertActiveWorker(ctx, attempt.workerId);
  const assignment = await getAssignment(ctx, parsed.assignmentId);

  if (
    !assignment ||
    !isOwnedActiveLease(assignment, attempt.workerId, ctx.now()) ||
    assignment.currentAttemptId !== parsed.attemptId
  ) {
    throw new CoordinatorError("unauthorized", "the lease has ended");
  }

  return assignment;
};

export const listWorkers = async (
  ctx: CoordinatorContext,
): Promise<Array<Omit<WorkerRecord, "tokenHash">>> =>
  readWorkers(await scanType(ctx, "worker")).map(stripWorkerTokenHash);
