import type { TaskSize } from "@kado/protocol";
import {
  SR_ENGINEER,
  TASK_SIZES,
  sizeNeeded,
  tierOfSize,
} from "@kado/protocol";
import { orgOf } from "../../../budget";
import { key, queueFor } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { taskSize } from "../../../substrate/utils/source";
import { takeoverInstructions } from "../../../substrate/utils/takeover";
import { configFor } from "../orgs/config";
import { roleFor } from "../orgs/roles";
import { poolForRepository } from "../../../pools/drinking";
import { LEASE_AND_ATTEMPT_REMOVALS } from "./assignment-transitions";
import type { FinishAttemptArgs } from "./types";

const BASE_TAKEOVER_SETS =
  "#state = :queued, generation = :next, reason = :reason, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, seniorOnly = :t, takeover = :why, instructions = :instructions, #size = :size";

interface TakeoverArgs {
  readonly finishArgs: FinishAttemptArgs;
  readonly assignment: AssignmentRecord;
  readonly takeover: string;
  readonly now: string;
}

const maxTaskSize = (a: TaskSize, b?: TaskSize): TaskSize =>
  b && TASK_SIZES.indexOf(b) > TASK_SIZES.indexOf(a) ? b : a;

const resolveTakeoverTarget = async (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
) => {
  const owner = orgOf(assignment.repository);
  const senior = await roleFor(ctx, owner, SR_ENGINEER);
  const needed = senior ? sizeNeeded(senior, assignment.tier) : "medium";

  const requested = maxTaskSize(
    taskSize(assignment.kind, tierOfSize(needed)),
    assignment.size,
  );

  const [pool, config] = await Promise.all([
    poolForRepository(ctx, assignment.repository, requested),
    senior
      ? configFor(ctx, {
          owner,
          role: senior,
          tier: assignment.tier,
          taskId: assignment.taskId,
        })
      : undefined,
  ]);

  return { senior, pool, config };
};

type TakeoverTarget = Awaited<ReturnType<typeof resolveTakeoverTarget>>;

const whenClause = (present: boolean, text: string) => (present ? [text] : []);

const takeoverExpression = (target: TakeoverTarget) => {
  const hasHeadStart = target.config?.freeHeadStartMs !== undefined;

  const sets = [
    BASE_TAKEOVER_SETS,
    ...whenClause(Boolean(target.senior), "#role = :role"),
    ...whenClause(Boolean(target.pool.poolId), "poolId = :pool"),
    ...whenClause(Boolean(target.config), "models = :models"),
    ...whenClause(Boolean(target.config?.roleImage), "roleImage = :roleImage"),
    ...whenClause(hasHeadStart, "freeHeadStartMs = :freeHeadStartMs"),
  ];

  const removals = [
    LEASE_AND_ATTEMPT_REMOVALS,
    ...whenClause(!target.senior, "#role"),
    ...whenClause(!target.pool.poolId, "poolId"),
    ...whenClause(!target.config, "models"),
    ...whenClause(!target.config?.roleImage, "roleImage"),
    ...whenClause(!hasHeadStart, "freeHeadStartMs"),
  ];

  return `SET ${sets.join(", ")} REMOVE ${removals.join(", ")} ADD costUsd :cost`;
};

const configValues = (config: TakeoverTarget["config"]) =>
  config
    ? {
        ":models": config.models,
        ...(config.roleImage ? { ":roleImage": config.roleImage } : undefined),
        ...(config.freeHeadStartMs !== undefined
          ? { ":freeHeadStartMs": config.freeHeadStartMs }
          : undefined),
      }
    : undefined;

const takeoverAttributeValues = (
  args: TakeoverArgs & { readonly target: TakeoverTarget },
) => ({
  ...args.finishArgs.values,
  ...(args.target.senior ? { ":role": args.target.senior } : undefined),
  ...(args.target.pool.poolId
    ? { ":pool": args.target.pool.poolId }
    : undefined),
  ...configValues(args.target.config),
  ":queued": "queued",
  ":next": args.assignment.generation + 1,
  ":size": args.target.pool.size,
  ":reason": `a Sr Engineer is taking over: ${args.takeover}`,
  ":now": args.now,
  ":q": queueFor(args.target.pool.poolId),
  ":qsk": `${args.now}#${args.finishArgs.assignmentId}`,
  ":t": true,
  ":why": args.takeover,
  ":instructions": takeoverInstructions(
    args.assignment.instructions,
    args.takeover,
  ),
  ":cost": args.finishArgs.result.usage?.costUsd ?? 0,
});

export const buildTakeoverUpdate = async (
  ctx: CoordinatorContext,
  args: TakeoverArgs,
) => {
  const target = await resolveTakeoverTarget(ctx, args.assignment);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(args.finishArgs.assignmentId),
      UpdateExpression: takeoverExpression(target),
      ConditionExpression: `${args.finishArgs.condition} AND (attribute_not_exists(cancelRequested) OR cancelRequested <> :t) AND attribute_not_exists(guardDenied)`,
      ExpressionAttributeNames: {
        ...args.finishArgs.names,
        "#state": "state",
        "#role": "role",
        "#size": "size",
      },
      ExpressionAttributeValues: takeoverAttributeValues({ ...args, target }),
    },
  };
};
