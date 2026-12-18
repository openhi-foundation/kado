import type { SlackContext } from "../context";
import type { SlackEventPayload } from "../payload";
import type { SlackWorkspaceRecord } from "../../../coordinator";
import { section, loginOf } from "./buttons";
import { workList } from "../work-list";

/** The App Home button that starts a conversation in a DM. */
export const ASK_KADO = "kado_home_ask";

/** App Home's Ask Kado: start a conversation in a DM. */
export async function askFromHome(
  ctx: SlackContext,
  payload: SlackEventPayload,
) {
  if (!payload.user_id || !payload.team_id) {
    return;
  }

  const install = await ctx.installs.get(payload.team_id);

  if (!install) {
    return;
  }

  const { channel } = await ctx.api.call<{ channel: { id: string } }>(
    "conversations.open",
    install.botToken,
    { users: payload.user_id },
  );

  await ctx.api.call("chat.postMessage", install.botToken, {
    channel: channel.id,
    text: "What can I help with? I can set up boards and repositories, open issues that follow your board's rules, find issues, tidy up the board, and roll sprints over.",
  });
}

/**
 * Kado's App Home for one person: the work list they'd get by asking,
 * or a sign-in link until they've linked GitHub.
 */
export async function home(ctx: SlackContext, team: string, userId: string) {
  const install = await ctx.installs.get(team);
  const workspace = await ctx.coordinator.getSlackWorkspace(team);

  if (!install || !workspace) {
    return;
  }

  const login = ctx.people ? await loginOf(ctx, userId) : undefined;

  const blocks = await homeBlocks(ctx, workspace, { team, userId, login });
  await ctx.api.call("views.publish", install.botToken, {
    user_id: userId,
    view: JSON.stringify({ type: "home", blocks }),
  });
}

async function homeBlocks(
  ctx: SlackContext,
  workspace: SlackWorkspaceRecord,
  { team, userId, login }: { team: string; userId: string; login?: string },
) {
  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: "What I'm working on" },
    },
  ];

  if (ctx.people && !login) {
    blocks.push(
      section(
        `<${ctx.people.onboarding.signInLink(team, userId)}|Sign in to GitHub> and I'll show the work on repositories you can see.`,
      ),
    );
  } else if (workspace.owners.length === 0) {
    blocks.push(section("I'm not set up for this workspace yet."));
  } else {
    blocks.push(section(await workList(ctx, workspace, login)));

    return [...blocks, ...homeActions(ctx)];
  }

  return blocks;
}

function homeActions(ctx: SlackContext) {
  const blocks = [];

  if (ctx.helper) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: ASK_KADO,
          text: { type: "plain_text", text: "Ask Kado" },
        },
      ],
    });
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: "Mention me in a channel or DM me with a request and a repository to give me work.",
      },
    ],
  });

  return blocks;
}
