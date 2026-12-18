import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key, TABLE_KEYS } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { ttlEpoch } from "../../../substrate/utils/dynamo";

export const putSlackAdmin = async (
  ctx: CoordinatorContext,
  team: string,
  channel: string,
) => {
  const record = { team, channel, updatedAt: ctx.now().toISOString() };

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...key.slackAdmin(), type: "slack_admin", ...record },
    }),
  );

  return record;
};

export const getSlackAdmin = async (
  ctx: CoordinatorContext,
): Promise<{ team: string; channel: string } | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.slackAdmin() }),
  );

  return Item
    ? { team: String(Item.team), channel: String(Item.channel) }
    : undefined;
};

export const putHandoff = async (
  ctx: CoordinatorContext,
  conversation: string,
  admin: { team: string; channel: string; ts: string },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.handoff(conversation),
        type: "handoff",
        ...admin,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 30),
      },
    }),
  );
};

export const getHandoff = async (
  ctx: CoordinatorContext,
  conversation: string,
): Promise<{ team: string; channel: string; ts: string } | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.handoff(conversation),
    }),
  );

  return Item
    ? {
        team: String(Item.team),
        channel: String(Item.channel),
        ts: String(Item.ts),
      }
    : undefined;
};

export const putRelay = async (
  ctx: CoordinatorContext,
  adminTs: string,
  thread: { team: string; channel: string; threadTs: string },
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.relay(adminTs),
        type: "relay",
        ...thread,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 30),
      },
    }),
  );
};

export const getRelay = async (
  ctx: CoordinatorContext,
  adminTs: string,
): Promise<{ team: string; channel: string; threadTs: string } | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.relay(adminTs) }),
  );

  return Item
    ? {
        team: String(Item.team),
        channel: String(Item.channel),
        threadTs: String(Item.threadTs),
      }
    : undefined;
};
