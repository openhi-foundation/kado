import { isPermissionError } from "../../app";
import { errorMessage } from "../../../substrate/utils/strings";
import type {
  ReplenishCandidate,
  ReplenishmentMove,
  ReplenishmentProposal,
} from "../../../checkins/pm";
import type { Intake } from "../context";
import { nextReplenishProposalDetail } from "../../../checkins/pm";
import type { ReplenishEffect, CardMeta } from "./effects";
import { boardOwner } from "../../../substrate/utils/strings";
import { reserve } from "./capacity";
import { postAutoReplenishEffects } from "./effects";
import { cardFailure } from "./candidates";
import type { BoardRecord } from "../../../coordinator";

export interface Promotions {
  moved: ReplenishmentMove[];
  proposed: ReplenishmentProposal[];
  promotedByOwner: Map<string, number>;
}

async function propose(
  ctx: Intake,
  { proposed }: Promotions,
  proposal: ReplenishmentProposal,
) {
  const { board, targetColumn, candidates } = proposal;
  const existing = await ctx.store.checkins.getItem(board);
  const detail = nextReplenishProposalDetail(existing.actions[0], proposal);

  if (detail !== undefined) {
    await ctx.store.checkins.noteAction(board, "replenish_propose", detail);
  }

  proposed.push(proposal);
  ctx.log({
    msg: "kado.replenish_proposed",
    board,
    targetColumn,
    count: candidates.length,
    refs: candidates.map((c) => c.ref),
  });
}

async function moveCandidate(
  ctx: Intake,
  { moved, promotedByOwner }: Promotions,
  effect: ReplenishEffect,
) {
  const { candidate, meta, board, targetColumn } = effect;

  try {
    if (
      !(await ctx.projects.moveToColumn(
        candidate.contentId,
        board,
        targetColumn,
        meta.owner,
      ))
    ) {
      return;
    }

    moved.push({ ...candidate, board, targetColumn });
    reserve(
      promotedByOwner,
      boardOwner(board).toLowerCase(),
      meta.owner.toLowerCase(),
    );
    await postAutoReplenishEffects(ctx, effect);
  } catch (error) {
    if (isPermissionError(error)) {
      throw error;
    }

    cardFailure(
      ctx,
      { board, contentId: candidate.contentId, ref: candidate.ref },
      errorMessage(error),
    );
  }
}

export async function promote(
  ctx: Intake,
  pass: Promotions,
  {
    proposal,
    mode,
    metaById,
    idleWipSlots,
  }: {
    proposal: ReplenishmentProposal;
    mode: NonNullable<BoardRecord["settings"]["replenish"]>["mode"];
    metaById: Map<string, CardMeta>;
    idleWipSlots: number;
  },
) {
  if (!proposal.candidates.length) {
    return;
  }

  if (mode === "propose") {
    return propose(ctx, pass, proposal);
  }

  for (const candidate of proposal.candidates) {
    await applyCandidate(ctx, pass, {
      proposal,
      idleWipSlots,
      candidate,
      meta: metaById.get(candidate.contentId),
    });
  }
}

async function applyCandidate(
  ctx: Intake,
  pass: Promotions,
  {
    proposal,
    idleWipSlots,
    candidate,
    meta,
  }: {
    proposal: ReplenishmentProposal;
    idleWipSlots: number;
    candidate: ReplenishCandidate;
    meta?: CardMeta;
  },
) {
  if (meta) {
    await moveCandidate(ctx, pass, {
      ...proposal,
      idleWipSlots,
      candidate,
      meta,
    });
  }
}
