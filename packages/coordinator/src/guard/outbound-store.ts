import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "../errors";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { outboxPut, readAssignmentRaw } from "../substrate/middleware/store";
import type { OutboxRecord } from "../substrate/types/task";
import { retryOcc } from "../substrate/utils/occ";

const sendAllowOutbound = (
  ctx: CoordinatorContext,
  args: {
    readonly record: OutboxRecord;
    readonly fingerprint: string;
    readonly now: string;
  },
) =>
  ctx.client.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: ctx.tableName,
            Key: key.assignment(args.record.assignmentId),
            UpdateExpression:
              "SET outboundAllowed = list_append(if_not_exists(outboundAllowed, :none), :f)",
            ConditionExpression:
              "attribute_exists(pk) AND (attribute_not_exists(outboundAllowed) OR NOT contains(outboundAllowed, :fp))",
            ExpressionAttributeValues: {
              ":none": [],
              ":f": [args.fingerprint],
              ":fp": args.fingerprint,
            },
          },
        },
        outboxPut(ctx, {
          taskId: args.record.taskId,
          assignmentId: args.record.assignmentId,
          state: args.record.state,
          reason: args.record.reason,
          detail: args.record.detail,
          source: args.record.source,
          now: args.now,
        }),
      ],
    }),
  );

const checkAllowCompleted = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  fingerprint: string,
): Promise<true | undefined> => {
  const assignment = await readAssignmentRaw(ctx, assignmentId);

  if (!assignment) {
    throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  return assignment.outboundAllowed?.includes(fingerprint) ? true : undefined;
};

export const commitAllowOutbound = async (
  ctx: CoordinatorContext,
  record: OutboxRecord,
  fingerprint: string,
): Promise<void> => {
  const now = ctx.now().toISOString();

  await retryOcc(`assignment ${record.assignmentId}`, async () => {
    try {
      await sendAllowOutbound(ctx, { record, fingerprint, now });

      return true;
    } catch (error) {
      if (!isConditionalFailure(error)) {
        throw error;
      }

      return checkAllowCompleted(ctx, record.assignmentId, fingerprint);
    }
  });
};
