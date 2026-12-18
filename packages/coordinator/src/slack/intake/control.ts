import { STEERABLE_STATES } from "../../substrate/types/assignment";
import type { SlackContext } from "./context";
import type { TaskRecord } from "../../coordinator";
import { allowed } from "./membership";
import type { SlackRequest } from "./identify";
import type { TurnResult } from "../../conversation/core";
import { handleTurn } from "../../conversation/core";

async function canDirect(
  ctx: SlackContext,
  task: TaskRecord,
  { user, login }: { user: string; login?: string },
) {
  const c = task.source.context ?? {};

  if (c.slackUser === user) {
    return true;
  }

  return Boolean(
    login &&
    (await allowed(
      ctx,
      { owner: String(c.owner), repo: String(c.repo), login },
      "write",
    )),
  );
}

/**
 * Answer a task's question, for whoever asked for the work or anyone who
 * can write to its repository. Returns what to say.
 */
export async function answer(
  ctx: SlackContext,
  task: TaskRecord,
  { text, user, login }: SlackRequest,
) {
  if (!(await canDirect(ctx, task, { user: user.id, login }))) {
    return "Only whoever asked for this, or someone who can write to the repository, can answer.";
  }

  const how = await ctx.coordinator.answer(task.taskId, text, login);

  if (how === "live") {
    return "Thanks, carrying on.";
  }

  if (how === "resumed") {
    return "Thanks. Picking the work back up.";
  }

  return "I already have an answer for that one.";
}

/** A stop request in a thread, read by the shared core. Returns what to say. */
export async function runControl(
  ctx: SlackContext,
  from: {
    text?: string;
    action?: boolean;
    conversation: string;
    user: string;
    login: string | undefined;
    member: boolean;
  },
): Promise<TurnResult> {
  const result = await handleTurn(
    {
      surface: "slack",
      conversation: from.conversation,
      sender: {
        ...(from.login && { login: from.login }),
        member: from.member,
      },
      text: from.text ?? "",
      mentionsKado: true,
      direct: false,
      followed: false,
      ...(from.action && { action: { kind: "cancel" } }),
    },
    { control: { cancel: () => stop(ctx, from) } },
  );

  return result;
}

/** Stop the task in a thread, for whoever asked for it or anyone who can write to its repository. */
async function stop(ctx: SlackContext, from: Parameters<typeof runControl>[1]) {
  const { conversation, user } = from;
  const task = await ctx.coordinator.taskForConversation(conversation);

  const active = task
    ? await ctx.coordinator.activeAssignment(task)
    : undefined;

  if (!task || !active) {
    return "nothing";
  }

  if (!(await canDirect(ctx, task, from))) {
    return "forbidden";
  }

  await ctx.coordinator.requestCancel(active.assignmentId);
  ctx.log({
    msg: "kado.canceled",
    assignmentId: active.assignmentId,
    by: user,
  });

  return "stopped";
}

/**
 * Pass a message to the run a thread's task has going. Returns what to
 * say, or undefined when nothing is running to take it.
 */
export async function steer(
  ctx: SlackContext,
  task: TaskRecord,
  { event: { ts }, user: { id: user }, login, text }: SlackRequest,
) {
  const active = await steeringTarget(ctx, task);

  if (!active) {
    return undefined;
  }

  if (!(await canDirect(ctx, task, { user, login }))) {
    return "Only whoever asked for this, or someone who can write to the repository, can steer it.";
  }

  const how = await ctx.coordinator.steer(active.assignmentId, {
    id: `slack:${ts}`,
    author: login ?? user,
    body: text,
  });

  if (!how) {
    return undefined;
  }

  ctx.log({
    msg: "kado.steered",
    assignmentId: active.assignmentId,
    by: user,
    how,
  });

  return steeringResponse(how, active.state);
}

function steeringResponse(how: string, state: string) {
  return how === "live"
    ? state === "queued"
      ? "Passed on. The agent gets it when the run starts, or it goes onto the PR as feedback if that agent can't take messages."
      : "Passed on. The agent gets it at its next step."
    : "Noted. I've kept it as feedback for the PR this run opens.";
}

async function steeringTarget(ctx: SlackContext, task: TaskRecord) {
  const active = await ctx.coordinator.activeAssignment(task);

  return active && STEERABLE_STATES.has(active.state) ? active : undefined;
}
