import type { TaskRecord } from "../../coordinator";
import {
  addHelpLabel,
  removeHelpLabel,
  guardStopComment,
  guardStopOf,
  isDecoyStop,
} from "../../github/guardstop";
import type { GuardStopNotice } from "../../github/guardstop";
import { mrkdwn, repositoryOf } from "../api";
import { taskThread, slackMention } from "./run";
import type { SlackRun } from "./run";

function labelled(context: SlackRun["context"]) {
  return context.pullNumber ?? context.issueNumber;
}

export async function clearHelp(run: SlackRun) {
  const { services, context } = run;
  const number = labelled(context);

  if (services.github && number) {
    await removeHelpLabel(services.github.app, context, number);
  }
}

function guardText(
  task: TaskRecord,
  stop: GuardStopNotice,
  { record, leadNote }: { record: SlackRun["record"]; leadNote?: string },
) {
  const repeated =
    !isDecoyStop(stop) &&
    task.guardStopRule === stop.rule &&
    task.guardStopAssignmentId !== record.assignmentId;

  return mrkdwn(
    [
      guardStopComment(stop, repeated, slackMention(task)),
      ...(leadNote && !isDecoyStop(stop) ? ["", leadNote] : []),
    ].join("\n"),
    repositoryOf(task),
  );
}

/**
 * The guard stopped the run: say in the thread what was refused and what
 * a person can do, and label the issue or PR it works on, if any. A
 * resumed run stopped by the same rule says it was stopped again.
 */
async function deliverGuardStop(
  run: SlackRun,
  stop: GuardStopNotice,
  leadNote?: string,
) {
  const { services, record } = run;
  const destination = await taskThread(run);

  if (!destination) {
    return;
  }

  const { task, thread } = destination;

  if (
    !(await services.coordinator.claimEvent("guard-stop", record.assignmentId))
  ) {
    return;
  }

  try {
    await services.replies.post(
      thread,
      guardText(task, stop, { record, leadNote }),
    );
  } catch (error) {
    await services.coordinator.releaseEvent("guard-stop", record.assignmentId);
    throw error;
  }

  await markGuardStop(run, stop);
}

async function markGuardStop(
  { services, record, context }: SlackRun,
  stop: GuardStopNotice,
) {
  // A decoy stop is recorded too, so the label it adds comes off later.
  await services.coordinator.guard.noteGuardStop(record.taskId, {
    rule: stop.rule,
    assignmentId: record.assignmentId,
  });
  const number = labelled(context);

  if (services.github && number) {
    await addHelpLabel(services.github.app, context, number);
  }
}

export async function updateGuard(run: SlackRun, leadNote?: string) {
  const stop = run.terminal ? guardStopOf(run.attempt) : undefined;

  if (stop) {
    await deliverGuardStop(run, stop, leadNote);
  } else {
    await clearGuard(run);
  }
}

async function clearGuard(run: SlackRun) {
  const { record, services } = run;

  if (record.state === "succeeded") {
    const task = await services.coordinator.getTask(record.taskId);

    if (task?.guardStopRule) {
      await clearHelp(run);
      await services.coordinator.guard.noteGuardStop(record.taskId, undefined);
    }
  }
}
