import type { PostedScreenshot } from "../../screenshots";
import type { DeliveryRun, DeliveryServices, ScreenshotArgs } from "./run";
import { publishScreenshots } from "../../screenshots";
import { commentOn } from "./comments";

/**
 * The screenshots a build run took with the browser, as one comment on its
 * PR, once. A run the coordinator didn't give the browser has none: the
 * coordinator keeps only a browser run's uploads.
 */
export async function commentScreenshots(
  services: DeliveryServices,
  [context, assignment, attempt, pullNumber]: ScreenshotArgs,
) {
  if (!services.qa.screenshots || !uploadsOf(attempt).length) {
    return;
  }

  if (
    !(await services.coordinator.claimEvent("shots", assignment.assignmentId))
  ) {
    return;
  }

  const shots = (
    await screenshotsFor({ services, assignment, attempt })
  ).filter((s) => s.url);

  await postShots({ services, context }, pullNumber, shots);
}

function uploadsOf(attempt: DeliveryRun["attempt"]) {
  return attempt?.screenshots ?? [];
}

async function postShots(
  destination: Pick<DeliveryRun, "services" | "context">,
  pullNumber: number,
  shots: PostedScreenshot[],
) {
  if (shots.length) {
    await commentOn(destination, pullNumber, screenshotBody(shots)).catch(
      () => undefined,
    );
  }
}

function screenshotBody(shots: ReadonlyArray<PostedScreenshot>) {
  return [
    "**Screenshots from the browser**",
    "",
    ...shots.flatMap((s) => [
      `![${(s.caption ?? s.name).replaceAll(/[[\]]/g, "")}](${s.url})`,
      "",
    ]),
  ].join("\n");
}

export async function screenshotsFor({
  services,
  assignment,
  attempt,
}: Pick<DeliveryRun, "services" | "assignment" | "attempt">) {
  const screenshots = uploadsOf(attempt);

  if (!screenshots.length) {
    return [];
  }

  return publishScreenshots({
    artifacts: services.artifacts,
    host: services.qa.screenshots,
    assignmentId: assignment.assignmentId,
    screenshots,
  });
}
