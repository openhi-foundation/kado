import { isTerminal } from "@kado/protocol";
import { DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { scanType } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { SourceRef } from "../../../substrate/types/common";
import type { PullRequestRecord } from "../../../substrate/types/github";
import {
  tryReadAssignment,
  tryReadPullRequest,
} from "../../../substrate/types/readers";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { putPullRequest } from "../pulls/records";
import { getTask } from "../tasks/queries";

const rewriteSourceRepo = (
  source: SourceRef,
  from: string,
  to: string,
): SourceRef | undefined => {
  const c = source.context ?? {};
  const [toOwner, toRepo] = to.split("/");

  const matches =
    Boolean(c.owner) &&
    Boolean(c.repo) &&
    sameIgnoreCase(`${String(c.owner)}/${String(c.repo)}`, from);

  return matches
    ? { ...source, context: { ...c, owner: toOwner, repo: toRepo } }
    : undefined;
};

const moveAssignmentRecord = async (
  ctx: CoordinatorContext,
  input: {
    readonly assignment: AssignmentRecord;
    readonly from: string;
    readonly to: string;
  },
): Promise<void> => {
  const source =
    rewriteSourceRepo(input.assignment.source, input.from, input.to) ??
    input.assignment.source;

  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.assignment(input.assignment.assignmentId),
      UpdateExpression: "SET repository = :r, #source = :s",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: { "#source": "source" },
      ExpressionAttributeValues: { ":r": input.to, ":s": source },
    }),
  );
};

const moveTaskSource = async (
  ctx: CoordinatorContext,
  input: {
    readonly taskId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<void> => {
  const task = await getTask(ctx, input.taskId);
  const source = task && rewriteSourceRepo(task.source, input.from, input.to);

  if (!source) {
    return;
  }

  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.task(input.taskId),
      UpdateExpression: "SET #source = :s",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: { "#source": "source" },
      ExpressionAttributeValues: { ":s": source },
    }),
  );
};

export const movePullRequests = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  const matching = (await scanType(ctx, "pull_request"))
    .map(tryReadPullRequest)
    .filter((pr): pr is PullRequestRecord =>
      Boolean(pr && sameIgnoreCase(pr.repository, from)),
    );

  await Promise.all(
    matching.map(async (pr) => {
      await putPullRequest(ctx, { ...pr, repository: to });

      if (!sameIgnoreCase(from, to)) {
        await ctx.client.send(
          new DeleteCommand({
            TableName: ctx.tableName,
            Key: key.pullRequest(from, pr.number),
          }),
        );
      }
    }),
  );

  return matching.length;
};

export const moveActiveAssignmentsAndTasks = async (
  ctx: CoordinatorContext,
  from: string,
  to: string,
): Promise<number> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "moveRepository",
    owner: orgOf(to),
  });

  const matching = (await scanType(ctx, "assignment"))
    .map(tryReadAssignment)
    .filter(
      (a): a is AssignmentRecord =>
        a !== undefined &&
        !isTerminal(a.state) &&
        sameIgnoreCase(a.repository, from),
    );

  await Promise.all(
    matching.map((assignment) =>
      moveAssignmentRecord(ctx, { assignment, from, to }),
    ),
  );

  const taskIds = [...new Set(matching.map((a) => a.taskId))];

  await Promise.all(
    taskIds.map((taskId) => moveTaskSource(ctx, { taskId, from, to })),
  );

  return matching.length;
};
