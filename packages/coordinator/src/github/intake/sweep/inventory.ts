import type { Promotions } from "./promote";
import type { BoardItemRecord, BoardRecord } from "../../../coordinator";
import type { Rooms } from "./capacity";
import type { Intake } from "../context";
import { isPermissionError, GitHubError } from "../../app";
import { boardOwner } from "../../../substrate/utils/strings";

export interface ReplenishPass extends Promotions {
  allItems: BoardItemRecord[];
  budgets: Map<string, boolean>;
  rooms: Rooms;
}

export function priority(board: BoardRecord) {
  return board.settings.replenish?.mode === "auto" ? 0 : 1;
}

async function available(
  ctx: Intake,
  { budgets, rooms, promotedByOwner }: ReplenishPass,
  owner: string,
) {
  const key = owner.toLowerCase();

  if (!budgets.has(key)) {
    budgets.set(key, Boolean(await ctx.store.budgetReached(owner)));
  }

  if (!rooms.has(key)) {
    rooms.set(key, await ctx.store.pools.drinking(owner));
  }

  const room = rooms.get(key);

  const idleWipSlots = room
    ? Math.max(0, room.limit - room.used - (promotedByOwner.get(key) ?? 0))
    : Number.POSITIVE_INFINITY;

  return { overBudget: Boolean(budgets.get(key)), idleWipSlots };
}

function columnItems(items: BoardItemRecord[], columns: readonly string[]) {
  const selected = new Set(columns.map((c) => c.trim().toLowerCase()));

  return items.filter((i) =>
    selected.has((i.column ?? "").trim().toLowerCase()),
  );
}

async function boardInstallation(ctx: Intake, org: string) {
  try {
    return { org, installationId: await ctx.app.installationFor(org) };
  } catch (error) {
    if (
      isPermissionError(error) ||
      !(error instanceof GitHubError && error.status === 404)
    ) {
      throw error;
    }

    return undefined;
  }
}

export interface ReplenishBoard {
  board: BoardRecord;
  policy: NonNullable<BoardRecord["settings"]["replenish"]>;
  targetColumn: string;
}

export async function boardInventory(
  ctx: Intake,
  pass: ReplenishPass,
  { board, policy }: ReplenishBoard,
) {
  const owner = boardOwner(board.board);
  const capacity = await available(ctx, pass, owner);

  if (capacity.overBudget || !(capacity.idleWipSlots > 0)) {
    return undefined;
  }

  const items = pass.allItems.filter((i) => i.board === board.board);
  const readyItems = columnItems(items, readyColumns(board));
  const backlogItems = columnItems(items, policy.from);

  if (!backlogItems.length) {
    return undefined;
  }

  const installation = await boardInstallation(ctx, owner);

  return installation
    ? { ...capacity, installation, readyItems, backlogItems }
    : undefined;
}

function readyColumns(board: BoardRecord) {
  return board.settings.ready ?? [];
}
