import type { AttemptRecord } from "../../coordinator";
import type { GitHubPublisher, PullRequest } from "../publisher";
import type { DeliveryRun, DeliveryServices } from "./run";

type WorkspaceRun = Pick<
  DeliveryRun,
  "context" | "assignment" | "attempt" | "record"
>;

type WorkspaceServices = Pick<DeliveryServices, "coordinator" | "publisher"> &
  Partial<Pick<DeliveryServices, "commentScreenshots">>;

export type WorkspacePulls = Awaited<
  ReturnType<GitHubPublisher["publishWorkspace"]>
>;

async function publishPrimary(
  { context, assignment, record }: WorkspaceRun,
  services: WorkspaceServices,
  attempt: AttemptRecord,
) {
  const pullRequest = await services.publisher.publish(
    context,
    assignment,
    attempt,
  );

  if (pullRequest && record.state === "succeeded") {
    await services.commentScreenshots?.(
      context,
      assignment,
      attempt,
      pullRequest.number,
    );
  }

  return pullRequest;
}

async function publishOthers(
  { context, assignment, attempt }: WorkspaceRun,
  services: WorkspaceServices,
  pullRequest?: PullRequest,
) {
  if (!attempt?.workspaceChanges?.length) {
    return [];
  }

  const others = await services.publisher.publishWorkspace(
    context,
    assignment,
    attempt,
  );

  await services.coordinator.addWorkspacePullRequests(
    assignment.taskId,
    others.map((o) => o.url),
  );
  await services.publisher.linkSiblings([
    ...(pullRequest
      ? [
          {
            ref: `${context.owner}/${context.repo}#${pullRequest.number}`,
            url: pullRequest.html_url,
            installationId: context.installationId,
          },
        ]
      : []),
    ...others,
  ]);

  return others;
}

function steeringTarget(
  { context }: WorkspaceRun,
  pullRequest: PullRequest | undefined,
  others: WorkspacePulls,
) {
  const first = others[0]?.ref.match(/^(.+)#(\d+)$/);

  return pullRequest
    ? {
        repository: `${context.owner}/${context.repo}`,
        number: pullRequest.number,
      }
    : first
      ? { repository: first[1], number: Number(first[2]) }
      : undefined;
}

export async function publishChanges(
  run: WorkspaceRun,
  services: WorkspaceServices,
) {
  const { context, assignment, attempt, record } = run;
  let pullRequest: PullRequest | undefined;
  let others: WorkspacePulls = [];

  // Canceled runs settle steering but never publish partial changes.
  if (record.state !== "canceled") {
    if (attempt?.changesRef) {
      pullRequest = await publishPrimary(run, services, attempt);
    }

    others = await publishOthers(run, services, pullRequest);
  }

  const unapplied = await services.publisher.settleSteering(
    context,
    assignment,
    attempt,
    steeringTarget(run, pullRequest, others),
  );

  return { pullRequest, others, unapplied };
}
