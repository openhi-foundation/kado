import type { ClaimResponse } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { formatNotesToken, newId, newSecret } from "../../../ids";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { WorkerRecord } from "../../../substrate/types/org";
import type { CandidateSelection, ClaimContext } from "./context";
import { selectCandidateRun } from "./selection";
import { buildClaimSpec } from "./spec";
import { buildClaimTxItems } from "./tx";

export const buildMembershipField = (worker: WorkerRecord, member?: string) => {
  if (!member) {
    return undefined;
  }

  const levels = worker.levels?.length ? worker.levels : (["small"] as const);

  return {
    member: {
      pool: member,
      levels: [...levels],
      local: worker.local !== false,
    },
  };
};

interface CommittedAttempt {
  readonly attemptId: string;
  readonly notesSecret: string;
  readonly generation: number;
  readonly expiresAt: string;
}

const commitClaimAttempt = async (
  ctx: ClaimContext,
  selected: CandidateSelection,
): Promise<CommittedAttempt | undefined> => {
  const attemptId = newId("att");
  const notesSecret = newSecret();
  const now = ctx.deps.now();
  const expiresAt = new Date(now.getTime() + ctx.deps.leaseMs).toISOString();
  const generation = selected.candidate.generation + 1;

  try {
    await ctx.deps.client.send(
      new TransactWriteCommand({
        TransactItems: buildClaimTxItems(ctx.deps, {
          candidate: selected.candidate,
          worker: ctx.worker,
          attemptId,
          notesSecret,
          generation,
          nowIso: now.toISOString(),
          expiresAt,
          role: selected.role,
          picked: selected.picked,
          runModel: selected.runModel,
          member: Boolean(ctx.member),
        }),
      }),
    );

    return { attemptId, notesSecret, generation, expiresAt };
  } catch (error) {
    if (isConditionalFailure(error)) {
      return undefined;
    }

    throw error;
  }
};

const formatClaimResult = (
  ctx: ClaimContext,
  args: {
    readonly selected: CandidateSelection;
    readonly committed: CommittedAttempt;
    readonly assignment: Awaited<ReturnType<typeof buildClaimSpec>>;
  },
): ClaimResponse => {
  const membership = buildMembershipField(ctx.worker, ctx.member);

  const notesToken = formatNotesToken(
    args.selected.candidate.assignmentId,
    args.committed.attemptId,
    args.committed.notesSecret,
  );

  const base: ClaimResponse = {
    assignment: args.assignment,
    lease: {
      attemptId: args.committed.attemptId,
      generation: args.committed.generation,
      expiresAt: args.committed.expiresAt,
    },
    notesToken,
    retryAfterMs: 0,
  };

  return membership ? { ...base, ...membership } : base;
};

export const tryClaimCandidate = async (
  ctx: ClaimContext,
  rawItem: StoredTableItem,
): Promise<ClaimResponse | undefined> => {
  const selected = await selectCandidateRun(ctx, rawItem);

  if (!selected) {
    return undefined;
  }

  const assignment = await buildClaimSpec(ctx.deps, {
    candidate: selected.candidate,
    role: selected.role,
    picked: selected.picked,
    pool: ctx.pool,
    member: ctx.member,
    reached: selected.reached,
    tier: selected.tier,
    model: selected.model,
    runModel: selected.runModel,
    loopAndHooks: selected.loopAndHooks,
    readRepository: ctx.caches.readRepository,
  });

  const committed = await commitClaimAttempt(ctx, selected);

  if (!committed) {
    return undefined;
  }

  return formatClaimResult(ctx, { selected, committed, assignment });
};
