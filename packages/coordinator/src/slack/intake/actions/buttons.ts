import type { SlackEventPayload } from "../payload";
import type { SlackContext } from "../context";
import { member } from "../membership";

export function button(
  payload: SlackEventPayload,
  action: NonNullable<SlackEventPayload["actions"]>[number] | undefined,
) {
  if (!action?.value || !payload.user_id || !payload.team_id) {
    return undefined;
  }

  return {
    payload,
    user: payload.user_id,
    team: payload.team_id,
    id: action.value,
    action: action.action_id,
  };
}

export type Button = NonNullable<ReturnType<typeof button>>;

export async function isMember(
  ctx: SlackContext,
  token: string,
  { team, user }: Button,
) {
  return Boolean(
    await member(ctx, token, { id: user, team }).catch(() => undefined),
  );
}

export const section = (text: string) => ({
  type: "section",
  text: { type: "mrkdwn", text },
});

export type Notice = { payload: SlackEventPayload; token: string };

export async function updateNotice(
  ctx: SlackContext,
  { payload, token }: Notice,
  text: string,
) {
  if (!payload.message_ts || !payload.action_channel) {
    return;
  }

  await ctx.api.call("chat.update", token, {
    channel: payload.action_channel,
    ts: payload.message_ts,
    text,
    blocks: JSON.stringify([section(text)]),
  });
}

export async function ephemeral(
  ctx: SlackContext,
  { payload, token }: Notice,
  text: string,
) {
  if (payload.action_channel) {
    await ctx.api.call("chat.postEphemeral", token, {
      channel: payload.action_channel,
      user: payload.user_id,
      text,
    });
  }
}

export async function loginOf(ctx: SlackContext, user: string) {
  return (await ctx.coordinator.getSlackUser(user))?.login;
}
