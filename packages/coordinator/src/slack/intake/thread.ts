import type { SlackContext } from "./context";
import type { SlackMessage } from "./normalize";
import { conversationOf } from "../../assistant/assistant";
import type { TaskRecord } from "../../coordinator";
import { isLiveAnswerable } from "../../substrate/types/assignment";

export async function threadState(ctx: SlackContext, message: SlackMessage) {
  const dmReply = await urgentDm(ctx, message);

  const { threadTask, waiting } = await pendingTask(ctx, message, dmReply);
  const conversing = await hasConversation(ctx, message, Boolean(dmReply));

  // Replies about a thread's work need the router to tell them from
  // people talking among themselves.
  const followed = Boolean(waiting || conversing || (threadTask && ctx.helper));

  return { threadTask, waiting, dmReply, conversing, followed };
}

async function urgentDm(
  ctx: SlackContext,
  { team, event, direct }: SlackMessage,
) {
  // A top-level reply in a DM goes to the latest urgent DM Kado sent, and
  // to the run that DM is waiting on.
  const urgent =
    direct && !event.thread_ts
      ? await ctx.coordinator.checkins.getUrgentDm(team, event.user)
      : undefined;

  return urgent?.channel === event.channel ? urgent : undefined;
}

async function hasConversation(
  ctx: SlackContext,
  { event, team }: SlackMessage,
  dmReply: boolean,
) {
  // A reply in a thread where someone is talking with the assistant is
  // the next thing they say.
  return (event.thread_ts || dmReply) && ctx.helper
    ? Boolean(
        await ctx.coordinator.getChat(
          conversationOf({
            team,
            channel: event.channel,
            threadTs: event.thread_ts ?? "dm",
          }),
        ),
      )
    : false;
}

/** Keep the latest urgent DM, without the run it was waiting on. */
export async function forgetDmTask(
  ctx: SlackContext,
  { team, event: { user } }: SlackMessage,
  dm: { channel: string },
) {
  await ctx.coordinator.checkins.putUrgentDm(team, user, {
    channel: dm.channel,
  });
}

/** The question a task waits on, from a saved run or a live one. */
async function waitingOn(ctx: SlackContext, task?: TaskRecord) {
  if (!task) {
    return undefined;
  }

  if (task.waiting) {
    return { task, question: task.waiting.question };
  }

  const active = await ctx.coordinator.activeAssignment(task);

  return isLiveAnswerable(active)
    ? { task, question: active.question ?? "a question" }
    : undefined;
}

async function pendingTask(
  ctx: SlackContext,
  message: SlackMessage,
  dmReply: Awaited<ReturnType<typeof urgentDm>>,
) {
  const threadTask = await taskFor(ctx, message, dmReply?.taskId);
  const waiting = await waitingOn(ctx, threadTask);

  // A run that stopped waiting no longer takes this person's DMs.
  if (dmReply?.taskId && !waiting) {
    await forgetDmTask(ctx, message, dmReply);
  }

  return { threadTask, waiting };
}

async function taskFor(
  ctx: SlackContext,
  { event, team }: SlackMessage,
  taskId?: string,
) {
  return event.thread_ts
    ? await ctx.coordinator.taskForConversation(
        conversationOf({
          team,
          channel: event.channel,
          threadTs: event.thread_ts,
        }),
      )
    : taskId
      ? await ctx.coordinator.getTask(taskId)
      : undefined;
}
