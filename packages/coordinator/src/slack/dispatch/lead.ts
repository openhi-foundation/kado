import { askedAndWaiting, saveForAnswer } from "../../github/questions";
import { taskThread } from "./run";
import { clearHelp, updateGuard } from "./guard";
import { deliverQuestion } from "./question";
import type { SlackRun } from "./run";

async function prepareTask(run: SlackRun) {
  const { record, services } = run;

  if (record.state === "running") {
    const task = await services.coordinator.getTask(record.taskId);

    if (task?.guardStopRule) {
      await clearHelp(run);
    }
  } else if (record.state === "succeeded") {
    await clearUrgent(run);
  }
}

async function clearUrgent({ services, record }: SlackRun) {
  const task = await services.coordinator.getTask(record.taskId);

  if (task?.urgent) {
    await services.coordinator.noteUrgent(record.taskId, undefined);
  }
}

async function notifyHandled(run: SlackRun) {
  const { services } = run;
  const destination = await taskThread(run);

  if (destination) {
    // The Lead already acted; a failed courtesy post must not replay it.
    await services.replies
      .post(
        destination.thread,
        "The Lead answered this from what's known, and the work carries on.",
      )
      .catch(() => undefined);
  }
}

async function askLead(run: SlackRun, waiting: boolean) {
  const { services, context, record, assignment, attempt } = run;
  const { lead, github } = services;

  if (!lead) {
    return { handled: false, note: undefined };
  }

  if (github && attempt && waiting) {
    return lead.onDelivery(context, record, assignment, attempt, async () => {
      await saveForAnswer(
        services.coordinator,
        github.publisher,
        context,
        assignment,
        attempt,
      );
    });
  }

  await reportFailure(lead, run);

  return { handled: false, note: undefined };
}

async function reportFailure(
  lead: NonNullable<SlackRun["services"]["lead"]>,
  { record, context, assignment, attempt }: SlackRun,
) {
  if (record.state === "failed") {
    await lead.onFailed(context, assignment, attempt);
  }
}

// The Lead goes first: what it can answer from what's known never
// reaches a person.
export async function handleSlackStop(run: SlackRun) {
  await prepareTask(run);

  const waiting =
    run.record.state === "waiting_for_input" || askedAndWaiting(run.attempt);

  const led = await askLead(run, waiting);

  if (led.handled) {
    await notifyHandled(run);

    return true;
  }

  await updateGuard(run, led.note);

  if (waiting) {
    await deliverQuestion(run, led.note);
  }

  return waiting;
}
