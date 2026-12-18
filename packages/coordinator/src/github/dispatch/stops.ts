import { askedAndWaiting, saveForAnswer } from "../questions";
import { guardStopOf } from "../guardstop";
import type { DeliveryRun } from "./run";
import { requireAttempt } from "./run";
import { clearHelp, deliverGuardStop } from "./guard";
import { deliverQuestion } from "./question";

async function leadStop(
  run: DeliveryRun,
): Promise<{ handled: boolean; note?: string }> {
  const { services, record, context, assignment, attempt } = run;

  if (!services.lead) {
    return { handled: false };
  }

  const task = await services.coordinator.getTask(record.taskId);

  if (task?.workflow && !task.workflow.policy.leadHandlesStops) {
    return { handled: false };
  }

  return services.lead.onDelivery(
    context,
    record,
    assignment,
    attempt,
    async () => {
      await saveForAnswer(
        services.coordinator,
        services.publisher,
        context,
        assignment,
        requireAttempt(run),
      );
    },
  );
}

async function leadGaveUp({
  services,
  context,
  assignment,
  attempt,
}: DeliveryRun) {
  if (!services.lead) {
    return;
  }

  const task = await services.coordinator.getTask(assignment.taskId);

  if (task?.workflow && !task.workflow.policy.leadHandlesStops) {
    return;
  }

  await services.lead.onFailed(context, assignment, attempt);
}

async function clearStoppedRun(run: DeliveryRun) {
  const { services, record } = run;
  const task = await services.coordinator.getTask(record.taskId);

  if (!task?.guardStopRule) {
    return;
  }

  await clearHelp(run);

  if (record.state === "succeeded") {
    await services.coordinator.guard.noteGuardStop(record.taskId, undefined);
  }
}

async function prepareRun(run: DeliveryRun) {
  const { services, record } = run;

  if (record.state === "running") {
    await clearStoppedRun(run);

    return;
  }

  if (record.state !== "succeeded") {
    return;
  }

  const task = await services.coordinator.getTask(record.taskId);

  if (task?.urgent) {
    await services.coordinator.noteUrgent(record.taskId, undefined);
  }
}

async function updateGuard(run: DeliveryRun, leadNote?: string) {
  const stop = run.terminal ? guardStopOf(run.attempt) : undefined;

  if (stop) {
    await deliverGuardStop(run, stop, leadNote);
  } else if (run.record.state === "succeeded") {
    await clearStoppedRun(run);
  }
}

async function consultLead(run: DeliveryRun) {
  if (waiting(run)) {
    return leadStop(run);
  }

  if (run.record.state === "failed") {
    await leadGaveUp(run);
  }

  return { handled: false, note: undefined };
}

function waiting({ record, attempt }: DeliveryRun) {
  return record.state === "waiting_for_input" || askedAndWaiting(attempt);
}

// A Lead answer ends delivery before any public guard notice or question.
export async function handleStop(run: DeliveryRun) {
  await prepareRun(run);
  const { handled, note: leadNote } = await consultLead(run);

  if (handled) {
    return true;
  }

  await updateGuard(run, leadNote);

  if (!waiting(run)) {
    return false;
  }

  await run.services.publisher.settleSteering(
    run.context,
    run.assignment,
    run.attempt,
    undefined,
  );
  await deliverQuestion(run, undefined, leadNote);

  return true;
}
