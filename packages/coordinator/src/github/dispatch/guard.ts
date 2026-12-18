import {
  addHelpLabel,
  removeHelpLabel,
  guardStopComment,
  isDecoyStop,
} from "../guardstop";
import type { GuardStopNotice } from "../guardstop";
import { conversationOf } from "./run";
import type { DeliveryRun } from "./run";
import { commentOn } from "./comments";

export async function clearHelp({ services, context }: DeliveryRun) {
  const where = conversationOf(context);

  if (where) {
    await removeHelpLabel(services.app, context, where);
  }
}

async function repeatStop(
  { services, record, assignment }: DeliveryRun,
  stop: GuardStopNotice,
) {
  const task = await services.coordinator.getTask(record.taskId);

  return (
    !isDecoyStop(stop) &&
    task?.guardStopRule === stop.rule &&
    task.guardStopAssignmentId !== assignment.assignmentId
  );
}

function notice(
  { assignment }: DeliveryRun,
  stop: GuardStopNotice,
  repeated: boolean,
) {
  const asker = assignment.source.context?.requestedBy;

  return guardStopComment(stop, repeated, asker ? `@${String(asker)}` : "");
}

/**
 * The guard stopped the run: say so on the conversation it came from,
 * what was refused and what a person can do, and label it for help. A
 * resumed run stopped by the same rule says it was stopped again.
 */
export async function deliverGuardStop(
  run: DeliveryRun,
  stop: GuardStopNotice,
  leadNote?: string,
) {
  const { services, assignment, record, context } = run;
  const where = conversationOf(context);

  if (!where) {
    return;
  }

  if (
    !(await services.coordinator.claimEvent(
      "guard-stop",
      assignment.assignmentId,
    ))
  ) {
    return;
  }

  await postStop(run, where, { stop, leadNote });
  // A decoy stop is recorded too, so the label it adds comes off later.
  await services.coordinator.guard.noteGuardStop(record.taskId, {
    rule: stop.rule,
    assignmentId: assignment.assignmentId,
  });
  await addHelpLabel(services.app, context, where);
}

async function postStop(
  run: DeliveryRun,
  where: number,
  { stop, leadNote }: { stop: GuardStopNotice; leadNote?: string },
) {
  const { services, assignment } = run;
  const repeated = await repeatStop(run, stop);

  try {
    const message = notice(run, stop, repeated);
    await commentOn(
      run,
      where,
      leadNote && !isDecoyStop(stop) ? `${message}\n\n${leadNote}` : message,
    );
  } catch (error) {
    // A GitHub error mustn't lose the notice: a redelivery tries again.
    await services.coordinator.releaseEvent(
      "guard-stop",
      assignment.assignmentId,
    );
    throw error;
  }
}
