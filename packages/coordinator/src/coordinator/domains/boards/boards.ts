import type { BoardSettings } from "@kado/protocol";
import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  BoardRecord,
  ResolvedBoard,
} from "../../../substrate/types/boards";

export const putBoard = async (
  ctx: CoordinatorContext,
  input: {
    readonly board: string;
    readonly settings: BoardSettings;
    readonly project: ResolvedBoard;
  },
): Promise<BoardRecord> => {
  const record: BoardRecord = {
    board: input.board,
    settings: input.settings,
    project: input.project,
    updatedAt: ctx.now().toISOString(),
  };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...key.board(input.board), type: "board", ...record },
    }),
  );

  return record;
};

export const removeBoard = async (
  ctx: CoordinatorContext,
  board: string,
): Promise<void> => {
  try {
    await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.board(board),
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw new CoordinatorError("not_found", `no board ${board}`);
    }

    throw error;
  }
};
