import type { EventsRequest, EventsResponse } from "@kado/protocol";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { cancelledIndexes } from "../../../errors";
import { EVENT_RETENTION_DAYS, key, TABLE_KEYS } from "../../../table";
import { auditStore } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { WorkerRecord } from "../../../substrate/types/org";
import { ttlEpoch } from "../../../substrate/utils/dynamo";
import { fence, staleOwner } from "./fencing";

const buildEventPutItem = (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly request: EventsRequest;
    readonly event: EventsRequest["events"][number];
  },
) => ({
  ...key.event(args.assignmentId, args.event.eventId),
  type: "event",
  attemptId: args.request.attemptId,
  generation: args.request.generation,
  eventId: args.event.eventId,
  eventType: args.event.type,
  at: args.event.at,
  data: args.event.data,
  [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), EVENT_RETENTION_DAYS),
});

const sendEventTx = (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly request: EventsRequest;
    readonly event: EventsRequest["events"][number];
    readonly f: ReturnType<typeof fence>;
  },
) =>
  ctx.client.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: ctx.tableName,
            Key: key.assignment(args.assignmentId),
            ConditionExpression: args.f.condition,
            ExpressionAttributeNames: args.f.names,
            ExpressionAttributeValues: args.f.values,
          },
        },
        {
          Put: {
            TableName: ctx.tableName,
            Item: buildEventPutItem(ctx, args),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
      ],
    }),
  );

const appendSingleEvent = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly request: EventsRequest;
    readonly event: EventsRequest["events"][number];
    readonly f: ReturnType<typeof fence>;
  },
): Promise<"accepted" | "duplicate"> => {
  try {
    await sendEventTx(ctx, args);

    return "accepted";
  } catch (error) {
    const failed = cancelledIndexes(error);

    if (failed.includes(0)) {
      throw await staleOwner(ctx, args.assignmentId);
    }

    if (failed.includes(1)) {
      return "duplicate";
    }

    throw error;
  }
};

interface MutableEventCounts {
  accepted: number;
  duplicates: number;
}

const recordSingleEvent = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly request: EventsRequest;
    readonly event: EventsRequest["events"][number];
    readonly f: ReturnType<typeof fence>;
  },
  counts: MutableEventCounts,
): Promise<void> => {
  const outcome = await appendSingleEvent(ctx, args);

  if (outcome === "accepted") {
    counts.accepted += 1;

    return;
  }

  counts.duplicates += 1;
};

const appendEventsSeq = async (
  ctx: CoordinatorContext,
  args: {
    readonly assignmentId: string;
    readonly request: EventsRequest;
    readonly f: ReturnType<typeof fence>;
  },
): Promise<EventsResponse> => {
  const counts: MutableEventCounts = { accepted: 0, duplicates: 0 };

  for (const event of args.request.events) {
    await recordSingleEvent(ctx, { ...args, event }, counts);
  }

  return counts;
};

export const appendEvents = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly request: EventsRequest;
  },
): Promise<EventsResponse> => {
  await auditStore(ctx, {
    store: "tasks",
    action: "write",
    operation: "appendEvents",
    owner: "*",
    subject: args.assignmentId,
  });

  return appendEventsSeq(ctx, {
    assignmentId: args.assignmentId,
    request: args.request,
    f: fence(args.worker, args.request),
  });
};
