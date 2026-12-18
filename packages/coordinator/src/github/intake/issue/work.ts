import type { Intake } from "../context";
import type { WorkRequest } from "./request";
import type { Repository, Issue } from "../webhook";
import { resolveDependencyWait } from "./dependencies";
import { issueTask } from "./task";

async function loadIssue(ctx: Intake, args: WorkRequest) {
  const [owner, repo] = args.repository.split("/");
  const installationId = await ctx.app.installationFor(owner);

  const get = <T>(path: string) =>
    ctx.app.request<T>(
      installationId,
      "GET",
      `/repos/${args.repository}${path}`,
      undefined,
      repo,
    );

  const [repository, issue] = await Promise.all([
    get<Repository>(""),
    get<Issue>(`/issues/${args.number}`),
  ]);

  return { repository, issue, installationId };
}

function workOptions(args: WorkRequest) {
  return {
    ...(args.images && { images: args.images }),
    ...(args.onto && { onto: args.onto }),
    ...(args.role && { role: args.role }),
  };
}

/**
 * Start work on an issue for a person who asked Kado directly, such as
 * with start_work from Slack: the same task an assignment makes, created
 * now rather than from the webhook, which comes from Kado itself. Held
 * like any other while its card isn't ready.
 */
export async function workOnIssue(
  ctx: Intake,
  args: WorkRequest,
): Promise<
  | { taskId: string }
  | { held: true }
  | { workflow: true }
  | { waitingOn: ReadonlyArray<string>; taskId: string }
> {
  const { repository, issue, installationId } = await loadIssue(ctx, args);

  const waited = issue.node_id
    ? await resolveDependencyWait(ctx, {
        conversation: `github:${issue.node_id}`,
        by: args.requestedBy,
        override: args.overrideDependencies === true,
      })
    : undefined;

  if (waited) {
    return waited.kind === "waiting"
      ? { waitingOn: waited.on, taskId: waited.taskId }
      : { taskId: waited.taskId };
  }

  const task = await issueTask(ctx, {
    // Asking again while it runs is caught by the issue's open task.
    deliveryId: `start:${args.repository}#${args.number}:${ctx.now()}`,
    installationId,
    repository,
    issue,
    requestedBy: args.requestedBy,
    trigger: "assigned",
    ...workOptions(args),
  });

  return createWork(ctx, task);
}

async function createWork(
  ctx: Intake,
  task: Awaited<ReturnType<Intake["api"]["issueTask"]>>,
): ReturnType<typeof workOnIssue> {
  if (!task) {
    return { held: true };
  }

  if (await ctx.api.claim(task)) {
    return { workflow: true };
  }

  const { taskId } = await ctx.store.createTask(task);

  return { taskId };
}
