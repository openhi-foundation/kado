import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { key, TABLE_KEYS } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { queryAll } from "../substrate/middleware/store";
import { ttlEpoch } from "../substrate/utils/dynamo";

export const putCheckinSurfaced = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  items: ReadonlyArray<string>,
): Promise<void> => {
  await Promise.all(
    items.map((item) =>
      ctx.client.send(
        new PutCommand({
          TableName: ctx.tableName,
          Item: {
            ...key.checkinSurfaced(assignmentId, item),
            type: "checkin_surfaced",
            [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
          },
        }),
      ),
    ),
  );
};

export const getCheckinSurfaced = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<Array<string>> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: {
      ":pk": key.checkinSurfaced(assignmentId, "x").pk,
    },
  });

  return items.map((i) => String(i.sk));
};
