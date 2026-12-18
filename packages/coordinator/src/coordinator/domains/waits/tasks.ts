import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import {
  setTaskWaitingRaw,
  toggleTaskAttr,
} from "../../../substrate/middleware/store";
import type {
  UrgentRecord,
  WaitingRecord,
} from "../../../substrate/types/task";
import { tryConditional } from "../../../substrate/utils/conditional";

export const setTaskWaiting = async (
  ctx: CoordinatorContext,
  taskId: string,
  waiting: WaitingRecord | null,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "setTaskWaiting",
    owner: "*",
    subject: taskId,
  });

  await setTaskWaitingRaw(ctx, taskId, waiting);
};

export const noteBlocked = async (
  ctx: CoordinatorContext,
  taskId: string,
  at: string | undefined,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "noteBlocked",
    owner: "*",
    subject: taskId,
  });

  await toggleTaskAttr(ctx, {
    taskId,
    attr: "blockedAt",
    value: at || undefined,
  });
};

export const noteUrgent = async (
  ctx: CoordinatorContext,
  taskId: string,
  urgent: UrgentRecord | undefined,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "noteUrgent",
    owner: "*",
    subject: taskId,
  });

  await toggleTaskAttr(ctx, { taskId, attr: "urgent", value: urgent });
};

export const markWaitLanded = async (
  ctx: CoordinatorContext,
  taskId: string,
  assignmentId: string,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "markWaitLanded",
    owner: "*",
    subject: taskId,
  });

  await tryConditional(() =>
    ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.task(taskId),
        UpdateExpression: "SET waiting.landed = :t",
        ConditionExpression: "waiting.assignmentId = :a",
        ExpressionAttributeValues: { ":t": true, ":a": assignmentId },
      }),
    ),
  );
};
