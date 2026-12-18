import type { AssignmentState, LeaseRef, WaitRequest } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  CoordinatorError,
  cancelledIndexes,
  isConditionalFailure,
} from "../../../errors";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import type { WorkerRecord } from "../../../substrate/types/org";
import { getAssignment } from "../tasks/queries";
import { fence, leaseValues, staleOwner } from "./fencing";

interface MoveWaitingSpec {
  readonly operation: "wait" | "answered";
  readonly from: AssignmentState;
  readonly to: AssignmentState;
  readonly set?: string;
  readonly remove: string;
  readonly values?: Record<string, string>;
  readonly detail: Record<string, string>;
}

interface MoveArgs {
  readonly worker: WorkerRecord;
  readonly assignmentId: string;
  readonly lease: LeaseRef;
  readonly move: MoveWaitingSpec;
}

const WAIT_GUARD = " AND attribute_not_exists(guardDenied)";

const buildMoveWaitingUpdate = (
  ctx: CoordinatorContext,
  args: MoveArgs,
  timing: { readonly now: string; readonly expiresAt: string },
) => {
  const f = fence(args.worker, args.lease);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(args.assignmentId),
      UpdateExpression: `SET #state = :to, leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk${args.move.set ? `, ${args.move.set}` : ""} REMOVE ${args.move.remove}`,
      ConditionExpression: `${f.condition} AND #state = :from${args.move.operation === "wait" ? WAIT_GUARD : ""}`,
      ExpressionAttributeNames: f.names,
      ExpressionAttributeValues: {
        ...f.values,
        ...args.move.values,
        ":to": args.move.to,
        ":from": args.move.from,
        ":exp": timing.expiresAt,
        ":now": timing.now,
        ":lsk": `${timing.expiresAt}#${args.assignmentId}`,
      },
    },
  };
};

const loadWaitingAssignment = async (
  ctx: CoordinatorContext,
  args: MoveArgs,
): Promise<AssignmentRecord> => {
  await auditStore(ctx, {
    store: "leases",
    action: "write",
    operation: args.move.operation,
    owner: "*",
    subject: args.assignmentId,
  });

  const assignment = await getAssignment(ctx, args.assignmentId);

  if (!assignment) {
    throw new CoordinatorError(
      "not_found",
      `no assignment ${args.assignmentId}`,
    );
  }

  if (args.move.operation === "wait" && assignment.guardDenied) {
    throw new CoordinatorError(
      "forbidden",
      `guard denied ${assignment.guardDenied.rule}; cannot wait`,
    );
  }

  return assignment;
};

const moveWaiting = async (
  ctx: CoordinatorContext,
  args: MoveArgs,
): Promise<void> => {
  const assignment = await loadWaitingAssignment(ctx, args);
  const timing = leaseValues(ctx);

  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: [
          buildMoveWaitingUpdate(ctx, args, timing),
          outboxPut(ctx, {
            taskId: assignment.taskId,
            assignmentId: args.assignmentId,
            state: args.move.to,
            detail: args.move.detail,
            source: assignment.source,
            now: timing.now,
          }),
        ],
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
      throw await staleOwner(ctx, args.assignmentId);
    }

    throw error;
  }
};

export const wait = (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly request: WaitRequest;
  },
): Promise<void> =>
  moveWaiting(ctx, {
    ...args,
    lease: args.request,
    move: {
      operation: "wait",
      from: "running",
      to: "waiting_for_input",
      set: "question = :q",
      remove: "answer",
      values: { ":q": args.request.question },
      detail: { question: args.request.question },
    },
  });

export const answered = (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly lease: LeaseRef;
  },
): Promise<void> =>
  moveWaiting(ctx, {
    ...args,
    move: {
      operation: "answered",
      from: "waiting_for_input",
      to: "running",
      remove: "answer, question",
      detail: { machineName: args.worker.machineName },
    },
  });
