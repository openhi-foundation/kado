import {
  DeleteCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { monthOf } from "../../../budget";
import { isConditionalFailure } from "../../../errors";
import { key, TABLE_KEYS } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { SourceRef } from "../../../substrate/types/common";
import { ttlEpoch } from "../../../substrate/utils/dynamo";

export const buildDeliveryPut = (
  ctx: CoordinatorContext,
  args: {
    readonly source: SourceRef;
    readonly taskId: string;
    readonly assignmentId: string;
    readonly now: string;
  },
) => ({
  Put: {
    TableName: ctx.tableName,
    Item: {
      ...key.delivery(args.source.kind, args.source.deliveryId),
      type: "delivery",
      taskId: args.taskId,
      assignmentId: args.assignmentId,
      receivedAt: args.now,
    },
    ConditionExpression: "attribute_not_exists(pk)",
  },
});

export const claimEvent = async (
  ctx: CoordinatorContext,
  source: string,
  deliveryId: string,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: {
          ...key.delivery(source, deliveryId),
          type: "delivery",
          receivedAt: ctx.now().toISOString(),
        },
        ConditionExpression: "attribute_not_exists(pk)",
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

export const countLeadStall = async (
  ctx: CoordinatorContext,
  owner: string,
  kind: string,
): Promise<number> => {
  const month = monthOf(ctx.now());

  const { Attributes } = await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.delivery(
        "lead-stall",
        `${owner.toLowerCase()}:${month}:${kind}`,
      ),
      UpdateExpression: "ADD stalls :one SET #type = :type, #ttl = :ttl",
      ExpressionAttributeNames: { "#type": "type", "#ttl": TABLE_KEYS.ttl },
      ExpressionAttributeValues: {
        ":one": 1,
        ":type": "delivery",
        ":ttl": ttlEpoch(ctx.now(), 40),
      },
      ReturnValues: "UPDATED_NEW",
    }),
  );

  return Number(Attributes?.stalls ?? 1);
};

export const releaseEvent = async (
  ctx: CoordinatorContext,
  source: string,
  deliveryId: string,
): Promise<void> => {
  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.delivery(source, deliveryId),
    }),
  );
};

export const claimMessage = async (
  ctx: CoordinatorContext,
  message: string,
  deliveryId: string,
): Promise<boolean> => {
  try {
    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: {
          ...key.delivery("message", message),
          type: "delivery",
          deliveryId,
          receivedAt: ctx.now().toISOString(),
          [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
        },
        ConditionExpression: "attribute_not_exists(pk) OR deliveryId = :d",
        ExpressionAttributeValues: { ":d": deliveryId },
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
