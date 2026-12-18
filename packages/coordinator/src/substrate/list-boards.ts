import type { CoordinatorContext } from "./middleware/context";
import { scanType } from "./middleware/store";
import type { BoardRecord } from "./types/boards";
import { readBoards } from "./types/readers";

export const listBoards = async (
  ctx: CoordinatorContext,
): Promise<Array<BoardRecord>> =>
  readBoards(await scanType(ctx, "board")).toSorted((a, b) =>
    a.board.localeCompare(b.board),
  );
