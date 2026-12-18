import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { INDEX, key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll } from "../../../substrate/middleware/store";
import type { OutboxRecord } from "../../../substrate/types/task";
import { readOutboxes } from "../../../substrate/types/readers";

export const pendingOutbox = async (
  ctx: CoordinatorContext,
  olderThanMs = 0,
): Promise<Array<OutboxRecord>> => {
  const cutoff = new Date(ctx.now().getTime() - olderThanMs).toISOString();

  const items = await queryAll(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :o AND gsi1sk <= :cutoff",
    ExpressionAttributeValues: {
      ":o": INDEX.outbox,
      ":cutoff": `${cutoff}~`,
    },
  });

  return readOutboxes(items);
};

const readOutboxItem = async (ctx: CoordinatorContext, outboxId: string) => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.outbox(outboxId),
      ConsistentRead: true,
    }),
  );

  return Item;
};

const readClosedDeliveryAttempts = async (
  ctx: CoordinatorContext,
  outboxId: string,
): Promise<number> => {
  const item = await readOutboxItem(ctx, outboxId);

  if (!item) {
    throw new CoordinatorError("not_found", `no outbox record ${outboxId}`);
  }

  return Number(item.deliveryAttempts ?? 1);
};

export const startDelivery = async (
  ctx: CoordinatorContext,
  outboxId: string,
): Promise<number> => {
  try {
    const { Attributes } = await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.outbox(outboxId),
        UpdateExpression: "ADD deliveryAttempts :one",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(deliveredAt) AND attribute_not_exists(parkedAt)",
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    );

    return Number(Attributes?.deliveryAttempts ?? 1);
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    return readClosedDeliveryAttempts(ctx, outboxId);
  }
};

export const parkDelivery = async (
  ctx: CoordinatorContext,
  outboxId: string,
  reason: string,
): Promise<void> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.outbox(outboxId),
        UpdateExpression:
          "SET parkedAt = :now, parkedReason = :why REMOVE gsi1pk, gsi1sk",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(deliveredAt)",
        ExpressionAttributeValues: {
          ":now": ctx.now().toISOString(),
          ":why": reason,
        },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    if (!(await readOutboxItem(ctx, outboxId))) {
      throw new CoordinatorError("not_found", `no outbox record ${outboxId}`);
    }
  }
};

export const markDelivered = async (
  ctx: CoordinatorContext,
  outboxId: string,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.outbox(outboxId),
        UpdateExpression: "SET deliveredAt = :now REMOVE gsi1pk, gsi1sk",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(deliveredAt)",
        ExpressionAttributeValues: { ":now": ctx.now().toISOString() },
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
