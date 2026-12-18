import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { ChatMessage } from "../../../assistant/model";
import type { IngressEnvelope } from "../../../ingress";
import { key, TABLE_KEYS, TableKey } from "../../../table";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { queryAll } from "../../../substrate/middleware/store";
import { jsonStringOf } from "../../../substrate/types/common";
import { StoredChatMessage } from "../../../substrate/types/slack";
import { ttlEpoch } from "../../../substrate/utils/dynamo";
import type { OccVersionRef } from "../../../substrate/utils/occ";
import { occCondition, occRefOf, retryOcc } from "../../../substrate/utils/occ";
import { claimHeldRequest } from "./chat-requests";

export const holdSlackRequest = async (
  ctx: CoordinatorContext,
  user: string,
  envelope: IngressEnvelope,
): Promise<void> => {
  await ctx.client.send(
    new PutCommand({
      TableName: ctx.tableName,
      Item: {
        ...key.slackUserHold(user, envelope.deliveryId),
        type: "slack_user_hold",
        envelope,
        [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 1),
      },
    }),
  );
};

export const takeSlackRequests = async (
  ctx: CoordinatorContext,
  user: string,
): Promise<Array<IngressEnvelope>> => {
  const items = await queryAll(ctx, {
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :hold)",
    ExpressionAttributeValues: {
      ":pk": key.slackUser(user).pk,
      ":hold": "HOLD#",
    },
    ConsistentRead: true,
  });

  const claimed = await Promise.all(
    items.map((item) => claimHeldRequest(ctx, TableKey.parse(item))),
  );

  return claimed
    .flatMap((envelope) => (envelope ? [envelope] : []))
    .toSorted((a, b) => a.receivedAt.localeCompare(b.receivedAt));
};

export interface ChatRecord {
  readonly messages: Array<ChatMessage>;
  readonly startedBy: string;
  readonly org?: string;
}

interface ChatWriteMeta {
  readonly conversation: string;
  readonly user: string;
  readonly org?: string;
}

interface UpdateChatInput extends ChatWriteMeta {
  readonly build: (
    chat: ChatRecord | undefined,
  ) => ReadonlyArray<ChatMessage> | undefined;
}

interface PutChatInput extends ChatWriteMeta {
  readonly messages: ReadonlyArray<ChatMessage>;
}

const storedMessages = jsonStringOf(z.array(StoredChatMessage));

const readChatState = async (
  ctx: CoordinatorContext,
  conversation: string,
): Promise<{ chat?: ChatRecord; existing?: OccVersionRef }> => {
  const { Item } = await ctx.client.send(
    new GetCommand({
      TableName: ctx.tableName,
      Key: key.chat(conversation),
      ConsistentRead: true,
    }),
  );

  if (!Item) {
    return {};
  }

  const base = {
    messages: storedMessages.decode(String(Item.messages)),
    startedBy: String(Item.startedBy),
  };

  return {
    chat: Item.org ? { ...base, org: String(Item.org) } : base,
    existing: occRefOf(Item),
  };
};

export const getChat = async (
  ctx: CoordinatorContext,
  conversation: string,
): Promise<ChatRecord | undefined> =>
  (await readChatState(ctx, conversation)).chat;

const resolveChatMeta = (input: ChatWriteMeta, chat: ChatRecord | undefined) =>
  chat
    ? { org: chat.org ?? input.org, startedBy: chat.startedBy }
    : { org: input.org, startedBy: input.user };

const buildChatItem = (
  ctx: CoordinatorContext,
  input: PutChatInput,
  current: { chat?: ChatRecord; existing?: OccVersionRef },
) => {
  const { org, startedBy } = resolveChatMeta(input, current.chat);

  const base = {
    ...key.chat(input.conversation),
    type: "chat",
    messages: JSON.stringify(input.messages),
    startedBy,
    version: (current.existing?.version ?? 0) + 1,
    updatedAt: ctx.now().toISOString(),
    [TABLE_KEYS.ttl]: ttlEpoch(ctx.now(), 7),
  };

  return org ? { ...base, org } : base;
};

export const updateChat = async (
  ctx: CoordinatorContext,
  input: UpdateChatInput,
): Promise<void> => {
  await retryOcc(`chat ${input.conversation}`, async () => {
    const current = await readChatState(ctx, input.conversation);
    const messages = input.build(current.chat);

    if (!messages) {
      return true;
    }

    await ctx.client.send(
      new PutCommand({
        TableName: ctx.tableName,
        Item: buildChatItem(ctx, { ...input, messages }, current),
        ...occCondition(current.existing, true),
      }),
    );

    return true;
  });
};

export const putChat = async (
  ctx: CoordinatorContext,
  input: PutChatInput,
): Promise<void> =>
  updateChat(ctx, {
    conversation: input.conversation,
    user: input.user,
    org: input.org,
    build: () => input.messages,
  });
