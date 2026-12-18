import type { LocalOutcome } from "@kado/protocol";
import { localMostlyFailed, LOCAL_WINDOW } from "@kado/protocol";
import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { LocalRunsRecord } from "../../../substrate/types/org";
import { readLocalRuns } from "../../../substrate/types/readers";

export const getLocalRuns = async (
  ctx: CoordinatorContext,
  repository: string,
): Promise<LocalRunsRecord | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.localRuns(repository),
    }),
  );

  return Item ? readLocalRuns(Item) : undefined;
};

const nextStoppedAt = (args: {
  readonly ok: boolean;
  readonly current: LocalRunsRecord | undefined;
  readonly recent: ReadonlyArray<LocalOutcome>;
  readonly now: string;
}): string | undefined => {
  if (args.ok) {
    return undefined;
  }

  if (args.current?.stoppedAt) {
    return args.current.stoppedAt;
  }

  return localMostlyFailed(args.recent) ? args.now : undefined;
};

const buildLocalRunsRecord = (
  current: LocalRunsRecord | undefined,
  input: {
    readonly repository: string;
    readonly outcome: Omit<LocalOutcome, "at">;
    readonly now: string;
  },
): LocalRunsRecord => {
  const recent = [
    ...(current?.recent ?? []),
    { ...input.outcome, at: input.now },
  ].slice(-LOCAL_WINDOW);

  const stoppedAt = nextStoppedAt({
    ok: input.outcome.ok,
    current,
    recent,
    now: input.now,
  });

  const base: LocalRunsRecord = {
    repository: input.repository.toLowerCase(),
    recent,
    updatedAt: input.now,
  };

  return stoppedAt ? { ...base, stoppedAt } : base;
};

const putLocalRunsCommand = (
  ctx: CoordinatorContext,
  record: LocalRunsRecord,
  current: LocalRunsRecord | undefined,
) => {
  const baseCommand = {
    TableName: ctx.tableName,
    Item: {
      ...key.localRuns(record.repository),
      type: "local_runs",
      ...record,
    },
    ConditionExpression: current
      ? "updatedAt = :was"
      : "attribute_not_exists(pk)",
  };

  return new PutCommand(
    current
      ? {
          ...baseCommand,
          ExpressionAttributeValues: { ":was": current.updatedAt },
        }
      : baseCommand,
  );
};

const tryWriteLocalRuns = async (
  ctx: CoordinatorContext,
  input: {
    readonly repository: string;
    readonly outcome: Omit<LocalOutcome, "at">;
    readonly now: string;
  },
): Promise<LocalRunsRecord | undefined> => {
  const current = await getLocalRuns(ctx, input.repository);
  const record = buildLocalRunsRecord(current, input);

  try {
    await ctx.client.send(putLocalRunsCommand(ctx, record, current));

    return record;
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }

    return undefined;
  }
};

const retryLocalOutcome = async (
  ctx: CoordinatorContext,
  input: {
    readonly repository: string;
    readonly outcome: Omit<LocalOutcome, "at">;
    readonly now: string;
  },
  remaining: number,
): Promise<LocalRunsRecord> => {
  if (remaining <= 0) {
    throw new CoordinatorError(
      "conflict",
      `local runs' record for ${input.repository} kept changing`,
    );
  }

  const saved = await tryWriteLocalRuns(ctx, input);

  return saved ?? retryLocalOutcome(ctx, input, remaining - 1);
};

export const recordLocalOutcome = (
  ctx: CoordinatorContext,
  repository: string,
  outcome: Omit<LocalOutcome, "at">,
): Promise<LocalRunsRecord> =>
  retryLocalOutcome(
    ctx,
    { repository, outcome, now: ctx.now().toISOString() },
    5,
  );

export const resetLocalRuns = async (
  ctx: CoordinatorContext,
  repository: string,
): Promise<void> => {
  await ctx.client.send(
    new DeleteCommand({
      TableName: ctx.tableName,
      Key: key.localRuns(repository),
    }),
  );
};
