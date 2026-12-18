import { propose } from "./conversation";
import { handleSlackStop } from "./lead";
import { pullStatus } from "./pull";
import { workspaceStatus } from "./workspace";
import type { SlackRun } from "./run";

export async function deliverWork(run: SlackRun) {
  if (await handleSlackStop(run)) {
    return;
  }

  const status = await workStatus(run);

  if (!status) {
    return;
  }

  if (run.terminal) {
    await propose(run);
  }

  await postStatus(run, status);
}

async function postStatus({ record, services }: SlackRun, status: WorkStatus) {
  const { line, unapplied } = status;
  let { rest } = status;

  if (unapplied) {
    rest = [rest, unapplied].filter(Boolean).join("\n\n");
  }

  if (!line) {
    return;
  }

  // Fresh, so a PR published just now is linked.
  const task = await services.coordinator.getTask(record.taskId);

  if (task) {
    await services.replies.status(task, line, rest, {
      cancellable: ["queued", "running", "waiting_for_input"].includes(
        record.state,
      ),
    });
  }
}

type WorkStatus = { line?: string; rest?: string; unapplied?: string };

function workStatus(run: SlackRun): Promise<WorkStatus | undefined> {
  const { context } = run;

  return context.followUp || context.pullNumber
    ? pullStatus(run)
    : workspaceStatus(run);
}
