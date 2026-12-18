import type { GuardDenial } from "@kado/protocol";
import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { isConditionalFailure } from "../errors";
import { newId } from "../ids";
import { EVENT_RETENTION_DAYS, key, TABLE_KEYS } from "../table";
import { auditTaskWrite } from "../substrate/middleware/audit";
import type {
  CoordinatorContext,
  WiredCoordinatorContext,
} from "../substrate/middleware/context";
import type { StoredTableItem } from "../substrate/middleware/store";
import type { OutboxRecord } from "../substrate/types/task";
import { ttlEpoch } from "../substrate/utils/dynamo";
import { commitAllowOutbound } from "./outbound-store";

export const countGuarded = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  counts: Record<string, number>,
): Promise<Record<string, number>> => {
  const names = Object.keys(counts);

  if (!names.length) {
    return {};
  }

  const { Attributes } = await ctx.client.send(
    new UpdateCommand({
      TableName: ctx.tableName,
      Key: key.guardCounts(assignmentId),
      UpdateExpression: `ADD ${names.map((_, i) => `#c${i} :v${i}`).join(", ")} SET #type = :type, #ttl = :ttl`,
      ExpressionAttributeNames: {
        ...Object.fromEntries(names.map((n, i) => [`#c${i}`, n])),
        "#type": "type",
        "#ttl": TABLE_KEYS.ttl,
      },
      ExpressionAttributeValues: {
        ...Object.fromEntries(names.map((n, i) => [`:v${i}`, counts[n]])),
        ":type": "guard_counts",
        ":ttl": ttlEpoch(ctx.now(), EVENT_RETENTION_DAYS),
      },
      ReturnValues: "ALL_NEW",
    }),
  );

  return Object.fromEntries(
    names.map((n) => [n, Number(Attributes?.[n] ?? 0)]),
  );
};

export const recordGuardEvent = async (
  ctx: WiredCoordinatorContext,
  assignmentId: string,
  data: StoredTableItem,
): Promise<void> => {
  const assignment = await ctx.readAssignment(assignmentId);
  const eventId = newId("evt");

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.event(assignmentId, eventId),
        type: "event",
        attemptId: assignment?.currentAttemptId ?? "coordinator",
        generation: assignment?.generation ?? 0,
        eventId,
        eventType: "guard.decision",
        at: ctx.now().toISOString(),
        data: { by: "coordinator", ...data },
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), EVENT_RETENTION_DAYS),
      },
    }),
  );
};

export const denyRun = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  denial: GuardDenial,
): Promise<void> => {
  await auditTaskWrite(ctx, "denyRun", assignmentId);

  try {
    await ctx.client.send(
      new UpdateCommand({
        TableName: ctx.tableName,
        Key: key.assignment(assignmentId),
        UpdateExpression: "SET guardDenied = :d",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(guardDenied)",
        ExpressionAttributeValues: { ":d": denial },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) {
      throw error;
    }
  }
};

export const allowOutbound = async (
  ctx: CoordinatorContext,
  record: OutboxRecord,
  fingerprint: string,
): Promise<void> => {
  await auditTaskWrite(ctx, "allowOutbound", record.assignmentId);
  await commitAllowOutbound(ctx, record, fingerprint);
};
