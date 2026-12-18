import type { HeartbeatResponse, LeaseRef, StartRequest } from "@kado/protocol";
import { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { key } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import {
  outboxPut,
  readAssignmentRaw,
  requireAssignmentForStart,
} from "../../../substrate/middleware/store";
import type { WorkerRecord } from "../../../substrate/types/org";
import { fence, leaseValues, staleOwner } from "./fencing";
import { formatHeartbeatResponse } from "./heartbeat-format";

const buildStartUpdate = (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly lease: StartRequest;
    readonly now: string;
    readonly expiresAt: string;
  },
) => {
  const f = fence(args.worker, args.lease);

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(args.assignmentId),
      UpdateExpression:
        "SET #state = :running, leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk, steerable = :steer",
      ConditionExpression: `${f.condition} AND #state = :claimed`,
      ExpressionAttributeNames: f.names,
      ExpressionAttributeValues: {
        ...f.values,
        ":steer": args.lease.steering === true,
        ":running": "running",
        ":claimed": "claimed",
        ":exp": args.expiresAt,
        ":now": args.now,
        ":lsk": `${args.expiresAt}#${args.assignmentId}`,
      },
    },
  };
};

export const start = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly lease: StartRequest;
  },
): Promise<HeartbeatResponse> => {
  const assignment = await requireAssignmentForStart(ctx, args.assignmentId);
  const { now, expiresAt } = leaseValues(ctx);

  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: [
          buildStartUpdate(ctx, { ...args, now, expiresAt }),
          outboxPut(ctx, {
            taskId: assignment.taskId,
            assignmentId: args.assignmentId,
            state: "running",
            detail: { machineName: args.worker.machineName },
            source: assignment.source,
            now,
          }),
        ],
      }),
    );
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw await staleOwner(ctx, args.assignmentId);
    }

    throw error;
  }

  const current = await readAssignmentRaw(ctx, args.assignmentId);

  return { expiresAt, cancelRequested: Boolean(current?.cancelRequested) };
};

const sendHeartbeatUpdate = (
  ctx: CoordinatorContext,
  assignmentId: string,
  args: {
    readonly f: ReturnType<typeof fence>;
    readonly now: string;
    readonly expiresAt: string;
  },
) =>
  ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.assignment(assignmentId),
      UpdateExpression:
        "SET leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk",
      ConditionExpression: args.f.condition,
      ExpressionAttributeNames: args.f.names,
      ExpressionAttributeValues: {
        ...args.f.values,
        ":exp": args.expiresAt,
        ":now": args.now,
        ":lsk": `${args.expiresAt}#${assignmentId}`,
      },
      ReturnValues: "ALL_NEW",
    }),
  );

export const heartbeat = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly lease: LeaseRef;
  },
): Promise<HeartbeatResponse> => {
  await auditStore(ctx, {
    store: "leases",
    action: "write",
    operation: "heartbeat",
    owner: "*",
    subject: args.assignmentId,
  });

  const f = fence(args.worker, args.lease);
  const { now, expiresAt } = leaseValues(ctx);

  try {
    const { Attributes } = await sendHeartbeatUpdate(ctx, args.assignmentId, {
      f,
      now,
      expiresAt,
    });

    return formatHeartbeatResponse(expiresAt, Attributes);
  } catch (error) {
    if (isConditionalFailure(error)) {
      throw await staleOwner(ctx, args.assignmentId);
    }

    throw error;
  }
};
