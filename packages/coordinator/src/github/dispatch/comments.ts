import type { Destination } from "./run";
import { notesOf } from "../../memory";
import type { AttemptRecord } from "../../coordinator";

/** What people see of the agent's summary: its notes go to operators instead. */
export const shown = (attempt: AttemptRecord | undefined) =>
  notesOf(attempt?.result?.summary ?? "").summary;

export const MARKER = "<!-- kado:status -->";

export function commentOn(
  { services, context }: Pick<Destination, "services" | "context">,
  number: number | undefined,
  body: string,
) {
  return services.app.request(
    context.installationId,
    "POST",
    `/repos/${context.owner}/${context.repo}/issues/${number}/comments`,
    { body },
    context.repo,
  );
}

export async function upsertStatus(destination: Destination, body: string) {
  const {
    services,
    context,
    record: { taskId },
  } = destination;

  // A run on a workspace repository's PR has no issue there to post on.
  if (!context.issueNumber) {
    return;
  }

  const task = await services.coordinator.getTask(taskId);
  const base = `/repos/${context.owner}/${context.repo}/issues`;

  if (task?.statusCommentId) {
    await services.app.request(
      context.installationId,
      "PATCH",
      `${base}/comments/${task.statusCommentId}`,
      { body },
      context.repo,
    );

    return;
  }

  await createStatus(destination, base, body);
}

async function createStatus(
  destination: Destination,
  base: string,
  body: string,
) {
  const {
    services,
    context,
    record: { taskId },
  } = destination;

  const created = await services.app.request<{ id: number }>(
    context.installationId,
    "POST",
    `${base}/${context.issueNumber}/comments`,
    { body },
    context.repo,
  );

  const recorded = await services.coordinator.setTaskReply(
    taskId,
    "statusCommentId",
    String(created.id),
  );

  if (!recorded) {
    // Another delivery created the status comment first; keep that one.
    await services.app
      .request(
        context.installationId,
        "DELETE",
        `${base}/comments/${created.id}`,
        undefined,
        context.repo,
      )
      .catch(() => undefined);
    await upsertStatus(destination, body);
  }
}

export function quotedSummary(summary: string) {
  return summary ? ["", "> " + summary.split("\n").join("\n> ")] : [];
}
