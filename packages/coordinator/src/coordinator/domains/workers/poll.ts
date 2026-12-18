import type { ClaimRequest } from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { WorkerRecord } from "../../../substrate/types/org";
import { readWorkers } from "../../../substrate/types/readers";
import { poolForOwner } from "../../../pools/owners";
import {
  assertWorkerUnrevoked,
  buildPollValues,
  shouldSkipPoll,
} from "./poll-occ";

export const notePoll = async (
  ctx: CoordinatorContext,
  worker: WorkerRecord,
  request: ClaimRequest,
): Promise<void> => {
  const wanted = (request.conversationsFor ?? [])
    .map((o) => o.toLowerCase())
    .toSorted();

  if (shouldSkipPoll(ctx, { worker, request, wanted })) {
    return;
  }

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.worker(worker.workerId),
        UpdateExpression:
          "SET conversationsFor = :c, polledAt = :now, paused = :p, pausedReason = :pr, localModel = :l, container = :ct",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(revokedAt) AND (attribute_not_exists(polledAt) OR polledAt <= :now)",
        ExpressionAttributeValues: buildPollValues(ctx, request, wanted),
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    await assertWorkerUnrevoked(ctx, worker.workerId);
  }
};

const findActiveLaptopOwner = (
  laptop: WorkerRecord,
  owners: ReadonlyArray<string>,
  since: number,
): string | undefined => {
  if (
    laptop.revokedAt ||
    !laptop.polledAt ||
    Date.parse(laptop.polledAt) < since
  ) {
    return undefined;
  }

  return owners.find((o) =>
    (laptop.conversationsFor ?? []).includes(o.toLowerCase()),
  );
};

export const runtimeFor = async (
  ctx: CoordinatorContext,
  owners: ReadonlyArray<string>,
): Promise<{ kind: "pool" | "laptop"; owner: string } | undefined> => {
  const poolOwners = await Promise.all(
    owners.map(async (owner) => ({
      owner,
      hasPool: Boolean(await poolForOwner(ctx, owner)),
    })),
  );

  const poolMatch = poolOwners.find((p) => p.hasPool);

  if (poolMatch) {
    return { kind: "pool", owner: poolMatch.owner };
  }

  const since = ctx.now().getTime() - 5 * 60_000;
  const laptops = readWorkers(await scanType(ctx, "worker"));

  const laptopOwner = laptops
    .map((laptop) => findActiveLaptopOwner(laptop, owners, since))
    .find((owner) => owner !== undefined);

  return laptopOwner ? { kind: "laptop", owner: laptopOwner } : undefined;
};
