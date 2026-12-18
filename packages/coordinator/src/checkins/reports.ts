import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CheckinReport } from "./changes";
import { key, storedRecord, TABLE_KEYS, TableKey } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { queryAll } from "../substrate/middleware/store";
import { ttlEpoch } from "../substrate/utils/dynamo";

const readCheckinReport = storedRecord(CheckinReport, "check-in report");

export const getCheckinReport = async (
  ctx: CoordinatorContext,
  board: string,
): Promise<CheckinReport | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.checkinReport(board),
      ConsistentRead: true,
    }),
  );

  return Item ? readCheckinReport(Item) : undefined;
};

export const putCheckinReport = async (
  ctx: CoordinatorContext,
  report: CheckinReport,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.checkinReport(report.board),
        type: "checkin_report",
        ...report,
      },
    }),
  );
};

export const putPendingCheckinReport = async (
  ctx: CoordinatorContext,
  assignmentId: string,
  report: CheckinReport,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.checkinPending(assignmentId, report.board),
        type: "checkin_pending",
        ...report,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
      },
    }),
  );
};

export const commitCheckinReports = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<void> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: {
      ":pk": key.checkinPending(assignmentId, "x").pk,
    },
    ConsistentRead: true,
  });

  await Promise.all(
    items.map(async (item) => {
      await putCheckinReport(ctx, readCheckinReport(item));
      await ctx.client.send(
        new DeleteCommand({
          TableName: ctx.tableName,
          Key: TableKey.parse(item),
        }),
      );
    }),
  );
};

export const putCheckinThread = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly channel: string;
    readonly threadTs: string;
  },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.checkinThread(input.team, input.channel, input.threadTs),
        type: "checkin_thread",
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
      },
    }),
  );
};

export const putUrgentDm = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly user: string;
    readonly dm: { channel: string; taskId?: string };
  },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.checkinUrgentDm(input.team, input.user),
        type: "checkin_urgent_dm",
        ...input.dm,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
      },
    }),
  );
};

export const getUrgentDm = async (
  ctx: CoordinatorContext,
  team: string,
  user: string,
): Promise<Parameters<typeof putUrgentDm>[1]["dm"] | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.checkinUrgentDm(team, user),
      ConsistentRead: true,
    }),
  );

  if (!Item) {
    return undefined;
  }

  const base = { channel: String(Item.channel) };

  return Item.taskId ? { ...base, taskId: String(Item.taskId) } : base;
};
