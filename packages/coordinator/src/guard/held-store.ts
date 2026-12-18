import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { key, TABLE_KEYS } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { HeldRecord } from "../substrate/types/guard";
import { heldOf } from "../substrate/types/guard";
import { deleteExisting } from "../substrate/utils/conditional";
import { getItem, ttlEpoch } from "../substrate/utils/dynamo";

export const putHeld = async (
  ctx: CoordinatorContext,
  record: HeldRecord,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.held(record.id),
        type: "held",
        ...record,
        send: JSON.stringify(record.send),
        [TABLE_KEYS.ttl]: ttlEpoch(new Date(record.expiresAt), 1),
      },
    }),
  );
};

export const getHeld = async (
  ctx: CoordinatorContext,
  id: string,
): Promise<HeldRecord | undefined> => {
  const Item = await getItem(ctx, key.held(id));

  return Item ? heldOf(Item) : undefined;
};

export const takeHeld = async (
  ctx: CoordinatorContext,
  id: string,
): Promise<HeldRecord | undefined> => {
  const item = await deleteExisting(ctx, key.held(id));

  return item ? heldOf(item) : undefined;
};
