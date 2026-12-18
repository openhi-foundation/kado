import type { SlackContext } from "../context";
import type { SlackEventPayload } from "../payload";
import { ALLOW_HELD, DENY_HELD } from "../../../guard/outbound";
import { loginOf, button, isMember, updateNotice, ephemeral } from "./buttons";
import type { Button, Notice } from "./buttons";
import type { HeldDecider, HeldAnswer } from "../../../guard/held";

/** Allow or Deny on a held post or action. Returns whether it was one. */
export async function pressedHeld(
  ctx: SlackContext,
  payload: SlackEventPayload,
): Promise<boolean> {
  const action = payload.actions?.find(
    (a) => a.action_id === ALLOW_HELD || a.action_id === DENY_HELD,
  );

  const press = button(payload, action);

  if (!press) {
    return false;
  }

  if (ctx.held) {
    await decide(ctx, press, ctx.held);
  }

  return true;
}

async function decide(
  ctx: SlackContext,
  press: Button,
  held: NonNullable<SlackContext["held"]>,
) {
  const { team, user, id, action, payload } = press;
  const install = await ctx.installs.get(team);

  if (!install) {
    return;
  }

  const login = await loginOf(ctx, user);
  const member = await isMember(ctx, install.botToken, press);

  const answer = await held.decide(id, action === ALLOW_HELD, {
    team,
    ...(login && { login }),
    ...(!member && { guest: true }),
    ...locationOfPress(payload),
  });

  await report(ctx, { payload, token: install.botToken }, answer);
}

function locationOfPress(payload: SlackEventPayload): Pick<HeldDecider, "at"> {
  if (!payload.action_channel) {
    return {};
  }

  return {
    at: {
      kind: "slack",
      channel: payload.action_channel,
      ...(payload.message_ts && { messageTs: payload.message_ts }),
      ...(payload.action_thread && { threadTs: payload.action_thread }),
    },
  };
}

// A held post that was sent is back in place of its notice; anything
// else, the notice says what came of it.
async function report(ctx: SlackContext, notice: Notice, answer: HeldAnswer) {
  if (!answer.kind) {
    await ephemeral(ctx, notice, answer.text);

    return;
  }

  if (answer.sent && answer.kind === "slack") {
    return;
  }

  await updateNotice(
    ctx,
    notice,
    `${answer.text} _(by <@${notice.payload.user_id}>)_`,
  );
}
