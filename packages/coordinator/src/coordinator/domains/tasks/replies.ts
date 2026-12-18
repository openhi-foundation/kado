import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";

export const setTaskStatusRest = async (
  ctx: CoordinatorContext,
  taskId: string,
  rest: string,
): Promise<void> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "setTaskStatusRest",
    owner: "*",
    subject: taskId,
  });

  await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.task(taskId),
      UpdateExpression: "SET statusRest = :r",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: { ":r": rest },
    }),
  );
};

const buildTaskReplyUpdate = (
  field: "statusCommentId" | "pullRequestUrl" | "checkinTs",
  value: string,
  extra: Record<string, string | number>,
) => {
  const extraEntries = Object.entries(extra);

  const nameEntries: Array<readonly [string, string]> = [
    ["#f", field],
    ...extraEntries.map(([k], i) => [`#e${i}`, k] as const),
  ];

  const valueEntries: Array<readonly [string, string | number]> = [
    [":v", value],
    ...extraEntries.map(([, v], i) => [`:e${i}`, v] as const),
  ];

  const clauses = ["#f = :v", ...extraEntries.map((_, i) => `#e${i} = :e${i}`)];

  return {
    UpdateExpression: `SET ${clauses.join(", ")}`,
    ExpressionAttributeNames: Object.fromEntries(nameEntries),
    ExpressionAttributeValues: Object.fromEntries(valueEntries),
  };
};

export const setTaskReply = async (
  ctx: CoordinatorContext,
  input: {
    readonly taskId: string;
    readonly field: "statusCommentId" | "pullRequestUrl" | "checkinTs";
    readonly value: string;
    readonly extra?: Record<string, string | number>;
  },
): Promise<boolean> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "setTaskReply",
    owner: "*",
    subject: input.taskId,
  });

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.task(input.taskId),
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(#f)",
        ...buildTaskReplyUpdate(input.field, input.value, input.extra ?? {}),
      }),
    );

    return true;
  } catch (error) {
    if (isConditionalFailure(error)) {
      return false;
    }

    throw error;
  }
};
