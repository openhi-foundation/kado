import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { cancelledIndexes } from "../../../errors";
import { newId } from "../../../ids";
import { key } from "../../../table";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AddAssignmentInput } from "../../../substrate/types/assignment";
import { buildFollowUpItem } from "./assignment-builders";
import { buildQueuedOutbox, lookupDuplicateDelivery } from "./builders";
import { buildDeliveryPut } from "./deliveries";
import { loadFollowUpContext } from "./follow-up";

interface AddAssignmentTxArgs {
  readonly taskId: string;
  readonly assignmentId: string;
  readonly input: AddAssignmentInput;
  readonly now: string;
  readonly resolved: Awaited<ReturnType<typeof loadFollowUpContext>>;
}

const buildAddAssignmentTxItems = (
  ctx: CoordinatorContext,
  args: AddAssignmentTxArgs,
) => {
  const { taskId, assignmentId, input, now, resolved } = args;

  const assignmentItem = buildFollowUpItem({
    taskId,
    assignmentId,
    input,
    ...resolved,
    now,
  });

  return [
    buildDeliveryPut(ctx, { source: input.source, taskId, assignmentId, now }),
    {
      Update: {
        TableName: ctx.tableName,
        Key: key.task(taskId),
        UpdateExpression: "SET assignmentIds = list_append(assignmentIds, :a)",
        ExpressionAttributeValues: { ":a": [assignmentId] },
      },
    },
    { Put: { TableName: ctx.tableName, Item: assignmentItem } },
    buildQueuedOutbox(ctx, {
      taskId,
      assignmentId,
      source: input.source,
      kind: resolved.first.kind,
      held: resolved.held,
      now,
    }),
  ];
};

const commitAddAssignmentTx = async (
  ctx: CoordinatorContext,
  args: AddAssignmentTxArgs,
): Promise<void> => {
  await ctx.client.send(
    new TransactWriteCommand({
      TransactItems: buildAddAssignmentTxItems(ctx, args),
    }),
  );
};

export const addAssignment = async (
  ctx: CoordinatorContext,
  taskId: string,
  input: AddAssignmentInput,
): Promise<{ assignmentId: string; duplicate: boolean }> => {
  await auditTaskWrite(ctx, "addAssignment", taskId);

  const resolved = await loadFollowUpContext(ctx, taskId, input);
  const now = ctx.now().toISOString();
  const assignmentId = newId("asg");

  try {
    await commitAddAssignmentTx(ctx, {
      taskId,
      assignmentId,
      input,
      now,
      resolved,
    });
  } catch (error) {
    if (cancelledIndexes(error).includes(0)) {
      const dup = await lookupDuplicateDelivery(ctx, input.source);

      return { assignmentId: dup.assignmentId, duplicate: true };
    }

    throw error;
  }

  return { assignmentId, duplicate: false };
};
