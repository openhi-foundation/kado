import { dependencyRefs } from "../issue/dependencies";
import type { Intake } from "../context";
import type { TaskRecord } from "../../../substrate/types/task";
import { isLiveAnswerable } from "../../../substrate/types/assignment";
import { planPending } from "@kado/protocol";
import { mentions, addressesOtherUser, withoutMention } from "../requests";
import type { Repository } from "../webhook";
import { CANCEL } from "../../../conversation/core";

async function answerable(ctx: Intake, task: TaskRecord, text: string) {
  const active = await ctx.store.activeAssignment(task);

  if (!task.waiting && !isLiveAnswerable(active)) {
    return false;
  }

  return (
    (await acceptsReply(ctx, task, active)) ||
    mentions(text, ctx.app.accountLogin)
  );
}

async function acceptsReply(
  ctx: Intake,
  task: TaskRecord,
  active: Awaited<ReturnType<Intake["store"]["activeAssignment"]>>,
) {
  const waitingAssignment = isLiveAnswerable(active)
    ? active
    : task.waiting
      ? await ctx.store.getAssignment(task.waiting.assignmentId)
      : undefined;

  // Plan approval, design picks, and dependency waits require an explicit
  // @mention on GitHub so casual issue discussion cannot authorize execution.
  const required =
    (waitingAssignment && planPending(waitingAssignment)) ||
    dependencyRefs(task).length;

  return !required;
}

export async function answered(
  ctx: Intake,
  args: {
    installationId: number;
    repository: Repository;
    conversation: string;
    sender: string;
    text: string;
  },
): Promise<boolean> {
  const { repository, conversation, sender, text } = args;
  const task = await ctx.store.taskForConversation(conversation);

  if (!task || !(await answerable(ctx, task, text))) {
    return false;
  }
  // Comments addressed to another teammate are not answers to Kado's question.

  if (addressesOtherUser(text, ctx.app.accountLogin)) {
    return false;
  }

  if (!(await ctx.handlers.isMember(args, sender))) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "answer from a non-member",
      sender,
      repository: repository.full_name,
    });

    return true;
  }

  return recordAnswer(ctx, task, { text, sender });
}

async function recordAnswer(
  ctx: Intake,
  task: TaskRecord,
  { sender, text }: { sender: string; text: string },
) {
  const answer = withoutMention(text, ctx.app.accountLogin).trim();

  if (CANCEL.test(answer)) {
    return false;
  }

  const how = await ctx.store.answer(task.taskId, answer, sender);
  ctx.log({ msg: "kado.answered", taskId: task.taskId, by: sender, how });

  return true;
}
