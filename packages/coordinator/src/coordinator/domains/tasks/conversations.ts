import { isTerminal } from "@kado/protocol";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { readTaskRaw } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { TaskRecord } from "../../../substrate/types/task";
import { getAssignment } from "./queries";

export const putConversation = async (
  ctx: CoordinatorContext,
  conversation: string,
  taskId: string,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.conversation(conversation),
        type: "conversation",
        taskId,
        updatedAt: ctx.now().toISOString(),
      },
    }),
  );
};

export const activeAssignment = async (
  ctx: CoordinatorContext,
  task: TaskRecord,
): Promise<AssignmentRecord | undefined> => {
  const reversed = task.assignmentIds.toReversed();

  const assignments = await Promise.all(
    reversed.map((id) => getAssignment(ctx, id)),
  );

  return assignments.find((a) => a !== undefined && !isTerminal(a.state));
};

export const taskForConversation = async (
  ctx: CoordinatorContext,
  conversation: string,
): Promise<TaskRecord | undefined> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "read",
    operation: "taskForConversation",
    owner: "*",
    subject: conversation,
  });

  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.conversation(conversation),
      ConsistentRead: true,
    }),
  );

  return Item ? readTaskRaw(ctx, String(Item.taskId)) : undefined;
};

export const openTask = async (
  ctx: CoordinatorContext,
  conversation: string,
): Promise<{ task: TaskRecord; active: AssignmentRecord } | undefined> => {
  const task = await taskForConversation(ctx, conversation);
  const active = task ? await activeAssignment(ctx, task) : undefined;

  return task && active ? { task, active } : undefined;
};
