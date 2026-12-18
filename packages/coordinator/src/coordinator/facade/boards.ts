import type { BoardSettings } from "@kado/protocol";
import type {
  BoardItemRecord,
  BoardRecord,
  HoldRecord,
  ResolvedBoard,
} from "../../substrate/types/boards";
import { listBoards as fetchBoards } from "../../substrate/list-boards";
import {
  putBoard as saveBoard,
  removeBoard as deleteBoard,
} from "../domains/boards/boards";
import {
  listWaitOns as fetchWaitOns,
  putWaitOn as saveWaitOn,
  removeWaitOn as deleteWaitOn,
  waitersOn as fetchWaitersOn,
} from "../domains/waits/wait-ons";
import {
  getHold as fetchHold,
  listHolds as fetchHolds,
  putHold as saveHold,
  removeHold as deleteHold,
} from "../domains/boards/holds";
import {
  boardItems as listBoardItemsByContent,
  listBoardItems as fetchBoardItems,
  putBoardItem as saveBoardItem,
  removeBoardItem as deleteBoardItem,
} from "../domains/boards/board-items";
import type { FacadeMethods } from "./groups/receiver";

export const boardMethods = {
  putBoard(
    board: string,
    settings: BoardSettings,
    project: ResolvedBoard,
  ): Promise<BoardRecord> {
    return saveBoard(this.ctx, { board, settings, project });
  },

  listBoards(): Promise<Array<BoardRecord>> {
    return fetchBoards(this.ctx);
  },

  removeBoard(board: string): Promise<void> {
    return deleteBoard(this.ctx, board);
  },

  putHold(hold: Omit<HoldRecord, "updatedAt">): Promise<void> {
    return saveHold(this.ctx, hold);
  },

  getHold(contentId: string): Promise<HoldRecord | undefined> {
    return fetchHold(this.ctx, contentId);
  },

  listHolds(): Promise<Array<HoldRecord>> {
    return fetchHolds(this.ctx);
  },

  putWaitOn(ref: string, taskId: string): Promise<void> {
    return saveWaitOn(this.ctx, { ref, taskId });
  },

  waitersOn(ref: string): Promise<Array<string>> {
    return fetchWaitersOn(this.ctx, ref);
  },

  listWaitOns(): Promise<Array<{ ref: string; taskId: string }>> {
    return fetchWaitOns(this.ctx);
  },

  removeWaitOn(ref: string, taskId: string): Promise<void> {
    return deleteWaitOn(this.ctx, ref, taskId);
  },

  /** Remove a hold; false when another event released or dropped it first. */
  removeHold(contentId: string): Promise<boolean> {
    return deleteHold(this.ctx, contentId);
  },

  /**
   * Record a card, and its column when known. Returns the column it was in
   * before and when that was recorded, so exactly one caller sees a card
   * enter a column, however many report it.
   */
  putBoardItem(
    ...[contentId, board, itemId, column]: [
      contentId: string,
      board: string,
      itemId: string,
      column?: string | null,
    ]
  ): Promise<{ previous?: string | null; previousAt?: string }> {
    return saveBoardItem(this.ctx, { contentId, board, itemId, column });
  },

  removeBoardItem(contentId: string, board: string): Promise<void> {
    return deleteBoardItem(this.ctx, contentId, board);
  },

  /** The cards an issue or PR has, on boards that were configured when seen. */
  boardItems(contentId: string): Promise<Array<BoardItemRecord>> {
    return listBoardItemsByContent(this.ctx, contentId);
  },

  /** Every card recorded on any board, for sweeps that look at columns. */
  listBoardItems(): Promise<Array<BoardItemRecord>> {
    return fetchBoardItems(this.ctx);
  },
} satisfies FacadeMethods;
