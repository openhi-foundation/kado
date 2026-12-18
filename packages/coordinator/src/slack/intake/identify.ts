import type { SlackMessage } from "./normalize";
import type { threadState } from "./thread";
import type { IngressEnvelope } from "../../ingress";
import type { SlackContext } from "./context";
import { ignore } from "./context";
import { member } from "./membership";
import type { SlackThread } from "../replies";
import { withoutKado } from "./text";
import type { SlackPeople } from "../integration";

type Candidate = SlackMessage &
  Awaited<ReturnType<typeof threadState>> & { envelope: IngressEnvelope };

async function served(ctx: SlackContext, { team, event }: Candidate) {
  const workspace = await ctx.coordinator.getSlackWorkspace(team);
  const install = await ctx.installs.get(team);

  if (!workspace || !install) {
    ignore(ctx, "workspace is not served", { team });

    return undefined;
  }

  return event.user === install.botUserId ? undefined : { workspace, install };
}

async function senderOf(ctx: SlackContext, message: Candidate) {
  const service = await served(ctx, message);

  if (!service) {
    return undefined;
  }

  const { workspace, install } = service;
  const { team, event } = message;

  const user = await member(ctx, install.botToken, { id: event.user, team });

  if (!user) {
    return undefined;
  }

  const thread: SlackThread = {
    team,
    channel: event.channel,
    threadTs: event.thread_ts ?? event.ts,
  };

  const text = withoutKado(event.text ?? "", install.botUserId);

  return { workspace, install, user, thread, text };
}

export async function identify(ctx: SlackContext, message: Candidate) {
  const sender = await senderOf(ctx, message);

  if (!sender) {
    return undefined;
  }

  const request = { ...message, ...sender };

  if (!ctx.people) {
    return { ...request, login: undefined };
  }

  return signedIn(ctx, request, ctx.people);
}

type Pending = Candidate & NonNullable<Awaited<ReturnType<typeof senderOf>>>;

export type SlackRequest = NonNullable<Awaited<ReturnType<typeof identify>>>;

// Who they are on GitHub decides what they may direct: hold the request
// until they've signed in once.
async function signedIn(
  ctx: SlackContext,
  request: Pending,
  people: SlackPeople,
) {
  const { team, user, direct, event, text, install } = request;
  const login = await linkedLogin(ctx, user.id, team);

  if (!login) {
    await hold(ctx, request, people);

    return undefined;
  }

  if (
    direct &&
    (await people.onboarding.message(
      team,
      user.id,
      event.channel,
      text,
      login,
      install.botToken,
    ))
  ) {
    return undefined;
  }

  return { ...request, login };
}

async function hold(
  ctx: SlackContext,
  { team, user, envelope, thread, install, event }: Pending,
  people: SlackPeople,
) {
  await ctx.coordinator.holdSlackRequest(user.id, envelope);

  if (await ctx.coordinator.claimEvent("slack-reply", envelope.deliveryId)) {
    await ctx.api.call("chat.postEphemeral", install.botToken, {
      channel: thread.channel,
      user: user.id,
      thread_ts: event.thread_ts,
      text: `Before I can work for you, <${people.onboarding.signInLink(team, user.id)}|sign in to GitHub> so I know who you are. I'll pick this request up as soon as you have.`,
    });
  }
}

/** Reply once per event, however often Slack retries it. */
export async function replyOnce(
  ctx: SlackContext,
  { thread, envelope }: Pick<SlackRequest, "thread" | "envelope">,
  text: string,
) {
  if (await ctx.coordinator.claimEvent("slack-reply", envelope.deliveryId)) {
    await ctx.replies.post(thread, text);
  }
}

async function linkedLogin(ctx: SlackContext, id: string, team: string) {
  const linked = await ctx.coordinator.getSlackUser(id);
  const login = linked?.login;

  // Older sign-ins didn't keep the workspace; mentions need it.
  if (linked && !linked.team) {
    await ctx.coordinator.putSlackUser(id, linked.login, team);
  }

  return login;
}
