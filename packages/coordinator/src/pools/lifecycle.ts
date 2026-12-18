import { DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../errors";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { scanType } from "../substrate/middleware/store";
import type { PoolResources } from "../substrate/types/org";
import { readOwners } from "../substrate/types/readers";
import { occCondition, retryOcc } from "../substrate/utils/occ";
import { revokeWorker } from "../substrate/worker-credentials";
import { ownerPoolIds } from "./owners";
import { getPool, readPoolState } from "./pools";

export const removePool = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<void> => {
  const owners = readOwners(await scanType(ctx, "owner")).filter((o) =>
    ownerPoolIds(o).includes(poolId),
  );

  if (owners.length > 0) {
    throw new CoordinatorError(
      "conflict",
      `pool ${poolId} still serves ${owners.map((o) => o.owner).join(", ")}; unassign them first`,
    );
  }

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.pool(poolId),
        UpdateExpression:
          "SET #status = :removing, updatedAt = :now ADD #v :one",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#status": "status", "#v": "version" },
        ExpressionAttributeValues: {
          ":removing": "removing",
          ":now": ctx.now().toISOString(),
          ":one": 1,
        },
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw new CoordinatorError("not_found", `no pool ${poolId}`);
    }

    throw error;
  }
};

const revokeSlotWorker = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  try {
    await revokeWorker(ctx, workerId);
  } catch (error) {
    if (!(error instanceof CoordinatorError && error.code === "not_found")) {
      throw error;
    }
  }
};

export const deletePool = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<void> => {
  const pool = await getPool(ctx, poolId);
  const workerIds = Object.values(pool?.resources.slotWorkers ?? {});

  await Promise.all(workerIds.map((id) => revokeSlotWorker(ctx, id)));

  await ctx.client.send(
    new DeleteCommand({ TableName: ctx.tableName, Key: key.pool(poolId) }),
  );
};

const trySetPoolResources = async (
  ctx: CoordinatorContext,
  poolId: string,
  resources: PoolResources,
): Promise<boolean> => {
  const existing = await readPoolState(ctx, poolId);

  if (!existing) {
    return true;
  }

  const cond = occCondition(
    { version: existing.version, updatedAt: existing.pool.updatedAt },
    true,
  );

  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.pool(poolId),
      UpdateExpression: "SET resources = :r, updatedAt = :now, #v = :next",
      ...cond,
      ExpressionAttributeValues: {
        ...cond.ExpressionAttributeValues,
        ":r": { ...existing.pool.resources, ...resources },
        ":now": ctx.now().toISOString(),
        ":next": (existing.version ?? 0) + 1,
      },
    }),
  );

  return true;
};

export const setPoolResources = async (
  ctx: CoordinatorContext,
  poolId: string,
  resources: PoolResources,
): Promise<void> => {
  await retryOcc(`pool ${poolId}`, () =>
    trySetPoolResources(ctx, poolId, resources),
  );
};
