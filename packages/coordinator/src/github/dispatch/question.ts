import { planPending, planAsk, designPending } from "@kado/protocol";
import { guardStopOf, guardStopStatus, isDecoyStop } from "../guardstop";
import { saveForAnswer } from "../questions";
import { block } from "./board";
import { commentOn, MARKER, upsertStatus } from "./comments";
import type { DeliveryRun } from "./run";
import { conversationOf, requireAttempt, requesterMention } from "./run";

function questionBody(
  { services, assignment }: DeliveryRun,
  question: string,
  leadNote?: string,
) {
  const mention = requesterMention(assignment);

  return planPending(assignment)
    ? `${mention}${planAsk(question)}\n\n${designPending(assignment) ? `Reply \`@${services.app.accountLogin} Option A\` (or B / C) and I'll build it, or \`@${services.app.accountLogin} <what to change>\` and I'll revise the options.` : `Reply \`@${services.app.accountLogin} approved\` to have me build it, or \`@${services.app.accountLogin} <what to change>\` and I'll revise the plan.`}`
    : `${mention}${question}${leadNote ? `\n\n${leadNote}` : ""}\n\nReply here and I'll carry on.`;
}

function planStatus({ assignment, services }: DeliveryRun, saved: boolean) {
  const progress = saved ? ". I've saved my work" : "";

  return designPending(assignment)
    ? `Waiting for a pick${progress}: reply \`@${services.app.accountLogin} Option A\` (or B / C), or mention me with changes to the options.`
    : `Waiting for plan approval${progress}: reply \`@${services.app.accountLogin} approved\`, or mention me with changes to the plan.`;
}

function waitingStatus(run: DeliveryRun, question: string, saved: boolean) {
  const stop = saved ? guardStopOf(run.attempt) : undefined;

  if (stop) {
    return guardStopStatus(stop);
  }

  if (planPending(run.assignment)) {
    return planStatus(run, saved);
  }

  return saved
    ? `Waiting for an answer: ${question} I've saved my work and will carry on when someone replies here.`
    : `Waiting for an answer: ${question}`;
}

async function waitOnPull(run: DeliveryRun) {
  const { context, services, assignment } = run;

  if (context.pullNumber && conversationOf(context) === context.pullNumber) {
    await services.followUps.waitFor(context, assignment.assignmentId);
  }
}

async function askLive(run: DeliveryRun, leadNote?: string) {
  const { services, context, record } = run;
  const question = record.detail?.question ?? "a question";
  await waitOnPull(run);

  if (await services.coordinator.claimEvent("question", record.outboxId)) {
    await commentOn(
      run,
      conversationOf(context),
      questionBody(run, question, leadNote),
    );
  }

  return question;
}

async function saveQuestion(run: DeliveryRun, asked?: string) {
  const { services, context, assignment, attempt } = run;

  const question = await saveForAnswer(
    services.coordinator,
    services.publisher,
    context,
    assignment,
    requireAttempt(run),
    undefined,
    asked,
  );

  const stop = guardStopOf(attempt);

  // A decoy stop keeps nothing a reply could resume.
  if (!stop || !isDecoyStop(stop)) {
    await waitOnPull(run);
  }

  return question;
}

export async function deliverQuestion(
  run: DeliveryRun,
  asked?: string,
  leadNote?: string,
) {
  const saved = run.record.state !== "waiting_for_input";

  const question = saved
    ? await saveQuestion(run, asked)
    : await askLive(run, leadNote);

  await upsertStatus(
    run,
    [MARKER, waitingStatus(run, question, saved)].join("\n"),
  );
  await block(run);
}
