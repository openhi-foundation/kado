import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { orgOf } from "../../../budget";
import { cancelledIndexes } from "../../../errors";
import { newId } from "../../../ids";
import { auditTask } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type {
  CreateTaskInput,
  CreateTaskResult,
} from "../../../substrate/types/task";
import { buildCreateAssignmentItem } from "./assignment-builders";
import {
  buildConversationPuts,
  buildQueuedOutbox,
  buildTaskRecord,
} from "./builders";
import { resolveCreateContext, resolveDuplicateCreate } from "./create-context";
import { buildDeliveryPut } from "./deliveries";

interface CreateTxArgs {
  readonly input: CreateTaskInput;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly now: string;
  readonly resolved: Awaited<ReturnType<typeof resolveCreateContext>>;
}

const buildCreateTxItems = (ctx: CoordinatorContext, args: CreateTxArgs) => {
  const { input, taskId, assignmentId, now, resolved } = args;

  const assignmentItem = buildCreateAssignmentItem({
    input,
    taskId,
    assignmentId,
    now,
    ...resolved,
  });

  return [
    buildDeliveryPut(ctx, { source: input.source, taskId, assignmentId, now }),
    { Put: { TableName: ctx.tableName, Item: buildTaskRecord(args) } },
    { Put: { TableName: ctx.tableName, Item: assignmentItem } },
    buildQueuedOutbox(ctx, {
      taskId,
      assignmentId,
      source: input.source,
      kind: input.kind,
      held: resolved.held,
      now,
    }),
    ...buildConversationPuts(ctx, args),
  ];
};

const commitCreateTransaction = async (
  ctx: CoordinatorContext,
  args: CreateTxArgs,
): Promise<void> => {
  await ctx.client.send(
    new TransactWriteCommand({
      TransactItems: buildCreateTxItems(ctx, args),
    }),
  );
};

export const createTask = async (
  ctx: CoordinatorContext,
  input: CreateTaskInput,
): Promise<CreateTaskResult> => {
  const now = ctx.now().toISOString();
  const taskId = newId("tsk");
  const assignmentId = newId("asg");

  await auditTask(ctx, {
    action: "write",
    operation: "createTask",
    owner: orgOf(input.repository),
    subject: taskId,
  });

  const resolved = await resolveCreateContext(ctx, input, taskId);

  try {
    await commitCreateTransaction(ctx, {
      input,
      taskId,
      assignmentId,
      now,
      resolved,
    });
  } catch (error) {
    const dup = await resolveDuplicateCreate(
      ctx,
      input,
      cancelledIndexes(error),
    );

    if (dup) {
      return dup;
    }

    throw error;
  }

  return { taskId, assignmentId, duplicate: false };
};
