import { priority, boardInventory } from "./inventory";
import type { ReplenishBoard, ReplenishPass } from "./inventory";
import type { BoardRecord } from "../../../coordinator";
import type { Intake } from "../context";
import {
  countEligibleReadyCards,
  collectBacklogCandidates,
} from "./candidates";
import { selectReplenishmentCandidates } from "../../../checkins/pm";
import { promote } from "./promote";
import type { ReplenishmentSweepResult } from "../../../checkins/pm";

async function selectCards(
  ctx: Intake,
  pass: ReplenishPass,
  settings: ReplenishBoard,
) {
  const inventory = await boardInventory(ctx, pass, settings);

  if (!inventory) {
    return;
  }

  const { board, policy } = settings;
  const { installation, readyItems } = inventory;

  const blockedLabels = board.settings.blockedLabel
    ? [board.settings.blockedLabel]
    : [];

  const readyCount = readyItems.length
    ? await countEligibleReadyCards(ctx, installation, {
        items: readyItems,
        blockedLabels,
      })
    : 0;

  if (readyCount >= policy.targetReadyCount) {
    return;
  }

  return fillBoard(ctx, pass, {
    inventory,
    settings,
    readyCount,
    blockedLabels,
  });
}

interface BoardSelection {
  inventory: NonNullable<Awaited<ReturnType<typeof boardInventory>>>;
  settings: ReplenishBoard;
  readyCount: number;
  blockedLabels: string[];
}

async function fillBoard(
  ctx: Intake,
  pass: ReplenishPass,
  selection: BoardSelection,
) {
  const { inventory, settings, readyCount, blockedLabels } = selection;
  const { board, policy, targetColumn } = settings;
  const { installation, backlogItems, idleWipSlots, overBudget } = inventory;

  const { candidates, metaById } = await collectBacklogCandidates(
    ctx,
    installation,
    backlogItems,
  );

  const selected = selectReplenishmentCandidates({
    policy,
    readyCount,
    idleWipSlots,
    overBudget,
    kadoLogins: [ctx.app.accountLogin, ctx.app.botLogin],
    ...(blockedLabels.length && { blockedLabels }),
    candidates,
  });

  await promote(ctx, pass, {
    proposal: {
      board: board.board,
      targetColumn,
      readyCount,
      targetReadyCount: policy.targetReadyCount,
      candidates: selected,
    },
    mode: policy.mode,
    metaById,
    idleWipSlots,
  });
}

async function replenishBoard(
  ctx: Intake,
  pass: ReplenishPass,
  board: BoardRecord,
) {
  const policy = board.settings.replenish;

  if (!policy) {
    return;
  }

  const targetColumn = board.settings.ready?.[0];

  if (!targetColumn) {
    ctx.log({
      msg: "kado.replenish_skipped",
      board: board.board,
      reason: "no_ready_column",
    });

    return;
  }

  await selectCards(ctx, pass, { board, policy, targetColumn });
}

export async function replenishBoards(
  ctx: Intake,
): Promise<ReplenishmentSweepResult> {
  if (!ctx.boards || !ctx.coordinator) {
    return { moved: [], proposed: [] };
  }

  const boards = (await ctx.coordinator.listBoards())
    .filter((b) => Boolean(b.settings.replenish))
    .toSorted(
      (a, b) => priority(a) - priority(b) || a.board.localeCompare(b.board),
    );

  if (!boards.length) {
    return { moved: [], proposed: [] };
  }

  const pass: ReplenishPass = {
    allItems: await ctx.coordinator.listBoardItems(),
    budgets: new Map(),
    rooms: new Map(),
    promotedByOwner: new Map(),
    moved: [],
    proposed: [],
  };

  for (const board of boards) {
    await replenishBoard(ctx, pass, board);
  }

  return { moved: pass.moved, proposed: pass.proposed };
}
