import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { key } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { readSlackUser } from "../../../substrate/types/readers";
import type { SlackUserRecord } from "../../../substrate/types/slack";

export const putSlackUser = async (
  ctx: CoordinatorContext,
  input: {
    readonly user: string;
    readonly login: string;
    readonly team?: string;
  },
): Promise<SlackUserRecord> => {
  const base: SlackUserRecord = {
    user: input.user,
    login: input.login,
    linkedAt: ctx.now().toISOString(),
  };

  const record = input.team ? { ...base, team: input.team } : base;

  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: { ...key.slackUser(input.user), type: "slack_user", ...record },
    }),
  );

  return record;
};

export const getSlackUser = async (
  ctx: CoordinatorContext,
  user: string,
): Promise<SlackUserRecord | undefined> => {
  const { Item } = await ctx.client.send(
    new GetCommand({ TableName: ctx.tableName, Key: key.slackUser(user) }),
  );

  return Item ? readSlackUser(Item) : undefined;
};
