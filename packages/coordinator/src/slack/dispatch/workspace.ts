import type { PullRequest } from "../../github/publisher";
import { publishChanges } from "../../github/dispatch/workspace";
import type { WorkspacePulls } from "../../github/dispatch/workspace";
import type { SlackRun } from "./run";
import { deliverySummary, withWorkspaceLinks, workLine } from "./status";
import { shown } from "./conversation";

export async function workspaceStatus(run: SlackRun) {
  const { services, terminal } = run;

  if (terminal && services.github) {
    const { pullRequest, others, unapplied } = await publishChanges(run, {
      coordinator: services.coordinator,
      publisher: services.github.publisher,
    });

    return { ...workspaceLine(run, others, pullRequest), unapplied };
  }

  return workspaceLine(run, []);
}

function workspaceLine(
  run: SlackRun,
  others: WorkspacePulls,
  pull?: PullRequest,
) {
  const { record, attempt } = run;

  const line = withWorkspaceLinks(
    workLine(run, pull),
    others,
    !pull && record.state === "succeeded",
  );

  const rest = ["succeeded", "failed"].includes(record.state)
    ? deliverySummary(attempt, shown(attempt))
    : undefined;

  return { line, rest };
}
