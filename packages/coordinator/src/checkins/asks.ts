import { DeleteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { isConditionalFailure } from "../errors";
import { key } from "../table";
import type { CoordinatorContext } from "../substrate/middleware/context";
import { occCondition, occVersionOf, retryOcc } from "../substrate/utils/occ";
import { noteCheckinAction } from "./nudges";
import { getUrgentDm } from "./reports";

const StringList = z.array(z.string()).catch([]);

export const addCheckinAsks = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly user: string;
    readonly items: ReadonlyArray<string>;
  },
): Promise<void> => {
  await retryOcc(`check-in asks for ${input.team}/${input.user}`, async () => {
    const { Item } = await ctx.client.send(
      new GetCommand({
        TableName: ctx.tableName,
        Key: key.checkinAsks(input.team, input.user),
        ConsistentRead: true,
      }),
    );

    const known = StringList.parse(Item?.items);
    const version = occVersionOf(Item);

    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: {
          ...key.checkinAsks(input.team, input.user),
          type: "checkin_asks",
          items: [...new Set([...known, ...input.items])].slice(-50),
          version: (version ?? 0) + 1,
        },
        ...occCondition(Item ? { version } : undefined, true),
      }),
    );

    return true;
  });
};

const isCheckinReplyLocation = async (
  ctx: CoordinatorContext,
  input: {
    readonly team: string;
    readonly user: string;
    readonly where: { channel: string; threadTs?: string; direct: boolean };
  },
): Promise<boolean> => {
  if (input.where.direct) {
    const dm = await getUrgentDm(ctx, input.team, input.user);

    return dm?.channel === input.where.channel;
  }

  if (!input.where.threadTs) {
    return false;
  }

  const { Item: thread } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.checkinThread(
        input.team,
        input.where.channel,
        input.where.threadTs,
      ),
      ConsistentRead: true,
    }),
  );

  return Boolean(thread);
};

const takeCheckinAsks = async (
  ctx: CoordinatorContext,
  team: string,
  user: string,
): Promise<Array<string>> => {
  try {
    const { Attributes } = await ctx.client.send(
      new DeleteCommand({
        TableName: ctx.tableName,
        Key: key.checkinAsks(team, user),
        ConditionExpression: "attribute_exists(pk)",
        ReturnValues: "ALL_OLD",
      }),
    );

    return StringList.parse(Attributes?.items);
  } catch (error) {
    if (isConditionalFailure(error)) {
      return [];
    }

    throw error;
  }
};

export const noteCheckinReply = async (
  ctx: CoordinatorContext,
  input: Parameters<typeof isCheckinReplyLocation>[1],
): Promise<void> => {
  if (!(await isCheckinReplyLocation(ctx, input))) {
    return;
  }

  const items = await takeCheckinAsks(ctx, input.team, input.user);

  await Promise.all(
    items.map((item) => noteCheckinAction(ctx, { item, action: "reply" })),
  );
};
