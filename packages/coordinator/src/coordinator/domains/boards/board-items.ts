import type { UpdateCommandInput } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import { queryAll, scanType } from "../../../substrate/middleware/store";
import { BoardItemRecord } from "../../../substrate/types/boards";
import { readBoardItems } from "../../../substrate/types/readers";
import { retryOcc } from "../../../substrate/utils/occ";
import type { PutBoardItemInput } from "./board-moves";
import { buildBoardUpdateInput, recordCardMove } from "./board-moves";

const PreviousBoardItem = BoardItemRecord.pick({
  column: true,
  updatedAt: true,
}).partial();

const hasCardMoved = (
  column: string | null | undefined,
  hadPrevious: boolean,
  previous: string | null | undefined,
): boolean => column !== undefined && (!hadPrevious || previous !== column);

const sendConditionalUpdate = async (
  ctx: CoordinatorContext,
  commandInput: UpdateCommandInput,
): Promise<StoredTableItem | null | undefined> => {
  try {
    const { Attributes } = await ctx.client.send(
      new UpdateCommand(commandInput),
    );

    return Attributes ?? null;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return undefined;
    }

    throw error;
  }
};

const tryMoveBoardItem = async (
  ctx: CoordinatorContext,
  args: { readonly input: PutBoardItemInput; readonly column: string | null },
) => {
  const now = ctx.now().toISOString();

  const movedAttrs = await sendConditionalUpdate(
    ctx,
    buildBoardUpdateInput(ctx, { ...args, now, move: true }),
  );

  if (movedAttrs === undefined) {
    return undefined;
  }

  const prior = PreviousBoardItem.safeParse(movedAttrs ?? undefined);
  const previous = prior.success ? prior.data.column : undefined;

  return {
    attributes: movedAttrs ?? undefined,
    moved: hasCardMoved(args.column, Boolean(movedAttrs), previous),
    now,
  };
};

const tryPutBoardItemWithColumn = (
  ctx: CoordinatorContext,
  input: PutBoardItemInput,
  column: string | null,
) =>
  retryOcc(`boardItem ${input.board} ${input.contentId}`, async () => {
    const now = ctx.now().toISOString();

    const sameCol = await sendConditionalUpdate(
      ctx,
      buildBoardUpdateInput(ctx, { input, now, column, move: false }),
    );

    return sameCol === undefined
      ? tryMoveBoardItem(ctx, { input, column })
      : { attributes: sameCol ?? undefined, moved: false, now };
  });

const putMetadataOnlyBoardItem = async (
  ctx: CoordinatorContext,
  input: PutBoardItemInput,
) => {
  const now = ctx.now().toISOString();

  const { Attributes } = await ctx.client.send(
    new UpdateCommand(buildBoardUpdateInput(ctx, { input, now, move: false })),
  );

  return { attributes: Attributes, moved: false, now };
};

const maybeRecordCardMove = async (
  ctx: CoordinatorContext,
  args: {
    readonly input: PutBoardItemInput;
    readonly moved: boolean;
    readonly now: string;
    readonly prior: ReturnType<typeof PreviousBoardItem.safeParse>;
  },
) => {
  if (!args.moved) {
    return;
  }

  const previous = args.prior.success ? args.prior.data.column : undefined;
  const previousAt = args.prior.success ? args.prior.data.updatedAt : undefined;

  await recordCardMove(ctx, {
    input: args.input,
    now: args.now,
    previous,
    prevUpdated: previousAt ?? "",
  });
};

export const putBoardItem = async (
  ctx: CoordinatorContext,
  input: PutBoardItemInput,
): Promise<{ previous?: string | null; previousAt?: string }> => {
  const { attributes, moved, now } =
    input.column === undefined
      ? await putMetadataOnlyBoardItem(ctx, input)
      : await tryPutBoardItemWithColumn(ctx, input, input.column);

  const prior = PreviousBoardItem.safeParse(attributes);
  await maybeRecordCardMove(ctx, { input, moved, now, prior });

  return prior.success
    ? { previous: prior.data.column, previousAt: prior.data.updatedAt }
    : {};
};

export const removeBoardItem = async (
  ctx: CoordinatorContext,
  contentId: string,
  board: string,
): Promise<void> => {
  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.boardItem(contentId, board),
    }),
  );
};

export const boardItems = async (
  ctx: CoordinatorContext,
  contentId: string,
): Promise<Array<BoardItemRecord>> =>
  readBoardItems(
    await queryAll(ctx, {
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `ITEM#${contentId}` },
      ConsistentRead: true,
    }),
  );

export const listBoardItems = async (
  ctx: CoordinatorContext,
): Promise<Array<BoardItemRecord>> =>
  readBoardItems(await scanType(ctx, "board_item"));
