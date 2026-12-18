import type { SlackContext } from "../context";
import type { SlackEventPayload } from "../payload";
import { pressedHeld } from "./held";
import { pressedProposal } from "./proposal";
import { ASK_KADO, askFromHome } from "./home";
import { CANCEL_ACTION } from "../../api";
import { loginOf, button, isMember } from "./buttons";
import type { Button } from "./buttons";
import { runControl } from "../control";

/** The status message's Cancel button, and the assistant's buttons. */
export async function pressed(ctx: SlackContext, payload: SlackEventPayload) {
  if (await pressedHeld(ctx, payload)) {
    return;
  }

  if (await pressedProposal(ctx, payload)) {
    return;
  }

  if (payload.actions?.some((a) => a.action_id === ASK_KADO)) {
    await askFromHome(ctx, payload);

    return;
  }

  await cancelPressed(ctx, payload);
}

async function cancelPressed(ctx: SlackContext, payload: SlackEventPayload) {
  const action = payload.actions?.find((a) => a.action_id === CANCEL_ACTION);
  const press = button(payload, action);

  if (press) {
    await cancel(ctx, press);
  }
}

async function cancel(ctx: SlackContext, press: Button) {
  const { team, user } = press;
  const c = await cancelTarget(ctx, press);

  if (!c) {
    return;
  }

  const login = await loginOf(ctx, user);
  const install = await ctx.installs.get(team);

  if (!install) {
    return;
  }

  const member = await isMember(ctx, install.botToken, press);

  const said = await runControl(ctx, {
    action: true,
    conversation: String(c.conversation),
    user,
    login,
    member,
  });

  if (said.kind !== "canceled" && "text" in said) {
    await ctx.api.call("chat.postEphemeral", install.botToken, {
      channel: String(c.channel),
      user,
      thread_ts: String(c.threadTs),
      text: said.text,
    });
  }
}

async function cancelTarget(ctx: SlackContext, { id, team }: Button) {
  const task = await ctx.coordinator.getTask(id);
  const c = task?.source.context;

  if (!c?.conversation || c.team !== team) {
    return undefined;
  }

  return c;
}
