import { planPending, questionOf } from "@kado/protocol";
import type {
  AssignmentRecord,
  AttemptRecord,
  OutboxRecord,
} from "../../coordinator";
import type { LeadStopResult } from "../../lead";
import type { TaskRecord } from "../../substrate/types/task";
import { errorMessage } from "../../substrate/utils/strings";
import { stoppedByGuard } from "../questions";
import type { GuardStopNotice } from "../guardstop";
import { guardStopOf, safeText } from "../guardstop";
import type { PublishContext } from "../publisher";
import type { LeadActions } from "./activity";
import type { LeadStopOutcome } from "./claims";
import type { StopArgs } from "./stop";

export type DeliveryArgs = [
  context: PublishContext,
  record: Pick<OutboxRecord, "state" | "detail" | "taskId">,
  assignment: AssignmentRecord,
  attempt: AttemptRecord | undefined,
  save: () => Promise<void>,
];

export const restartableIssue = (
  assignment: AssignmentRecord,
  context: PublishContext,
) =>
  (assignment.kind ?? "code") === "code" &&
  !context.followUp &&
  !context.pullNumber &&
  Boolean(context.issueNumber);

const questionFromAttempt = (attempt: AttemptRecord | undefined) =>
  questionOf(attempt?.result?.summary ?? "");

const guardQuestion = (guard: GuardStopNotice) =>
  `Kado's guard refused ${guard.tool}${guard.target ? ` (${guard.target})` : ""} under its ${guard.rule} rule: ${safeText(guard.reason)}`;

const deliveryQuestion = (
  [, record, , attempt]: DeliveryArgs,
  live: boolean,
  guard?: GuardStopNotice,
) => {
  if (guard) {
    return guardQuestion(guard);
  }

  const asked = live ? record.detail?.question : questionFromAttempt(attempt);

  return asked ?? "a question";
};

const deliveryNumber = (context: PublishContext) =>
  context.pullNumber && (context.followUp || !context.issueNumber)
    ? context.pullNumber
    : context.issueNumber;

function deliveryStop(
  args: DeliveryArgs,
  guard: GuardStopNotice | undefined,
  {
    task,
    live,
    question,
  }: Pick<StopArgs, "live" | "question"> & { task: TaskRecord | undefined },
): StopArgs {
  const [context, , assignment, , save] = args;

  const stop = {
    where: context,
    number: deliveryNumber(context),
    assignment,
    question,
    repeat:
      !!guard &&
      task?.guardStopRule === guard.rule &&
      task.guardStopAssignmentId !== assignment.assignmentId,
    live,
    save,
  };

  return guard
    ? { ...stop, kind: "guard_stop", rule: guard.rule }
    : { ...stop, kind: "question" };
}

const escalationNote = (
  result: Extract<LeadStopResult, { outcome: "escalate" }>,
) =>
  [
    `I looked first, and this needs you: ${result.reason}`,
    ...(result.options.length
      ? ["", ...result.options.map((o) => `- ${o}`)]
      : []),
    ...(result.recommendation
      ? ["", `I'd pick: ${result.recommendation}`]
      : []),
  ].join("\n");

function stopOutcome(result: LeadStopOutcome) {
  if (result.outcome === "answered" || result.outcome === "handled") {
    return { handled: true };
  }

  if (result.outcome === "escalate") {
    return { handled: false, note: escalationNote(result) };
  }

  return { handled: false };
}

export async function handleDelivery(
  ctx: LeadActions,
  args: DeliveryArgs,
  onStop: (args: StopArgs) => Promise<LeadStopOutcome>,
): Promise<{ handled: boolean; note?: string }> {
  const [, record, assignment, attempt] = args;

  // A plan's approval is a person's to give.
  if (planPending(assignment)) {
    return { handled: false };
  }

  const guard = stoppedByGuard(attempt) ? guardStopOf(attempt) : undefined;

  const live = record.state === "waiting_for_input";
  const task = guard ? await ctx.coordinator.getTask(record.taskId) : undefined;

  const question = deliveryQuestion(args, live, guard);

  try {
    const stop = deliveryStop(args, guard, { task, live, question });

    return stopOutcome(await onStop(stop));
  } catch (error) {
    ctx.log({
      msg: "kado.lead_stop_failed",
      assignmentId: assignment.assignmentId,
      error: errorMessage(error),
    });

    return { handled: false };
  }
}
