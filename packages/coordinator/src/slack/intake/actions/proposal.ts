import type { SlackContext } from "../context";
import type { SlackEventPayload } from "../payload";
import { DO_IT, DISCARD } from "../../../assistant/proposals";
import { loginOf, button, isMember, updateNotice, ephemeral } from "./buttons";
import type { Button, Notice } from "./buttons";
import type { SlackAssistant } from "../../integration";
import type { SlackWorkspaceRecord } from "../../../coordinator";
import { handleTurn } from "../../../conversation/core";

/** Do it or Discard on a proposal. Returns whether it was one. */
export async function pressedProposal(
  ctx: SlackContext,
  payload: SlackEventPayload,
): Promise<boolean> {
  const action = payload.actions?.find(
    (a) => a.action_id === DO_IT || a.action_id === DISCARD,
  );

  const press = button(payload, action);

  if (!press || !ctx.helper) {
    return false;
  }

  await processProposal(ctx, press, ctx.helper);

  return true;
}

async function processProposal(
  ctx: SlackContext,
  press: Button,
  helper: SlackAssistant,
) {
  const { team, user, payload } = press;
  const install = await ctx.installs.get(team);
  const workspace = await ctx.coordinator.getSlackWorkspace(team);

  if (!install || !workspace) {
    return;
  }

  const login = await loginOf(ctx, user);
  const member = await isMember(ctx, install.botToken, press);

  const result = await proposalResult(helper, press, {
    member,
    login,
    workspace,
  });

  await reportProposal(ctx, { payload, token: install.botToken }, result);
}

async function proposalResult(
  helper: SlackAssistant,
  press: Button,
  {
    member,
    login,
    workspace,
  }: { member: boolean; login?: string; workspace: SlackWorkspaceRecord },
) {
  let gone: Awaited<ReturnType<typeof helper.proposals.discard>>;
  let done: Awaited<ReturnType<typeof helper.proposals.apply>>;

  const { team } = press;

  const turned = await handleTurn(proposalTurn(press, member, login), {
    proposals: {
      apply: async (id) => {
        done = await helper.proposals.apply(id, {
          team,
          login,
          owners: workspace.owners,
        });

        return done;
      },
      discard: async (id) => {
        gone = await helper.proposals.discard(id, team);

        return Boolean(gone);
      },
    },
  });

  return { gone, done, turned };
}

async function reportProposal(
  ctx: SlackContext,
  notice: Notice,
  { gone, done, turned }: Awaited<ReturnType<typeof proposalResult>>,
) {
  const { payload } = notice;

  if (gone) {
    await updateNotice(
      ctx,
      notice,
      `${gone.summary}\n\n_Discarded by <@${payload.user_id}>._`,
    );

    return;
  }

  if (!done) {
    if (turned.kind === "refused") {
      await ephemeral(ctx, notice, turned.text);
    }

    return;
  }

  await showResult(ctx, notice, done);
}

async function showResult(
  ctx: SlackContext,
  notice: Notice,
  done: NonNullable<Awaited<ReturnType<typeof proposalResult>>["done"]>,
) {
  const { payload, token } = notice;

  if (done.result.startsWith("Not done:")) {
    await ctx.api.call("chat.postEphemeral", token, {
      channel: done.proposal.channel,
      user: payload.user_id,
      ...(done.proposal.threadTs !== "dm" && {
        thread_ts: done.proposal.threadTs,
      }),
      text: done.result,
    });

    return;
  }

  await updateNotice(
    ctx,
    notice,
    `${done.proposal.summary}\n\n${done.result} _(by <@${payload.user_id}>)_`,
  );
}

function proposalTurn(
  { team, payload, action, id }: Button,
  member: boolean,
  login?: string,
): Parameters<typeof handleTurn>[0] {
  return {
    surface: "slack",
    conversation: `slack:${team}:${payload.action_channel ?? ""}`,
    sender: { ...(login && { login }), member },
    text: "",
    mentionsKado: true,
    direct: true,
    followed: true,
    action:
      action === DISCARD ? { kind: "reject", id } : { kind: "approve", id },
  };
}
