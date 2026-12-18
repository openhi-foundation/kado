import type { ImageUse, Usage } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { isConditionalFailure } from "../../../errors";
import { key, TABLE_KEYS } from "../../../table";
import { auditBudget, auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { ttlEpoch } from "../../../substrate/utils/dynamo";
import { priced, spendAdd } from "./metering";

const buildTurnSpendTx = (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly resolved: Usage;
    readonly turnId: string;
    readonly run?: boolean;
  },
) => {
  const now = ctx.now().toISOString();

  return [
    {
      Put: {
        TableName: ctx.tableName,
        Item: {
          ...key.delivery("turn-spend", input.turnId),
          type: "delivery",
          receivedAt: now,
          usage: input.resolved,
          [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 40),
        },
        ConditionExpression: "attribute_not_exists(pk)",
      },
    },
    spendAdd(ctx, {
      repository: `${input.org}/_conversation`,
      usage: input.resolved,
      now,
      runs: input.run === false ? 0 : 1,
    }),
  ];
};

export const countTurnSpend = async (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly usage: Usage | undefined;
    readonly turnId: string;
    readonly run?: boolean;
  },
): Promise<boolean> => {
  await auditBudget(ctx, {
    operation: "countTurnSpend",
    action: "write",
    owner: input.org,
    subject: input.turnId,
  });

  if (!input.usage) {
    return false;
  }

  const resolved = await priced(ctx, input.usage);

  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: buildTurnSpendTx(ctx, {
          org: input.org,
          resolved,
          turnId: input.turnId,
          run: input.run,
        }),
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

const buildChargeImagesTx = (
  ctx: CoordinatorContext,
  input: {
    readonly assignment: Pick<AssignmentRecord, "assignmentId" | "repository">;
    readonly use: ImageUse;
    readonly caps: { readonly count: number; readonly bytes: number };
  },
) => [
  {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(input.assignment.assignmentId),
      UpdateExpression:
        "ADD imageCount :n, imageBytes :b, imageCostUsd :c, costUsd :c",
      ConditionExpression:
        "attribute_exists(pk) AND (attribute_not_exists(imageCount) OR imageCount <= :maxN) AND (attribute_not_exists(imageBytes) OR imageBytes <= :maxB)",
      ExpressionAttributeValues: {
        ":n": input.use.count,
        ":b": input.use.bytes,
        ":c": input.use.costUsd,
        ":maxN": input.caps.count - input.use.count,
        ":maxB": input.caps.bytes - input.use.bytes,
      },
    },
  },
  spendAdd(ctx, {
    repository: input.assignment.repository,
    usage: { costUsd: input.use.costUsd },
    now: ctx.now().toISOString(),
    runs: 0,
    imageUsd: input.use.costUsd,
  }),
];

export const chargeImages = async (
  ctx: CoordinatorContext,
  input: {
    readonly assignment: Pick<AssignmentRecord, "assignmentId" | "repository">;
    readonly use: ImageUse;
    readonly caps: { readonly count: number; readonly bytes: number };
  },
): Promise<boolean> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "chargeImages",
    owner: orgOf(input.assignment.repository),
    subject: input.assignment.assignmentId,
  });

  if (
    input.use.count > input.caps.count ||
    input.use.bytes > input.caps.bytes
  ) {
    return false;
  }

  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: buildChargeImagesTx(ctx, input),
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
