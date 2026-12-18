import type { SlackContext } from "../context";
import type { SlackUser } from "../membership";
import { displayName } from "../membership";
import type { Where } from "./turn";
import type { SlackRequest } from "../identify";
import { slackImages } from "../../../attachments";
import { conversationImages } from "../../images";

interface Line {
  readonly ts: string;
  readonly text?: string;
  readonly user?: string;
  readonly reply_count?: number;
  readonly bot_profile?: { readonly name?: string };
}

function narrator(ctx: SlackContext, token: string) {
  const names = new Map<string, string>();

  const userName = async (id: string) => {
    if (!names.has(id)) {
      const name = await ctx.api
        .call<{ user: SlackUser }>("users.info", token, { user: id })
        .then(({ user }) => displayName(user))
        .catch(() => "Someone");

      names.set(id, name);
    }

    return names.get(id) ?? "Someone";
  };

  const who = async (m: Line) => {
    if (m.bot_profile?.name) {
      return m.bot_profile.name === "Kado" ? "You (Kado)" : m.bot_profile.name;
    }

    if (!m.user) {
      return "Someone";
    }

    return userName(m.user);
  };

  const say = async (m: Line, prefix = "") => {
    const text = (m.text ?? "").trim();
    const line = `${prefix}${await who(m)}: ${text}`;

    return line.length > 400 ? `${line.slice(0, 400)}…` : line;
  };

  return say;
}

/**
 * The channel's last few messages of the past day before `ts`, oldest
 * first, each with the end of its thread. Unreadable is none.
 */
export async function channelBefore(
  ctx: SlackContext,
  token: string,
  { channel, messageTs: ts }: Where,
): Promise<Array<string>> {
  const say = narrator(ctx, token);

  try {
    const { messages = [] } = await ctx.api.call<{ messages?: Array<Line> }>(
      "conversations.history",
      token,
      {
        channel,
        latest: ts,
        oldest: String(Math.floor(Number(ts)) - 86_400),
        limit: 8,
      },
    );

    const lines: Array<string> = [];

    for (const m of messages.toReversed()) {
      lines.push(...(await withReplies(ctx, m, { token, channel, say })));
    }

    return lines;
  } catch {
    return [];
  }
}

async function withReplies(
  ctx: SlackContext,
  m: Line,
  {
    token,
    channel,
    say,
  }: { token: string; channel: string; say: ReturnType<typeof narrator> },
) {
  const lines = [await say(m)];

  if (!m.reply_count) {
    return lines;
  }

  const { messages: replies = [] } = await ctx.api.call<{
    messages?: Array<Line>;
  }>("conversations.replies", token, { channel, ts: m.ts, limit: 50 });

  for (const reply of replies.slice(1).slice(-4)) {
    lines.push(await say(reply, "  in its thread, "));
  }

  return lines;
}

/**
 * The images a Slack conversation shared: the thread's, or a DM's recent
 * ones, and at least this message's own. Unreadable means just its own.
 */
export async function imagesOf(
  ctx: SlackContext,
  { install: { botToken: token }, event }: SlackRequest,
  { channel, threadTs }: Where,
) {
  const own = slackImages(event.files ?? [], token, "the Slack message");

  try {
    const all = await conversationImages(ctx.api, token, channel, threadTs);

    return all.length ? all : own;
  } catch {
    return own;
  }
}
