import { successfulSummary } from "./run";
import { previewSection, withPreview } from "../preview";
import { reportFor } from "./report";
import { screenshotsFor } from "./screenshots";
import { MARKER } from "./comments";
import type { DeliveryRun } from "./run";

async function previewTarget({ assignment, services, context }: DeliveryRun) {
  const c = assignment.source.context ?? {};

  const parent = c.previewTaskId
    ? await services.coordinator.getTask(String(c.previewTaskId))
    : undefined;

  if (!parent?.statusCommentId) {
    return undefined;
  }

  return parentStatus(
    parent.source,
    parent.statusCommentId,
    context.installationId,
  );
}

function parentStatus(
  source: DeliveryRun["record"]["source"],
  id: string,
  installationId: number,
) {
  const pc = source.context;

  if (!pc?.owner || !pc.repo) {
    return undefined;
  }

  return {
    repo: String(pc.repo),
    path: `/repos/${String(pc.owner)}/${String(pc.repo)}/issues/comments/${id}`,
    installationId: pc.installationId
      ? Number(pc.installationId)
      : installationId,
  };
}

async function updatePreview(
  { services, assignment }: DeliveryRun,
  target: NonNullable<Awaited<ReturnType<typeof previewTarget>>>,
  section: Parameters<typeof previewSection>[0],
) {
  const { installationId, path, repo } = target;

  try {
    const current = await services.app.request<{ body?: string }>(
      installationId,
      "GET",
      path,
      undefined,
      repo,
    );

    await services.app.request(
      installationId,
      "PATCH",
      path,
      {
        body: withPreview(current.body ?? MARKER, previewSection(section)),
      },
      repo,
    );
  } catch (error) {
    await services.coordinator.releaseEvent("preview", assignment.assignmentId);
    throw error;
  }
}

export async function deliverPreview(run: DeliveryRun) {
  const summary = successfulSummary(run);

  if (!summary) {
    return;
  }

  const target = await previewTarget(run);

  if (!target) {
    return;
  }

  if (
    !(await run.services.coordinator.claimEvent(
      "preview",
      run.assignment.assignmentId,
    ))
  ) {
    return;
  }

  const section = await previewBody(run, summary);

  if (section !== undefined) {
    await updatePreview(run, target, section);
  }
}

async function previewBody(run: DeliveryRun, summary: string) {
  const report = await reportFor(run, summary);

  const screenshots = run.services.qa.screenshots
    ? await screenshotsFor(run)
    : [];

  const url = previewUrl(run);

  if (!screenshots.length && !url) {
    return undefined;
  }

  return { report, screenshots, url };
}

function previewUrl(run: DeliveryRun) {
  const url = run.assignment.source.context?.previewUrl;

  return url ? String(url) : undefined;
}
