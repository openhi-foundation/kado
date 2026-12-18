import type { EnrollResponse, Versions } from "@kado/protocol";
import { PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { INDEX, key, queueFor } from "../table";
import { auditLeaseRead, auditTaskRead } from "../substrate/middleware/audit";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { StoredTableItem } from "../substrate/middleware/store";
import type { WorkKind } from "../substrate/types/common";
import { kindFilter } from "../substrate/utils/dynamo";
import { createWorkerCredentials } from "../substrate/worker-credentials";
import { listOwners, ownerPoolIds } from "./owners";

export const enrollSlot = async (
  ctx: CoordinatorContext,
  input: {
    readonly poolId: string;
    readonly slot: number;
    readonly versions: Versions;
  },
): Promise<EnrollResponse> => {
  const creds = createWorkerCredentials();

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.worker(creds.workerId),
        type: "worker",
        workerId: creds.workerId,
        machineName: `${input.poolId}-${input.slot}`,
        platform: "linux",
        kind: "cloud",
        poolId: input.poolId,
        slot: input.slot,
        versions: input.versions,
        tokenHash: creds.tokenHash,
        enrolledAt: ctx.now().toISOString(),
      },
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );

  return { workerId: creds.workerId, token: creds.token };
};

interface CountCursor {
  total: number;
  next: StoredTableItem | undefined;
}

type CountQueryInput = Omit<
  ConstructorParameters<typeof QueryCommand>[0],
  "TableName" | "Select" | "ExclusiveStartKey"
>;

const countNextPage = async (
  ctx: CoordinatorContext,
  input: CountQueryInput,
  cursor: CountCursor,
): Promise<void> => {
  const page = await ctx.client.send(
    new QueryCommand({
      ...input,
      TableName: ctx.tableName,
      Select: "COUNT",
      ExclusiveStartKey: cursor.next,
    }),
  );

  cursor.total += page.Count ?? 0;
  cursor.next = page.LastEvaluatedKey;
};

const countQueryPages = async (
  ctx: CoordinatorContext,
  input: CountQueryInput,
): Promise<number> => {
  const cursor: CountCursor = { total: 0, next: undefined };

  do {
    await countNextPage(ctx, input, cursor);
  } while (cursor.next);

  return cursor.total;
};

export const poolOwners = async (
  ctx: CoordinatorContext,
  poolId: string,
): Promise<Array<string>> =>
  (await listOwners(ctx)).flatMap((o) =>
    ownerPoolIds(o).includes(poolId) ? [o.owner] : [],
  );

export const queuedCount = async (
  ctx: CoordinatorContext,
  poolId: string,
  which?: WorkKind,
): Promise<number> => {
  await auditTaskRead(ctx, "queuedCount", poolId);

  return countQueryPages(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :q",
    ...kindFilter(which, { ":q": queueFor(poolId) }),
  });
};

export const leasedCount = async (
  ctx: CoordinatorContext,
  poolId: string,
  which?: WorkKind,
): Promise<number> => {
  await auditLeaseRead(ctx, "leasedCount", poolId);

  const filter = kindFilter(which, { ":l": INDEX.leased, ":p": poolId });

  const clauses = [
    "poolId = :p",
    "(attribute_not_exists(byMember) OR byMember = :nm)",
  ];

  if (filter.FilterExpression) {
    clauses.push(filter.FilterExpression);
  }

  return countQueryPages(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :l",
    ...filter,
    FilterExpression: clauses.join(" AND "),
    ExpressionAttributeValues: {
      ...filter.ExpressionAttributeValues,
      ":nm": false,
    },
  });
};
