import type { Usage } from "@kado/protocol";
import { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { isConditionalFailure } from "../../../errors";
import { priceUsage } from "../../../models/pricing";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";

export interface SpendAddArgs {
  readonly repository: string;
  readonly usage: Usage | undefined;
  readonly now: string;
  readonly runs?: number;
  readonly imageUsd?: number;
  readonly leadUsd?: number;
}

const usageCostUsd = (usage?: Usage): number => usage?.costUsd ?? 0;

const spendNumericValues = (args: SpendAddArgs) => ({
  ":cost": usageCostUsd(args.usage),
  ":one": args.runs ?? 1,
  ":image": args.imageUsd ?? 0,
  ":lead": args.leadUsd ?? 0,
});

export const spendAdd = (ctx: CoordinatorContext, args: SpendAddArgs) => {
  const org = orgOf(args.repository);
  const month = args.now.slice(0, 7);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.spend(month, org),
      UpdateExpression:
        "ADD costUsd :cost, imageUsd :image, leadUsd :lead, runs :one SET #type = :type, org = :org, #month = :month, updatedAt = :now",
      ExpressionAttributeNames: { "#type": "type", "#month": "month" },
      ExpressionAttributeValues: {
        ...spendNumericValues(args),
        ":type": "spend",
        ":org": org,
        ":month": month,
        ":now": args.now,
      },
    },
  };
};

export function priced(
  ctx: CoordinatorContext,
  usage: Usage,
  runModel?: string,
): Promise<Usage>;

export function priced(
  ctx: CoordinatorContext,
  usage: Usage | undefined,
  runModel?: string,
): Promise<Usage | undefined>;

export async function priced(
  ctx: CoordinatorContext,
  usage: Usage | undefined,
  runModel?: string,
) {
  return usage ? priceUsage(usage, ctx.rates, runModel) : undefined;
}

export const countModelCall = async (
  ctx: CoordinatorContext,
  input: {
    readonly org: string;
    readonly purpose: string;
    readonly usage: Usage;
  },
): Promise<void> => {
  await auditStore(ctx, {
    store: "budgets",
    action: "write",
    operation: "countModelCall",
    owner: input.org,
  });

  const resolved = await priced(ctx, input.usage);

  await ctx.client.send(
    new UpdateCommand(
      spendAdd(ctx, {
        repository: `${input.org}/_${input.purpose}`,
        usage: resolved,
        now: ctx.now().toISOString(),
        runs: 0,
      }).Update,
    ),
  );
};

const buildLateUsageTx = (
  ctx: CoordinatorContext,
  input: {
    readonly assignment: AssignmentRecord;
    readonly attemptId: string;
    readonly usage: Usage;
  },
  now: string,
) => [
  {
    Update: {
      TableName: ctx.tableName,
      Key: key.attempt(input.assignment.assignmentId, input.attemptId),
      UpdateExpression: "SET #usage = :usage, countedAt = :now",
      ConditionExpression: "attribute_not_exists(countedAt)",
      ExpressionAttributeNames: { "#usage": "usage" },
      ExpressionAttributeValues: { ":usage": input.usage, ":now": now },
    },
  },
  {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(input.assignment.assignmentId),
      UpdateExpression: "ADD costUsd :cost",
      ExpressionAttributeValues: { ":cost": input.usage.costUsd ?? 0 },
    },
  },
  spendAdd(ctx, {
    repository: input.assignment.repository,
    usage: input.usage,
    now,
  }),
];

export const countLateUsage = async (
  ctx: CoordinatorContext,
  input: {
    readonly assignment: AssignmentRecord;
    readonly attemptId: string;
    readonly usage: Usage | undefined;
  },
): Promise<void> => {
  if (!input.usage) {
    return;
  }

  const txItems = buildLateUsageTx(
    ctx,
    { ...input, usage: input.usage },
    ctx.now().toISOString(),
  );

  try {
    await ctx.client.send(new TransactWriteCommand({ TransactItems: txItems }));
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }
  }
};
