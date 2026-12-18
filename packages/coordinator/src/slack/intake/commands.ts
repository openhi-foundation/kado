import { conversationOf } from "../../assistant/assistant";
import type { SlackThread } from "../replies";
import type { SlackContext } from "./context";
import type { SlackRequest } from "./identify";
import { replyOnce } from "./identify";
import { runControl } from "./control";
import { workList } from "./work-list";
import type { SlackWorkspaceRecord } from "../../coordinator";
import { allowed, shortName } from "./membership";

const USE_HERE =
  /^use\s+<?(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\|[^>]*)?>?\s+(?:here|in this channel)\s*\.?$/i;

const HELP =
  /^\s*(help|i need help|talk to (someone|a human|a person)|contact (support|the kado team)|support)\s*[.!?]*\s*$/i;

const STATUS_QUESTION =
  /^\s*(what are you (working on|doing)|what's on your plate|status|queue)\s*\??\s*$/i;

export async function commanded(ctx: SlackContext, request: SlackRequest) {
  const { workspace } = request;

  if (!workspace.owners.length) {
    await replyOnce(
      ctx,
      request,
      "I'm not set up for this workspace yet. Whoever added me is linking its GitHub organizations; I'll be ready once they have.",
    );

    return true;
  }

  if (await threadCommand(ctx, request)) {
    return true;
  }

  const response = await commandReply(ctx, request);

  if (response === undefined) {
    return false;
  }

  await replyOnce(ctx, request, response);

  return true;
}

async function commandReply(ctx: SlackContext, request: SlackRequest) {
  const { text, workspace, login, direct } = request;

  if (HELP.test(text)) {
    return help(ctx, request);
  }

  if (STATUS_QUESTION.test(text)) {
    return workList(ctx, workspace, login);
  }

  const use = USE_HERE.exec(text);

  return use && !direct ? useHere(ctx, request, use) : undefined;
}

/** Tell the Kado team someone wants help, and say so. */
async function help(
  ctx: SlackContext,
  { team, thread, user, login, text }: SlackRequest,
) {
  const workspace = await ctx.coordinator.getSlackWorkspace(team);
  const who = `${shortName(user, user.id)}${login ? ` (GitHub ${login})` : ""}`;

  const told = await ctx.admin?.notify(
    `*${who}* in ${workspaceLabel(workspace, team)}: ${text}`,
    thread,
  );

  return told
    ? "I've let the Kado team know; someone will reply in this thread."
    : "I couldn't reach the Kado team just now. Try again in a bit.";
}

function workspaceLabel(
  workspace: SlackWorkspaceRecord | undefined,
  team: string,
) {
  return `*${workspace?.name ?? team}* asked for help${workspace?.owners.length ? ` (${workspace.owners.join(", ")})` : ""}`;
}

/** Give a channel a default repository, for someone who can write to it. */
async function useHere(
  ctx: SlackContext,
  { workspace, thread: { channel }, login }: SlackRequest,
  [, owner, repo]: RegExpExecArray,
) {
  if (!workspace.owners.includes(owner.toLowerCase())) {
    return `I can't work on ${owner}/${repo} from here.`;
  }

  if (login && !(await allowed(ctx, { owner, repo, login }, "write"))) {
    return `You don't have write access to ${owner}/${repo} on GitHub, so you can't make it this channel's default.`;
  }

  await ctx.coordinator.putSlackChannel(workspace.team, channel, {
    repository: `${owner}/${repo}`,
  });

  return `Requests in this channel go to ${owner}/${repo} unless they name another repository.`;
}

async function threadCommand(ctx: SlackContext, request: SlackRequest) {
  const { event, text, thread, user, login } = request;

  // Only a reply in a thread can stop that thread's work; a top-level
  // "stop" starts nothing to stop. Intake has already checked full membership.
  if (event.thread_ts) {
    const control = await runControl(ctx, {
      text,
      conversation: conversationOf(thread),
      user: user.id,
      login,
      member: true,
    });

    if (control.kind === "ignored") {
      return true;
    }

    if (control.kind !== "conversation") {
      await replyOnce(ctx, request, control.text);

      return true;
    }
  }

  return false;
}

/**
 * What Kado says before a workspace has any machines: plain words, no
 * model. The Kado team hears about it once a day.
 */
export async function noRuntime(
  ctx: SlackContext,
  workspace: SlackWorkspaceRecord,
  thread: SlackThread,
): Promise<string> {
  const orgs = workspace.owners.join(", ");

  if (
    await ctx.coordinator.claimEvent(
      "no-runtime",
      `${workspace.team}:${ctx.now().toISOString().slice(0, 10)}`,
    )
  ) {
    await ctx.admin?.notify(
      `*${workspace.name ?? workspace.team}* is asking for Kado, but nothing runs for ${orgs} yet. Give it machines with \`kado pool assign ${workspace.owners[0]} <pool>\`.`,
      thread,
    );
  }

  return [
    `Kado isn't connected to any machines for ${orgs} yet, so I can't work on that.`,
    "• To start now, connect a laptop: install the Kado CLI, run `kado worker enroll`, then `kado worker set --conversations " +
      workspace.owners[0] +
      "`.",
    "• Or wait for the Kado team to give your organization machines; they've been told.",
    "Questions? Say `help`.",
  ].join("\n");
}
