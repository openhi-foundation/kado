import type { TaskSize } from "@kado/protocol";
import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../errors";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { scanType } from "../substrate/middleware/store";
import type { OwnerRecord } from "../substrate/types/org";
import { readOwner, readOwners } from "../substrate/types/readers";
import { getItem } from "../substrate/utils/dynamo";
import { occCondition, occVersionOf, retryOcc } from "../substrate/utils/occ";
import { requireActivePool } from "./pools";

type OwnerState = {
  readonly record?: OwnerRecord;
  readonly version?: number;
};

interface AssignOwnerInput {
  readonly owner: string;
  readonly poolId: string;
  readonly size?: TaskSize;
}

export const ownerPoolIds = (r: Pick<OwnerRecord, "poolId" | "sizes">) =>
  [...new Set([r.poolId, ...Object.values(r.sizes ?? {})])].filter(
    (id): id is string => Boolean(id),
  );

export const listOwners = async (ctx: CoordinatorContext) =>
  readOwners(await scanType(ctx, "owner")).toSorted((a, b) =>
    a.owner.localeCompare(b.owner),
  );

const readOwnerState = async (
  ctx: CoordinatorContext,
  owner: string,
): Promise<OwnerState> => {
  const Item = await getItem(ctx, key.owner(owner), true);

  return Item?.poolId
    ? { record: readOwner(Item), version: occVersionOf(Item) }
    : {};
};

export const getOwner = async (ctx: CoordinatorContext, owner: string) =>
  owner ? (await readOwnerState(ctx, owner)).record : undefined;

const withSizes = (sizes?: OwnerRecord["sizes"]) =>
  sizes && Object.keys(sizes).length > 0 ? { sizes } : undefined;

const nextSizes = (
  input: AssignOwnerInput,
  current: OwnerRecord | undefined,
) =>
  input.size
    ? { ...current?.sizes, [input.size]: input.poolId }
    : current?.sizes;

const buildOwnerRecord = (
  input: AssignOwnerInput,
  current: OwnerRecord | undefined,
  updatedAt: string,
): OwnerRecord => ({
  owner: input.owner.toLowerCase(),
  poolId: (input.size && current?.poolId) || input.poolId,
  updatedAt,
  ...withSizes(nextSizes(input, current)),
});

const putOwnerRecord = async (
  ctx: CoordinatorContext,
  record: OwnerRecord,
  current: OwnerState,
): Promise<OwnerRecord> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.owner(record.owner),
        type: "owner",
        ...record,
        version: (current.version ?? 0) + 1,
      },
      ...occCondition(
        current.record
          ? { version: current.version, updatedAt: current.record.updatedAt }
          : undefined,
      ),
    }),
  );

  return record;
};

export const assignOwner = (
  ctx: CoordinatorContext,
  input: AssignOwnerInput,
): Promise<OwnerRecord> =>
  retryOcc(`owner ${input.owner}`, async () => {
    await requireActivePool(ctx, input.poolId);
    const current = await readOwnerState(ctx, input.owner);

    return putOwnerRecord(
      ctx,
      buildOwnerRecord(input, current.record, ctx.now().toISOString()),
      current,
    );
  });

const tryUnassignOwnerSize = async (
  ctx: CoordinatorContext,
  owner: string,
  size: TaskSize,
): Promise<boolean> => {
  const current = await readOwnerState(ctx, owner);

  if (!current.record?.sizes?.[size]) {
    throw new CoordinatorError("not_found", `${owner} has no ${size} pool`);
  }

  const sizes = Object.fromEntries(
    Object.entries(current.record.sizes).filter(([k]) => k !== size),
  );

  await putOwnerRecord(
    ctx,
    {
      owner: current.record.owner,
      poolId: current.record.poolId,
      updatedAt: ctx.now().toISOString(),
      ...withSizes(sizes),
    },
    current,
  );

  return true;
};

export const unassignOwner = async (
  ctx: CoordinatorContext,
  owner: string,
  size?: TaskSize,
): Promise<void> => {
  if (size) {
    await retryOcc(`owner ${owner}`, () =>
      tryUnassignOwnerSize(ctx, owner, size),
    );

    return;
  }

  try {
    await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.owner(owner),
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw new CoordinatorError("not_found", `${owner} has no pool`);
    }

    throw error;
  }
};

export const poolForOwner = async (ctx: CoordinatorContext, owner: string) =>
  (await getOwner(ctx, owner))?.poolId;
