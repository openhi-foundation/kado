import type { PoolSettings } from "@kado/protocol";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../errors";
import { poolImageError } from "./images";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { scanType } from "../substrate/middleware/store";
import type { PoolRecord } from "../substrate/types/org";
import { readPool, readPools } from "../substrate/types/readers";
import { occCondition, occVersionOf, retryOcc } from "../substrate/utils/occ";

interface PoolState {
  readonly pool: PoolRecord;
  readonly version: number | undefined;
}

export const readPoolState = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<PoolState | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.pool(poolId),
      ConsistentRead: true,
    }),
  );

  return Item
    ? { pool: readPool(Item), version: occVersionOf(Item) }
    : undefined;
};

export const getPool = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<PoolRecord | undefined> => (await readPoolState(ctx, poolId))?.pool;

export const requireActivePool = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<PoolRecord> => {
  const pool = await getPool(ctx, poolId);

  if (!pool || pool.status !== "active") {
    throw new CoordinatorError("not_found", `no pool ${poolId}`);
  }

  return pool;
};

const buildPoolRecord = (
  ctx: CoordinatorContext,
  poolId: string,
  settings: PoolSettings,
): ((prev: PoolRecord | undefined) => PoolRecord) => {
  const now = ctx.now().toISOString();

  return (prev) => ({
    poolId,
    ...settings,
    status: "active",
    resources: prev ? prev.resources : {},
    createdAt: prev ? prev.createdAt : now,
    updatedAt: now,
  });
};

const putPoolCommand = (
  ctx: CoordinatorContext,
  record: PoolRecord,
  existing: PoolState | undefined,
) =>
  new PutCommand({
    TableName: ctx.tableName,
    Item: {
      ...key.pool(record.poolId),
      type: "pool",
      ...record,
      version: (existing?.version ?? 0) + 1,
    },
    ...occCondition(
      existing
        ? { version: existing.version, updatedAt: existing.pool.updatedAt }
        : undefined,
      true,
    ),
  });

const tryPutPool = async (
  ctx: CoordinatorContext,
  poolId: string,
  settings: PoolSettings,
): Promise<PoolRecord> => {
  const imageError = poolImageError(settings);

  if (imageError) {
    throw new CoordinatorError("bad_request", imageError);
  }

  const existing = await readPoolState(ctx, poolId);

  if (existing?.pool.status === "removing") {
    throw new CoordinatorError(
      "conflict",
      `pool ${poolId} is being removed; wait until it is gone`,
    );
  }

  const record = buildPoolRecord(ctx, poolId, settings)(existing?.pool);

  await ctx.client.send(putPoolCommand(ctx, record, existing));

  return record;
};

export const putPool = (
  ctx: CoordinatorContext,
  poolId: string,
  settings: PoolSettings,
): Promise<PoolRecord> =>
  retryOcc(`pool ${poolId}`, () => tryPutPool(ctx, poolId, settings));

export const listPools = async (
  ctx: CoordinatorContext,
): Promise<Array<PoolRecord>> =>
  readPools(await scanType(ctx, "pool")).toSorted((a, b) =>
    a.poolId.localeCompare(b.poolId),
  );
