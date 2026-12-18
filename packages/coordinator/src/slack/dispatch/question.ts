import { designPending, planAsk, planPending } from "@kado/protocol";
import type { TaskRecord } from "../../coordinator";
import { guardStopStatus, guardStopOf } from "../../github/guardstop";
import { saveForAnswer } from "../../github/questions";
import { mrkdwn, repositoryOf } from "../api";
import { taskThread, slackMention } from "./run";
import type { SlackRun } from "./run";

function questionBody(
  task: TaskRecord,
  assignment: SlackRun["assignment"],
  { question, leadNote }: { question: string; leadNote?: string },
) {
  const user = slackMention(task);
  const mention = user ? `${user} ` : "";

  return planPending(assignment)
    ? `${mention}${mrkdwn(planAsk(question), repositoryOf(task))}\n\n${designPending(assignment) ? "Reply in this thread with the option you pick (Option A, B or C) and I'll build it, or say what to change and I'll revise the options." : 'Reply "approved" in this thread to have me build it, or reply with what to change and I\'ll revise the plan.'}`
    : `${mention}${mrkdwn(question, repositoryOf(task))}${leadNote ? `\n\n${mrkdwn(leadNote, repositoryOf(task))}` : ""}\n\nReply in this thread and I'll carry on.`;
}

function questionStatus(assignment: SlackRun["assignment"], question: string) {
  return planPending(assignment)
    ? designPending(assignment)
      ? "Waiting for a pick: reply with the option you choose, or with changes to the options."
      : 'Waiting for plan approval: reply "approved", or with changes to the plan.'
    : `Waiting for an answer: ${question}`;
}

function savedLine({ attempt, assignment }: SlackRun, question: string) {
  const stop = guardStopOf(attempt);

  if (stop) {
    return guardStopStatus(stop);
  }

  return planPending(assignment)
    ? designPending(assignment)
      ? "Waiting for a pick. I've saved my work: reply in this thread with the option you choose, or with changes to the options."
      : 'Waiting for plan approval. I\'ve saved my work: reply "approved" in this thread, or with changes to the plan.'
    : `Waiting for an answer: ${question} I've saved my work and will carry on when someone replies in this thread.`;
}

/**
 * The agent asked a question: ask in the thread while its machine waits,
 * and keep the work once it stops. A reply in the thread is the answer.
 */
export async function deliverQuestion(run: SlackRun, leadNote?: string) {
  const { services, record, assignment, attempt, context } = run;
  // The answer starts a new run that never reads this one's steering.
  await services.github?.publisher.settleSteering(
    context,
    assignment,
    attempt,
    undefined,
  );
  const destination = await taskThread(run);

  if (!destination) {
    return;
  }

  if (record.state === "waiting_for_input") {
    await postQuestion(run, destination, leadNote);

    return;
  }

  await saveQuestion(run, destination.task);
}

async function postQuestion(
  { services, record, assignment }: SlackRun,
  { task, thread }: NonNullable<Awaited<ReturnType<typeof taskThread>>>,
  leadNote?: string,
) {
  const question = record.detail?.question ?? "a question";

  if (await services.coordinator.claimEvent("question", record.outboxId)) {
    await services.replies.post(
      thread,
      questionBody(task, assignment, { question, leadNote }),
    );
  }

  await services.replies.status(
    task,
    questionStatus(assignment, question),
    undefined,
    { cancellable: true },
  );
}

async function saveQuestion(run: SlackRun, task: TaskRecord) {
  const { services, context, assignment, attempt } = run;

  if (!services.github || !attempt) {
    return;
  }

  const question = await saveForAnswer(
    services.coordinator,
    services.github.publisher,
    context,
    assignment,
    attempt,
  );

  await services.replies.status(task, savedLine(run, question), "");
}
