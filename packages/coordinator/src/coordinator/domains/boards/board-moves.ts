import type { UpdateCommandInput } from "@aws-sdk/lib-dynamodb";
import type { OcelEventInput } from "../../../ocel";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { logEvent } from "../../../substrate/middleware/ocel";
import { orgOf } from "../../../substrate/utils/strings";

export interface PutBoardItemInput {
  readonly contentId: string;
  readonly board: string;
  readonly itemId: string;
  readonly column?: string | null;
}

export interface BoardUpdateArgs {
  readonly input: PutBoardItemInput;
  readonly now: string;
  readonly column?: string | null;
}

const BASE_BOARD_ITEM_SET =
  "SET #type = :type, contentId = :contentId, board = :board, itemId = :itemId, updatedAt = :updatedAt";

const baseBoardItemValues = (input: PutBoardItemInput, now: string) => ({
  ":type": "board_item",
  ":contentId": input.contentId,
  ":board": input.board,
  ":itemId": input.itemId,
  ":updatedAt": now,
});

export const buildBoardUpdateInput = (
  ctx: CoordinatorContext,
  args: BoardUpdateArgs & { readonly move: boolean },
): UpdateCommandInput => {
  const { input, now, column, move } = args;

  return {
    TableName: ctx.tableName,
    Key: key.boardItem(input.contentId, input.board),
    UpdateExpression: move
      ? `${BASE_BOARD_ITEM_SET}, #column = :column, columnChangedAt = :updatedAt`
      : BASE_BOARD_ITEM_SET,
    ...(column !== undefined
      ? {
          ConditionExpression: move
            ? "attribute_not_exists(pk) OR attribute_not_exists(#column) OR #column <> :column"
            : "attribute_exists(pk) AND #column = :column",
          ExpressionAttributeNames: { "#type": "type", "#column": "column" },
          ExpressionAttributeValues: {
            ...baseBoardItemValues(input, now),
            ":column": column,
          },
        }
      : {
          ExpressionAttributeNames: { "#type": "type" },
          ExpressionAttributeValues: baseBoardItemValues(input, now),
        }),
    ReturnValues: "ALL_OLD",
  };
};

export const recordCardMove = async (
  ctx: CoordinatorContext,
  move: {
    readonly input: PutBoardItemInput;
    readonly now: string;
    readonly previous: string | null | undefined;
    readonly prevUpdated: string;
  },
): Promise<void> => {
  const { board, contentId, column } = move.input;
  const fromTo = `${move.previous ?? ""}->${column ?? ""}`;

  await logEvent(
    ctx.events,
    orgOf(board),
    async (): Promise<OcelEventInput> => ({
      id: `card_moved:${board}:${contentId}:${fromTo}:${move.prevUpdated}`,
      type: "card_moved",
      time: move.now,
      attributes: move.previous
        ? { board, to: column ?? "", from: move.previous }
        : { board, to: column ?? "" },
      objects: [{ type: "Task", id: contentId, qualifier: "card" }],
    }),
  );
};
