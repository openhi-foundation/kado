import type { ModelSize } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkerRecord } from "../../../substrate/types/org";
import { getPool } from "../../../pools/pools";
import { getWorker, stripWorkerTokenHash } from "./auth";

const assertWorkerCanJoin = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  const worker = await getWorker(ctx, workerId);

  if (!worker || worker.revokedAt) {
    throw new CoordinatorError("not_found", `no worker ${workerId}`);
  }

  if (worker.poolId) {
    throw new CoordinatorError(
      "bad_request",
      `${workerId} is one of pool ${worker.poolId}'s containers`,
    );
  }
};

const assertJoinable = async (
  ctx: CoordinatorContext,
  workerId: string,
  poolId: string,
): Promise<void> => {
  await assertWorkerCanJoin(ctx, workerId);

  const pool = await getPool(ctx, poolId);

  if (!pool || pool.status === "removing") {
    throw new CoordinatorError("not_found", `no pool ${poolId}`);
  }
};

const writePoolMembership = async (
  ctx: CoordinatorContext,
  input: {
    readonly workerId: string;
    readonly poolId: string;
    readonly membership: {
      readonly levels: ReadonlyArray<ModelSize>;
      readonly local?: boolean;
    };
  },
): Promise<void> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.worker(input.workerId),
        UpdateExpression: "SET memberOf = :p, levels = :l, #local = :local",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(revokedAt) AND attribute_not_exists(poolId)",
        ExpressionAttributeNames: { "#local": "local" },
        ExpressionAttributeValues: {
          ":p": input.poolId,
          ":l": [...new Set(input.membership.levels)],
          ":local": input.membership.local !== false,
        },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    await assertWorkerCanJoin(ctx, input.workerId);

    throw new CoordinatorError("conflict", `worker ${input.workerId} changed`);
  }
};

export const joinPool = async (
  ctx: CoordinatorContext,
  input: {
    readonly workerId: string;
    readonly poolId: string;
    readonly membership: {
      readonly levels: ReadonlyArray<ModelSize>;
      readonly local?: boolean;
    };
  },
): Promise<Omit<WorkerRecord, "tokenHash">> => {
  await assertJoinable(ctx, input.workerId, input.poolId);
  await writePoolMembership(ctx, input);

  const updated = await getWorker(ctx, input.workerId);

  if (!updated) {
    throw new CoordinatorError("not_found", `no worker ${input.workerId}`);
  }

  return stripWorkerTokenHash(updated);
};

export const leavePool = async (
  ctx: CoordinatorContext,
  workerId: string,
): Promise<void> => {
  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.worker(workerId),
        UpdateExpression: "REMOVE memberOf, levels, #local",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#local": "local" },
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw new CoordinatorError("not_found", `no worker ${workerId}`);
    }

    throw error;
  }
};
