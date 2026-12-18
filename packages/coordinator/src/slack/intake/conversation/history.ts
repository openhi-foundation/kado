import type { SlackContext } from "../context";
import type { SlackThread } from "../../replies";
import { conversationOf, trim } from "../../../assistant/assistant";
import type { SlackRequest } from "../identify";
import { displayName } from "../membership";
import type { Where } from "./turn";
import { channelBefore } from "./channel";
import type { ChatMessage } from "../../../assistant/model";

/** A thread's last few lines, oldest first, for the router. */
export async function recentLines(
  ctx: SlackContext,
  thread: SlackThread,
): Promise<Array<string>> {
  const chat = await ctx.coordinator.getChat(conversationOf(thread));

  return (chat?.messages ?? [])
    .flatMap((m) =>
      m.content.flatMap((b) =>
        "text" in b ? [m.role === "user" ? b.text : `Kado: ${b.text}`] : [],
      ),
    )
    .slice(-6)
    .map((line) => (line.length > 500 ? `${line.slice(0, 500)}…` : line));
}

/** Add what someone said to a conversation without answering it. */
export async function keepLine(
  ctx: SlackContext,
  { thread, user, text }: SlackRequest,
) {
  const name = displayName(user);
  const conversation = conversationOf(thread);
  await ctx.coordinator.updateChat(
    conversation,
    (chat) =>
      chat
        ? trim([
            ...chat.messages,
            { role: "user", content: [{ text: `${name}: ${text}` }] },
          ])
        : undefined,
    user.id,
  );
}

async function historyFor(ctx: SlackContext, where: Where, token: string) {
  const conversation = conversationOf(where);

  const history = (await ctx.coordinator.getChat(conversation))?.messages ?? [];

  if (history.length || !token) {
    return history;
  }

  return earlierLines(ctx, where, token);
}

async function earlierLines(
  ctx: SlackContext,
  where: Where,
  token: string,
): Promise<Array<ChatMessage>> {
  // A new thread starts from what the channel just said, so "try again"
  // or "can you do that on #21" means what it means to the people there.
  if (where.threadTs !== "dm" && where.threadTs === where.messageTs) {
    const earlier = await channelBefore(ctx, token, where);

    if (earlier.length) {
      return [
        {
          role: "user",
          content: [
            {
              text: [
                "Earlier in the channel, before this thread (context, not requests):",
                ...earlier,
              ].join("\n"),
            },
          ],
        },
      ];
    }
  }

  return [];
}

export async function recordMessage(
  ctx: SlackContext,
  where: Where,
  { text, install }: SlackRequest,
) {
  const conversation = conversationOf(where);
  const history = await historyFor(ctx, where, install.botToken);

  const said: ChatMessage = {
    role: "user",
    content: [{ text: `${where.userName}: ${text}` }],
  };

  await ctx.coordinator.updateChat(
    conversation,
    (chat) => trim([...(chat?.messages ?? history), said]),
    where.user,
  );

  return { history, said };
}
