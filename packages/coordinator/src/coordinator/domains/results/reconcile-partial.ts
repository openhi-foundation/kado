import type { TaskSize } from "@kado/protocol";
import { key, queueFor } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { MAX_LOST_ATTEMPTS } from "../../../substrate/types/assignment";
import type { WorkspaceChanges } from "../../../substrate/types/common";
import { collectOptionalSets } from "../../../substrate/utils/dynamo";
import type { resolveWaitCarryResume } from "./assignment-transitions";
import { LEASE_AND_ATTEMPT_REMOVALS } from "./assignment-transitions";
import type { buildContinueFrom } from "./partials";
import type { PartialUpload, ReconcileContext } from "./types";

type CarryResume = Awaited<ReturnType<typeof resolveWaitCarryResume>>;

interface RequeueUpdateArgs {
  readonly ctx: ReconcileContext;
  readonly continueFrom: ReturnType<typeof buildContinueFrom>;
  readonly bigger:
    { readonly poolId: string; readonly size: TaskSize } | undefined;
  readonly resume: CarryResume;
  readonly timeLimits: number;
  readonly lost: number;
  readonly now: string;
}

const requeueReason = (args: RequeueUpdateArgs): string =>
  args.ctx.request.handback !== "time_limit"
    ? `previous attempt did not finish (${args.lost} of ${MAX_LOST_ATTEMPTS} tries)`
    : `previous run reached its time limit; continuing from its work${args.bigger ? ` on a ${args.bigger.size} machine` : ""}`;

export const isWaitHandback = (a: ReconcileContext["assignment"]) =>
  (a.state === "reconciliation_required" || a.state === "waiting_for_input") &&
  Boolean(a.question);

const requeueOptionalSets = (args: RequeueUpdateArgs, resume: CarryResume) =>
  collectOptionalSets([
    {
      when: args.continueFrom.length > 0,
      set: "continueFrom = :cf",
      values: { ":cf": args.continueFrom },
    },
    {
      when: Boolean(args.bigger),
      set: "poolId = :pool, size = :size",
      values: args.bigger && {
        ":pool": args.bigger.poolId,
        ":size": args.bigger.size,
      },
    },
    {
      when: args.ctx.request.handback === "time_limit",
      set: "timeLimitHandbacks = :tl",
      values: { ":tl": args.timeLimits },
    },
    {
      when: !args.ctx.request.handback,
      set: "lostAttempts = :lost",
      values: { ":lost": args.lost },
    },
    {
      when: Boolean(resume),
      set: "#resume = :resume",
      names: { "#resume": "resume" },
      values: { ":resume": resume },
    },
  ]);

const requeueCondition = (ctx: ReconcileContext, hasResume: boolean) => {
  const base = `${ctx.condition} AND (attribute_not_exists(cancelRequested) OR cancelRequested <> :true) AND attribute_not_exists(guardDenied)`;

  return !hasResume && isWaitHandback(ctx.assignment)
    ? `${base} AND attribute_not_exists(answer)`
    : base;
};

export const buildRequeueAssignmentUpdate = (
  ctx: CoordinatorContext,
  args: RequeueUpdateArgs,
) => {
  const optional = requeueOptionalSets(args, args.resume);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(args.ctx.assignmentId),
      UpdateExpression: `SET ${["#state = :queued, generation = :next, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason", ...optional.sets].join(", ")} REMOVE ${LEASE_AND_ATTEMPT_REMOVALS} ADD costUsd :cost`,
      ConditionExpression: requeueCondition(args.ctx, Boolean(args.resume)),
      ExpressionAttributeNames: { ...args.ctx.names, ...optional.names },
      ExpressionAttributeValues: {
        ...args.ctx.values,
        ":queued": "queued",
        ":next": args.ctx.assignment.generation + 1,
        ":now": args.now,
        ":q": queueFor(args.bigger?.poolId ?? args.ctx.assignment.poolId),
        ":qsk": `${args.now}#${args.ctx.assignmentId}`,
        ":reason": requeueReason(args),
        ":cost": args.ctx.usage?.costUsd ?? 0,
        ":true": true,
        ...optional.values,
      },
    },
  };
};

export const buildAbandonedAttemptUpdate = (
  ctx: CoordinatorContext,
  args: {
    readonly ctx: ReconcileContext;
    readonly partial: PartialUpload | undefined;
    readonly partialWorkspace: ReadonlyArray<WorkspaceChanges>;
    readonly now: string;
  },
) => {
  const optional = collectOptionalSets([
    {
      when: Boolean(args.partial),
      set: "partialCommitsRef = :pc, partialChangesRef = :pch, partialHeadSha = :ph",
      values: args.partial && {
        ":pc": args.partial.commitsRef,
        ":pch": args.partial.changesRef,
        ":ph": args.partial.headSha,
      },
    },
    {
      when: args.partialWorkspace.length > 0,
      set: "partialWorkspace = :pw",
      values: { ":pw": args.partialWorkspace },
    },
  ]);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.attempt(args.ctx.assignmentId, args.ctx.request.attemptId),
      ConditionExpression: "attribute_not_exists(countedAt)",
      ExpressionAttributeNames: { "#usage": "usage" },
      UpdateExpression: `SET ${["abandonedAt = :now, countedAt = :now, #usage = :usage", ...optional.sets].join(", ")}`,
      ExpressionAttributeValues: {
        ":now": args.now,
        ":usage": args.ctx.usage ?? null,
        ...optional.values,
      },
    },
  };
};
