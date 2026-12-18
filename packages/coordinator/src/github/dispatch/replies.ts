import { successfulSummary, requesterMention } from "./run";
import { notesOf, spoken } from "../../memory";
import { proposeNotes } from "./notes";
import { linkRefs } from "../../slack/api";
import { MARKER, commentOn, upsertStatus } from "./comments";
import type { DeliveryRun } from "./run";

/** GitHub bold and links to Slack's, and its issue references as links. */
const mrkdwn = (text: string, repository?: string) =>
  linkRefs(
    text
      .replaceAll(/\*\*(.+?)\*\*/g, "*$1*")
      .replaceAll(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "<$2|$1>"),
    repository,
  );

export function propose(run: DeliveryRun) {
  return proposeNotes(run, run.services);
}

function replyText(run: DeliveryRun) {
  const summary = successfulSummary(run);

  if (summary) {
    return spoken(summary);
  }

  return `${requesterMention(run.assignment)}Sorry, I couldn't get to that: ${run.assignment.reason ?? "the run failed"}. Mention me to try again.`;
}

export async function deliverReply(run: DeliveryRun) {
  await propose(run);
  const { record, assignment, services, context } = run;

  if (record.state === "canceled") {
    return;
  }

  if (
    !(await services.coordinator.claimEvent("reply", assignment.assignmentId))
  ) {
    return;
  }

  const text = replyText(run);

  if (text) {
    await commentOn(run, context.issueNumber, text);
  }
}

function headline(status: string) {
  return status.replace(MARKER, "").trim().split("\n")[0];
}

async function replyToAnswer(run: DeliveryRun, status: string) {
  const { services, assignment, context } = run;
  const by = answeredBy(assignment);

  if (assignment.state === "canceled") {
    return;
  }

  if (
    !by ||
    !(await services.coordinator.claimEvent(
      "answer-reply",
      assignment.assignmentId,
    ))
  ) {
    return;
  }

  await commentOn(
    run,
    context.issueNumber,
    answerBody(run, String(by), status),
  );
}

function answerBody({ attempt }: DeliveryRun, by: string, status: string) {
  const { reply } = notesOf(attempt?.result?.summary ?? "");

  return `@${by} ${reply ?? "thanks, I carried on with your answer."}\n\n${headline(status)}`;
}

async function tellWatchers(
  { services, context, record }: DeliveryRun,
  status: string,
) {
  if (!services.notify || !context.issueNodeId) {
    return;
  }

  if (!(await services.coordinator.claimEvent("watch", record.outboxId))) {
    return;
  }

  const line = headline(status);
  const link = `<https://github.com/${context.owner}/${context.repo}/issues/${context.issueNumber}|${context.owner}/${context.repo}#${context.issueNumber}>`;

  for (const thread of await services.coordinator.issueWatchers(
    context.issueNodeId,
  )) {
    await services
      .notify(
        thread,
        `${link}: ${mrkdwn(line, `${context.owner}/${context.repo}`)}`,
      )
      .catch(() => undefined);
  }
}

export async function publishStatus(run: DeliveryRun, status: string) {
  await upsertStatus(run, status);

  if (run.terminal) {
    await replyToAnswer(run, status);
    await tellWatchers(run, status);
  }
}

function answeredBy(assignment: DeliveryRun["assignment"]) {
  return assignment.answeredBy ?? assignment.source.context?.answeredBy;
}
