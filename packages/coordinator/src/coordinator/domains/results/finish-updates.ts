import type { ResultRequest, classifyOutcome } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { SENIOR_TAKEOVER } from "../../../substrate/types/assignment";
import type { filterScreenshots } from "./bundles";
import { buildTakeoverUpdate } from "./takeover-updates";
import type { FinishAttemptArgs, UploadedCommits } from "./types";

export interface FinishPlan {
  readonly assignment: AssignmentRecord;
  readonly classification: ReturnType<typeof classifyOutcome>;
  readonly takeover: string | undefined;
  readonly now: string;
}

export const buildFinishOutbox = (ctx: CoordinatorContext, plan: FinishPlan) =>
  outboxPut(ctx, {
    taskId: plan.assignment.taskId,
    assignmentId: plan.assignment.assignmentId,
    state: plan.takeover ? "queued" : plan.classification.state,
    reason: plan.takeover ? SENIOR_TAKEOVER : plan.classification.reason,
    detail: plan.takeover ? { takeover: plan.takeover } : undefined,
    source: plan.assignment.source,
    now: plan.now,
  });

export const buildFinalAssignmentUpdate = (
  ctx: CoordinatorContext,
  args: {
    readonly finishArgs: FinishAttemptArgs;
    readonly classification: ReturnType<typeof classifyOutcome>;
    readonly now: string;
  },
) => ({
  Update: {
    TableName: ctx.tableName,
    Key: key.assignment(args.finishArgs.assignmentId),
    UpdateExpression:
      "SET #state = :final, reason = :reason, updatedAt = :now REMOVE leaseOwner, leaseExpiresAt, gsi1pk, gsi1sk ADD costUsd :cost",
    ConditionExpression: args.finishArgs.condition,
    ExpressionAttributeNames: { ...args.finishArgs.names, "#state": "state" },
    ExpressionAttributeValues: {
      ...args.finishArgs.values,
      ":final": args.classification.state,
      ":reason": args.classification.reason,
      ":now": args.now,
      ":cost": args.finishArgs.result.usage?.costUsd ?? 0,
    },
  },
});

interface AttemptResultArgs {
  readonly assignment: AssignmentRecord;
  readonly result: Omit<ResultRequest, "generation">;
  readonly uploaded: UploadedCommits;
  readonly screenshots: ReturnType<typeof filterScreenshots>;
  readonly now: string;
}

const commitResultValues = (
  commits: Omit<ResultRequest, "generation">["commits"],
  uploaded: UploadedCommits,
) => ({
  ...(commits
    ? {
        ":base": commits.baseSha,
        ":head": commits.headSha,
        ":branch": commits.branch ?? null,
      }
    : { ":base": null, ":head": null, ":branch": null }),
  ":ref": uploaded.commitsRef ?? null,
  ":changes": uploaded.changesRef ?? null,
  ":workspace": uploaded.workspaceChanges,
});

const attemptImagesValue = (assignment: AssignmentRecord) =>
  assignment.imageCount
    ? { count: assignment.imageCount, costUsd: assignment.imageCostUsd ?? 0 }
    : null;

const attemptResultValues = (args: AttemptResultArgs) => ({
  ...commitResultValues(args.result.commits, args.uploaded),
  ":outcome": args.result.outcome,
  ":prov": args.result.provenance,
  ":now": args.now,
  ":screenshots": args.screenshots,
  ":usage": args.result.usage ?? null,
  ":steered": args.result.steeringDelivered ?? [],
  ":phaseReceipts": args.result.phaseReceipts ?? [],
  ":images": attemptImagesValue(args.assignment),
});

export const buildAttemptResultUpdate = (
  ctx: CoordinatorContext,
  args: AttemptResultArgs,
) => ({
  Update: {
    TableName: ctx.tableName,
    Key: key.attempt(args.assignment.assignmentId, args.result.attemptId),
    UpdateExpression:
      "SET #result = :outcome, provenance = :prov, finishedAt = :now, commitsRef = :ref, changesRef = :changes, baseSha = :base, headSha = :head, branch = :branch, workspaceChanges = :workspace, screenshots = :screenshots, #usage = :usage, images = :images, steeringDelivered = :steered, phaseReceipts = :phaseReceipts, countedAt = :now",
    ConditionExpression:
      "attribute_not_exists(finishedAt) AND attribute_not_exists(countedAt)",
    ExpressionAttributeNames: { "#result": "result", "#usage": "usage" },
    ExpressionAttributeValues: attemptResultValues(args),
  },
});

export type FinishTxItems = NonNullable<
  ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
>;

export const GUARD_BLOCKED = new Set<string>([
  "changes",
  "no_changes",
  "needs_input",
  "artifact",
]);

export const sendFinishTx = async (
  ctx: CoordinatorContext,
  items: FinishTxItems,
): Promise<boolean> => {
  try {
    await ctx.client.send(new TransactWriteCommand({ TransactItems: items }));

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};

export const resolveAssignmentUpdate = (
  ctx: CoordinatorContext,
  args: FinishAttemptArgs,
  plan: FinishPlan,
) => {
  const finishArgs = GUARD_BLOCKED.has(args.result.outcome.kind)
    ? {
        ...args,
        condition: `${args.condition} AND attribute_not_exists(guardDenied)`,
      }
    : args;

  return plan.takeover
    ? buildTakeoverUpdate(ctx, {
        finishArgs,
        assignment: plan.assignment,
        takeover: plan.takeover,
        now: plan.now,
      })
    : buildFinalAssignmentUpdate(ctx, {
        finishArgs,
        classification: plan.classification,
        now: plan.now,
      });
};
