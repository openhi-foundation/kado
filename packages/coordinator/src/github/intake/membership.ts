import type { Intake } from "./context";
import type { IssueDelivery } from "./webhook";
import { membership } from "../members";
import type { TaskRecord } from "../../coordinator";
import { errorMessage } from "../../substrate/utils/strings";

export async function isMember(
  ctx: Intake,
  {
    installationId,
    repository,
  }: Pick<IssueDelivery, "installationId" | "repository">,
  login: string,
): Promise<boolean> {
  if (repository.owner.type === "Organization") {
    const status = await ctx.app.status(
      installationId,
      "GET",
      `/orgs/${repository.owner.login}/members/${encodeURIComponent(login)}`,
    );

    return membership(
      status,
      `whether ${login} is a member of ${repository.owner.login}`,
    );
  }

  if (login.toLowerCase() === repository.owner.login.toLowerCase()) {
    return true;
  }

  const status = await ctx.app.status(
    installationId,
    "GET",
    `/repos/${repository.full_name}/collaborators/${encodeURIComponent(login)}`,
    repository.name,
  );

  return membership(
    status,
    `whether ${login} is a collaborator on ${repository.full_name}`,
  );
}

/** The task behind one of Kado's PRs. */
export async function taskOfPull(
  ctx: Intake,
  repository: string,
  number: number,
) {
  const pr = await ctx.coordinator?.getPullRequest(repository, number);

  return pr ? ctx.store.getTask(pr.taskId) : undefined;
}

/** Stop a task's running work. Returns whether anything was running. */
export async function cancelTask(
  ctx: Intake,
  task: TaskRecord | undefined,
  by: string,
): Promise<boolean> {
  if (!ctx.coordinator || !task) {
    return false;
  }

  const active = await ctx.coordinator.activeAssignment(task);

  if (!active) {
    return false;
  }

  await ctx.coordinator.requestCancel(active.assignmentId);
  ctx.log({
    msg: "kado.canceled",
    assignmentId: active.assignmentId,
    by,
  });

  return true;
}

export async function postComment(
  ctx: Intake,
  { installationId, repository, issue: { number } }: IssueDelivery,
  body: string,
) {
  await ctx.app
    .request(
      installationId,
      "POST",
      `/repos/${repository.full_name}/issues/${number}/comments`,
      { body },
      repository.name,
    )
    .catch((error: unknown) =>
      ctx.log({
        msg: "kado.github_comment_failed",
        error: errorMessage(error),
      }),
    );
}
