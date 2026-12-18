import type { AssignmentState } from "@kado/protocol";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "../../../errors";
import { key } from "../../../table";
import {
  auditTaskRead,
  auditTaskWrite,
} from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import {
  queryAll,
  readAssignmentRaw,
  readTaskRaw,
  scanType,
} from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { AttemptRecord } from "../../../substrate/types/attempt";
import { readAssignments, readAttempt } from "../../../substrate/types/readers";
import type { TaskRecord } from "../../../substrate/types/task";
import { strip } from "../../../substrate/utils/dynamo";
import { retryOcc } from "../../../substrate/utils/occ";

export const getAssignment = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<AssignmentRecord | undefined> => {
  await auditTaskRead(ctx, "getAssignment", assignmentId);

  return readAssignmentRaw(ctx, assignmentId);
};

export const getAttempt = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  attemptId: string,
): Promise<AttemptRecord | undefined> => {
  await auditTaskRead(ctx, "getAttempt", `${assignmentId}#${attemptId}`);

  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.attempt(assignmentId, attemptId),
      ConsistentRead: true,
    }),
  );

  return Item ? readAttempt(Item) : undefined;
};

export const getTask = async (
  ctx: CoordinatorContext,
  taskId: string,
): Promise<TaskRecord | undefined> => {
  await auditTaskRead(ctx, "getTask", taskId);

  return readTaskRaw(ctx, taskId);
};

export const describeAssignment = async (
  ctx: CoordinatorContext,
  assignmentId: string,
) => {
  await auditTaskRead(ctx, "describeAssignment", assignmentId);

  const assignment = await readAssignmentRaw(ctx, assignmentId);

  if (!assignment) {
    throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk AND sk > :sk",
    ExpressionAttributeValues: {
      ":pk": key.assignment(assignmentId).pk,
      ":sk": "ATT#",
    },
    ConsistentRead: true,
  });

  return {
    assignment,
    attempts: items.filter((i) => i.type === "attempt").map(strip),
    events: items.filter((i) => i.type === "event").map(strip),
  };
};

export const listAssignments = async (
  ctx: CoordinatorContext,
  state?: AssignmentState,
): Promise<Array<AssignmentRecord>> => {
  await auditTaskRead(ctx, "listAssignments");

  const items = readAssignments(await scanType(ctx, "assignment"));

  return items
    .filter((item) => !state || item.state === state)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
};

const sendPullRequestUpdate = (
  ctx: CoordinatorContext,
  task: TaskRecord,
  all: ReadonlyArray<string>,
) => {
  const prev = task.workspacePullRequests;

  return ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.task(task.taskId),
      UpdateExpression: "SET workspacePullRequests = :v",
      ConditionExpression: prev
        ? "attribute_exists(pk) AND workspacePullRequests = :prev"
        : "attribute_exists(pk) AND attribute_not_exists(workspacePullRequests)",
      ExpressionAttributeValues: prev
        ? { ":v": all, ":prev": prev }
        : { ":v": all },
    }),
  );
};

const tryAddPullRequests = async (
  ctx: CoordinatorContext,
  taskId: string,
  urls: ReadonlyArray<string>,
): Promise<boolean> => {
  const task = await getTask(ctx, taskId);

  if (!task) {
    return true;
  }

  const existing = task.workspacePullRequests ?? [];
  const all = [...new Set([...existing, ...urls])];

  if (all.length === existing.length) {
    return true;
  }

  await sendPullRequestUpdate(ctx, task, all);

  return true;
};

export const addWorkspacePullRequests = async (
  ctx: CoordinatorContext,
  taskId: string,
  urls: ReadonlyArray<string>,
): Promise<void> => {
  if (!urls.length) {
    return;
  }

  await auditTaskWrite(ctx, "addWorkspacePullRequests", taskId);

  await retryOcc(`task ${taskId}`, () => tryAddPullRequests(ctx, taskId, urls));
};
