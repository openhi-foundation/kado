import type { AssignmentState } from "@kado/protocol";
import { stateAfterLeaseExpiry } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../../../errors";
import { INDEX, key, queueFor } from "../../../table";
import { auditLeaseWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { outboxPut, queryAll } from "../../../substrate/middleware/store";
import type { StoredTableItem } from "../../../substrate/middleware/store";
import type { AssignmentRecord } from "../../../substrate/types/assignment";
import { tryReadAssignment } from "../../../substrate/types/readers";
import { LEASE_AND_ATTEMPT_REMOVALS } from "./assignment-transitions";

const EXPIRY_REASON: Partial<Record<AssignmentState, string>> = {
  queued: "claim expired before work started",
  canceled: "canceled",
};

interface ExpiryTarget {
  readonly assignment: AssignmentRecord;
  readonly next: AssignmentState;
  readonly now: string;
}

const buildExpiryValues = ({ assignment, next, now }: ExpiryTarget) => ({
  ":next": next,
  ":bump": assignment.generation + 1,
  ":gen": assignment.generation,
  ":state": assignment.state,
  ":now": now,
  ":reason":
    EXPIRY_REASON[next] ??
    "worker unreachable; waiting for it to return or be reassigned",
  ...(next === "queued"
    ? {
        ":q": queueFor(assignment.poolId),
        ":qsk": `${now}#${assignment.assignmentId}`,
        ":true": true,
      }
    : undefined),
});

const buildExpiryUpdate = (ctx: CoordinatorContext, args: ExpiryTarget) => {
  const requeue = args.next === "queued";

  return {
    Update: {
      TableName: ctx.tableName,
      Key: key.assignment(args.assignment.assignmentId),
      UpdateExpression: requeue
        ? `SET #state = :next, generation = :bump, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason REMOVE ${LEASE_AND_ATTEMPT_REMOVALS}`
        : "SET #state = :next, generation = :bump, updatedAt = :now, reason = :reason REMOVE leaseOwner, leaseExpiresAt, gsi1pk, gsi1sk",
      ConditionExpression: requeue
        ? "generation = :gen AND #state = :state AND leaseExpiresAt < :now AND (attribute_not_exists(cancelRequested) OR cancelRequested <> :true)"
        : "generation = :gen AND #state = :state AND leaseExpiresAt < :now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: buildExpiryValues(args),
    },
  };
};

const buildExpiryOutbox = (ctx: CoordinatorContext, args: ExpiryTarget) =>
  args.next === "queued"
    ? []
    : [
        outboxPut(ctx, {
          taskId: args.assignment.taskId,
          assignmentId: args.assignment.assignmentId,
          state: args.next,
          reason: args.next === "canceled" ? "canceled" : "worker unreachable",
          source: args.assignment.source,
          now: args.now,
        }),
      ];

const nextExpiryState = (assignment: AssignmentRecord) => {
  const next = stateAfterLeaseExpiry(assignment.state);

  return next === "queued" && assignment.cancelRequested === true
    ? "canceled"
    : next;
};

const resolveExpiryTarget = (item: StoredTableItem) => {
  const assignment = tryReadAssignment(item);
  const next = assignment ? nextExpiryState(assignment) : undefined;

  return assignment && next ? { assignment, next } : undefined;
};

const tryExpireAssignment = async (
  ctx: CoordinatorContext,
  item: StoredTableItem,
  now: string,
): Promise<boolean> => {
  const target = resolveExpiryTarget(item);

  if (!target) {
    return false;
  }

  const { assignment, next } = target;

  try {
    await ctx.client.send(
      new TransactWriteCommand({
        TransactItems: [
          buildExpiryUpdate(ctx, { assignment, next, now }),
          ...buildExpiryOutbox(ctx, { assignment, next, now }),
        ],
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

const countExpiredItem = async (
  ctx: CoordinatorContext,
  args: {
    readonly item: StoredTableItem;
    readonly now: string;
    readonly counts: { expired: number };
  },
): Promise<void> => {
  if (await tryExpireAssignment(ctx, args.item, args.now)) {
    args.counts.expired += 1;
  }
};

export const expireLeases = async (
  ctx: CoordinatorContext,
): Promise<number> => {
  await auditLeaseWrite(ctx, "expireLeases");

  const now = ctx.now().toISOString();

  const items = await queryAll(ctx, {
    IndexName: "gsi1",
    KeyConditionExpression: "gsi1pk = :l AND gsi1sk < :now",
    ExpressionAttributeValues: { ":l": INDEX.leased, ":now": now },
  });

  const counts = { expired: 0 };

  for (const item of items) {
    await countExpiredItem(ctx, { item, now, counts });
  }

  return counts.expired;
};
