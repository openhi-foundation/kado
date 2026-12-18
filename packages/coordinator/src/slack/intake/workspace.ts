import type { SlackContext } from "./context";
import type { SlackEventPayload } from "./payload";
import type { SlackThread } from "../replies";

/**
 * The workspace whose organizations a message is about. In a channel
 * shared between two workspaces Kado serves (Slack Connect), Slack may
 * deliver the message through either install, so the channel decides,
 * not the sender: a channel default set in a served workspace, else the
 * workspace hosting the channel, else the one Slack says the event
 * happened in. Kado's bot from that workspace must be in the channel to
 * answer there. Direct messages and unshared channels keep their team.
 */
export async function homeTeam(
  ctx: SlackContext,
  payload: SlackEventPayload,
): Promise<string | undefined> {
  const received = payload.team_id;
  const { channel, channel_type } = payload.event ?? {};

  if (!received || !channel || channel_type === "im") {
    return received;
  }

  return cachedHome(ctx, received, {
    channel,
    context: payload.context_team_id,
  });
}

function cachedHome(
  ctx: SlackContext,
  received: string,
  { channel, context }: { channel: string; context?: string },
) {
  const cacheKey = `${received}:${channel}`;
  const cached = ctx.channelHomes.get(cacheKey);

  if (cached) {
    return cached;
  }

  return resolveHome(ctx, {
    received,
    channel,
    cacheKey,
    context,
  });
}

async function resolveHome(
  ctx: SlackContext,
  {
    received,
    channel,
    cacheKey,
    context,
  }: { received: string; channel: string; cacheKey: string; context?: string },
) {
  const others = (await servedWorkspaces(ctx)).filter(
    (w) => w.team !== received,
  );

  let home = received;

  if (
    others.length > 0 &&
    !(await ctx.coordinator.getSlackChannel(received, channel))
  ) {
    home = await sharedHome(ctx, others, { channel, received, context });
  }

  if (home !== received) {
    ctx.log({ msg: "kado.slack_shared_channel", received, home, channel });
  }

  ctx.channelHomes.set(cacheKey, home);

  return home;
}

async function sharedHome(
  ctx: SlackContext,
  others: Awaited<ReturnType<typeof servedWorkspaces>>,
  {
    channel,
    received,
    context,
  }: { channel: string; received: string; context?: string },
) {
  const withDefault = others.find((w) =>
    w.channels.some((c) => c.channel === channel),
  )?.team;

  const seen = await channelSeenBy(ctx, received, channel);

  const candidates = [withDefault, seen?.host, context].filter(
    (t): t is string =>
      Boolean(t) && t !== received && others.some((w) => w.team === t),
  );

  let home = received;

  const choose = async (team: string) => {
    if (
      home === received &&
      (await canReadChannel(ctx, { team, channel }, withDefault))
    ) {
      home = team;
    }
  };

  for (const team of candidates) {
    await choose(team);
  }

  return home;
}

async function canReadChannel(
  ctx: SlackContext,
  { team, channel }: Pick<SlackThread, "team" | "channel">,
  withDefault?: string,
) {
  const there = await channelSeenBy(ctx, team, channel);

  // Without the read scopes Kado can't check membership; only an
  // operator's channel default is trusted then.
  return there ? there.member : team === withDefault;
}

/** Served workspaces with their channel defaults, read at most every five minutes. */
async function servedWorkspaces(ctx: SlackContext) {
  const now = ctx.now().getTime();

  if (!ctx.workspaceList || ctx.workspaceList.at < now - 5 * 60_000) {
    ctx.workspaceList = {
      at: now,
      list: await ctx.coordinator.listSlackWorkspaces(),
    };
  }

  return ctx.workspaceList.list;
}

/**
 * A channel as one workspace's Kado bot sees it: whether the bot is in
 * it, and which workspace hosts it when it's shared. Undefined when that
 * install can't read channels (installed before channels:read).
 */
async function channelSeenBy(
  ctx: SlackContext,
  team: string,
  channel: string,
): Promise<{ member: boolean; host?: string } | undefined> {
  const install = await ctx.installs.get(team);

  if (!install) {
    return undefined;
  }

  try {
    const { channel: info } = await ctx.api.call<{
      channel?: {
        is_member?: boolean;
        is_ext_shared?: boolean;
        conversation_host_id?: string;
      };
    }>("conversations.info", install.botToken, { channel });

    if (!info) {
      return undefined;
    }

    const host = info.is_ext_shared ? info.conversation_host_id : undefined;

    return { member: Boolean(info.is_member), host };
  } catch {
    return undefined;
  }
}
