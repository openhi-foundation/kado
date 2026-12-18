import type { SlackContext } from "./context";
import type { IngressEnvelope } from "../../ingress";
import type { CreateTaskInput } from "../../coordinator";
import { SlackEventPayload } from "./payload";
import { pressed } from "./actions/pressed";
import { threadState } from "./thread";
import { identify } from "./identify";
import { commanded } from "./commands";
import { dispatch } from "./dispatch";
import { homeTeam } from "./workspace";
import { home } from "./actions/home";
import { withoutMentions } from "./text";
import { nameOf } from "./membership";

export async function normalize(
  ctx: SlackContext,
  envelope: IngressEnvelope,
): Promise<CreateTaskInput | undefined> {
  const payload = SlackEventPayload.parse(envelope.payload);

  if (payload.type === "block_actions") {
    await pressed(ctx, payload);

    return undefined;
  }

  const message = await messageFrom(ctx, payload);

  if (!message || (await relayed(ctx, message))) {
    return undefined;
  }

  return receive(ctx, message, envelope);
}

async function receive(
  ctx: SlackContext,
  message: SlackMessage,
  envelope: IngressEnvelope,
) {
  const thread = await threadState(ctx, message);

  if (!addressed(message, thread.followed)) {
    return undefined;
  }

  const { team, event } = message;

  // A mention in a followed thread arrives twice, as a message and as an
  // app_mention, each its own event: answer the message once.
  if (
    !(await ctx.coordinator.claimMessage(
      `${team}:${event.channel}:${event.ts}`,
      envelope.deliveryId,
    ))
  ) {
    return undefined;
  }

  const request = await identify(ctx, { ...message, ...thread, envelope });

  if (!request || (await commanded(ctx, request))) {
    return undefined;
  }

  return dispatch(ctx, request);
}

async function messageFrom(ctx: SlackContext, payload: SlackEventPayload) {
  const event = payload.event;
  const team = await homeTeam(ctx, payload);

  if (!event || !team) {
    return undefined;
  }

  if (event.type === "app_home_opened" && event.user) {
    await openTab(ctx, team, event);

    return undefined;
  }

  return humanMessage(team, event);
}

function humanMessage(
  team: string,
  event: NonNullable<SlackEventPayload["event"]>,
) {
  const { user, channel, ts } = event;

  if (!user || !channel || !ts || event.bot_id) {
    return undefined;
  }

  const direct = directMessage(event);

  return { team, direct, event: { ...event, user, channel, ts } };
}

export type SlackMessage = NonNullable<ReturnType<typeof humanMessage>>;

async function relayed(
  ctx: SlackContext,
  { team, event, direct }: SlackMessage,
) {
  // An answer to a check-in's ask, in its thread or in Kado's DM, is a reply.
  await ctx.coordinator.checkins
    .noteReply(team, event.user, {
      channel: event.channel,
      threadTs: event.thread_ts,
      direct,
    })
    .catch(() => undefined);

  // The Kado team answering in the admin channel: pass it on.
  if (!event.thread_ts || !ctx.admin) {
    return false;
  }

  const text = withoutMentions(event.text ?? "");

  if (await ctx.admin.relay(team, event.channel, event.thread_ts, text)) {
    return true;
  }

  // A thread handed to the Kado team belongs to them: what's said there
  // goes to their thread, and Kado doesn't answer.
  return ctx.admin.forward(
    { team, channel: event.channel, threadTs: event.thread_ts },
    () => nameOf(ctx, team, event.user),
    text,
  );
}

/** Thread replies that still count as someone talking. */
const REPLY_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

function addressed({ event, direct }: SlackMessage, followed: boolean) {
  if (event.type === "app_mention" || direct) {
    return true;
  }

  return followed && isReply(event);
}

function isReply(event: SlackMessage["event"]) {
  return (
    event.type === "message" &&
    (!event.subtype || REPLY_SUBTYPES.has(event.subtype)) &&
    Boolean(event.thread_ts)
  );
}

function directMessage(event: NonNullable<SlackEventPayload["event"]>) {
  return (
    event.type === "message" && event.channel_type === "im" && !event.subtype
  );
}

async function openTab(
  ctx: SlackContext,
  team: string,
  event: NonNullable<SlackEventPayload["event"]>,
) {
  if (event.tab === "home" && event.user) {
    await home(ctx, team, event.user);
  }
}
