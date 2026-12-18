import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { HoldRecord } from "../../../substrate/types/boards";
import { readHold, readHolds } from "../../../substrate/types/readers";

export const putHold = async (
  ctx: CoordinatorContext,
  hold: Omit<HoldRecord, "updatedAt">,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.hold(hold.contentId),
        type: "hold",
        ...hold,
        updatedAt: ctx.now().toISOString(),
      },
    }),
  );
};

export const getHold = async (
  ctx: CoordinatorContext,
  contentId: string,
): Promise<HoldRecord | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.hold(contentId) }),
  );

  return Item ? readHold(Item) : undefined;
};

export const listHolds = async (
  ctx: CoordinatorContext,
): Promise<Array<HoldRecord>> => readHolds(await scanType(ctx, "hold"));

export const removeHold = async (
  ctx: CoordinatorContext,
  contentId: string,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.hold(contentId),
        ConditionExpression: "attribute_exists(pk)",
      }),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};
