import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll, scanType } from "../../../substrate/middleware/store";

export const putWaitOn = async (
  ctx: CoordinatorContext,
  input: {
    readonly ref: string;
    readonly taskId: string;
  },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.waitOn(input.ref, input.taskId),
        type: "wait_on",
        ref: input.ref.toLowerCase(),
        taskId: input.taskId,
        updatedAt: ctx.now().toISOString(),
      },
    }),
  );
};

export const waitersOn = async (
  ctx: CoordinatorContext,
  ref: string,
): Promise<Array<string>> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": key.waitOn(ref, "").pk },
    ConsistentRead: true,
  });

  return items.map((item) => String(item.taskId));
};

export const listWaitOns = async (
  ctx: CoordinatorContext,
): Promise<Array<{ ref: string; taskId: string }>> =>
  (await scanType(ctx, "wait_on")).map((item) => ({
    ref: String(item.ref),
    taskId: String(item.taskId),
  }));

export const removeWaitOn = async (
  ctx: CoordinatorContext,
  ref: string,
  taskId: string,
): Promise<void> => {
  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.waitOn(ref, taskId),
    }),
  );
};
