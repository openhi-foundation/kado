import type { AssignmentState } from "@kado/protocol";
import { isTerminal } from "@kado/protocol";
import { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  CoordinatorError,
  cancelledIndexes,
  isConditionalFailure,
} from "../../../errors";
import { key } from "../../../table";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { getAssignment } from "../tasks/queries";

type CancelTxItems = NonNullable<
  ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
>;

const sendCancel = async (run: () => Promise<void>): Promise<void> => {
  try {
    await run();
  } catch (error) {
    if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
      throw new CoordinatorError(
        "conflict",
        "the assignment changed; check its state and retry",
      );
    }

    throw error;
  }
};

const buildImmediateCancelUpdate = (
  ctx: CoordinatorContext,
  args: {
    readonly assignment: AssignmentRecord;
    readonly reason: string;
    readonly now: string;
  },
) => ({
  TableName: ctx.tableName,
  Key: key.assignment(args.assignment.assignmentId),
  UpdateExpression:
    "SET #state = :canceled, generation = :bump, updatedAt = :now, reason = :reason REMOVE gsi1pk, gsi1sk, leaseOwner, leaseExpiresAt",
  ConditionExpression: "generation = :gen AND #state = :state",
  ExpressionAttributeNames: { "#state": "state" },
  ExpressionAttributeValues: {
    ":canceled": "canceled",
    ":bump": args.assignment.generation + 1,
    ":now": args.now,
    ":reason": args.reason,
    ":gen": args.assignment.generation,
    ":state": args.assignment.state,
  },
});

export const cancelAssignmentTx = (
  ctx: CoordinatorContext,
  args: {
    readonly assignment: AssignmentRecord;
    readonly reason: string;
    readonly now: string;
    readonly taskId?: string;
    readonly extraItems?: CancelTxItems;
  },
): Promise<void> =>
  sendCancel(async () => {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: buildImmediateCancelUpdate(ctx, {
              assignment: args.assignment,
              reason: args.reason,
              now: args.now,
            }),
          },
          outboxPut(ctx, {
            taskId: args.taskId ?? args.assignment.taskId,
            assignmentId: args.assignment.assignmentId,
            state: "canceled",
            reason: args.reason,
            source: args.assignment.source,
            now: args.now,
          }),
          ...(args.extraItems ?? []),
        ],
      }),
    );
  });

const requestDeferredCancel = (
  ctx: CoordinatorContext,
  assignment: AssignmentRecord,
  now: string,
): Promise<void> =>
  sendCancel(async () => {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.assignment(assignment.assignmentId),
        UpdateExpression: "SET cancelRequested = :true, updatedAt = :now",
        ConditionExpression: "generation = :gen AND #state = :state",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":true": true,
          ":now": now,
          ":gen": assignment.generation,
          ":state": assignment.state,
        },
      }),
    );
  });

const isImmediateCancel = (state: AssignmentState): boolean =>
  state === "queued" || state === "reconciliation_required";

export const requestCancel = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<AssignmentState> => {
  await auditTaskWrite(ctx, "requestCancel", assignmentId);

  const assignment = await getAssignment(ctx, assignmentId);

  if (!assignment) {
    throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  if (isTerminal(assignment.state)) {
    return assignment.state;
  }

  const immediate = isImmediateCancel(assignment.state);
  const now = ctx.now().toISOString();

  await (immediate
    ? cancelAssignmentTx(ctx, { assignment, reason: "canceled", now })
    : requestDeferredCancel(ctx, assignment, now));

  return immediate ? "canceled" : assignment.state;
};
