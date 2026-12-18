import type {
  ReplenishmentProposal,
  ReplenishCandidate,
} from "../../../checkins/pm";
import type { Intake } from "../context";
import { replenishmentAuditNote } from "../../../checkins/pm";
import { isPermissionError } from "../../app";
import { errorMessage } from "../../../substrate/utils/strings";

export interface CardMeta {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
}

export type ReplenishEffect = Omit<ReplenishmentProposal, "candidates"> & {
  idleWipSlots: number;
  candidate: ReplenishCandidate;
  meta: CardMeta;
};

async function auditComment(ctx: Intake, args: ReplenishEffect) {
  const { candidate, meta } = args;

  try {
    await ctx.app.request(
      meta.installationId,
      "POST",
      `/repos/${meta.owner}/${meta.repo}/issues/${candidate.number}/comments`,
      {
        body: replenishmentAuditNote({
          board: args.board,
          fromColumn: candidate.fromColumn,
          targetColumn: args.targetColumn,
          readyCount: args.readyCount,
          targetReadyCount: args.targetReadyCount,
          idleWipSlots: args.idleWipSlots,
        }),
      },
      meta.repo,
    );
  } catch (error) {
    if (isPermissionError(error)) {
      throw error;
    }

    ctx.log({
      msg: "kado.replenish_comment_failed",
      board: args.board,
      contentId: candidate.contentId,
      ref: candidate.ref,
      error: errorMessage(error),
    });
  }
}

export async function postAutoReplenishEffects(
  ctx: Intake,
  args: ReplenishEffect,
) {
  const { candidate, meta } = args;

  if (ctx.app.accountLogin) {
    await ctx.app.request(
      meta.installationId,
      "POST",
      `/repos/${meta.owner}/${meta.repo}/issues/${candidate.number}/assignees`,
      { assignees: [ctx.app.accountLogin] },
      meta.repo,
    );
  }

  await auditComment(ctx, args);
  await ctx.coordinator?.checkins.noteAction(
    candidate.ref,
    "replenish",
    `${candidate.fromColumn} -> ${args.targetColumn} on ${args.board}`,
  );
  ctx.log({
    msg: "kado.replenish_moved",
    board: args.board,
    ref: candidate.ref,
    from: candidate.fromColumn,
    to: args.targetColumn,
  });
}
