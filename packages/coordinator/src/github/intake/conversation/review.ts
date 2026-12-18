import type { IssueDelivery } from "../webhook";
import type { Intake } from "../context";
import { issueImages } from "../../images";
import { reviewTask } from "../../reviews";
import type { QaPlan } from "@kado/protocol";

type PullRequest = Omit<IssueDelivery, "issue"> & { number: number };

export async function taskImages(
  ctx: Intake,
  { installationId, repository, number }: PullRequest,
) {
  return ctx.store.keepImages(
    await issueImages(ctx.app, installationId, repository.full_name, number),
    (entry) => ctx.log(entry),
  );
}

async function reviewImages(ctx: Intake, args: PullRequest) {
  return ctx.coordinator
    ? { attachments: await taskImages(ctx, args) }
    : undefined;
}

export async function review(ctx: Intake, args: PullRequest) {
  const {
    installationId,
    repository,
    number,
    deliveryId,
    requestedBy: by,
  } = args;

  if (by === ctx.app.botLogin) {
    return undefined;
  }

  if (!(await ctx.handlers.isMember(args, by))) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "review asked by a non-member",
      sender: by,
      repository: repository.full_name,
    });

    return undefined;
  }

  return reviewTask({
    get: <T>(path: string) =>
      ctx.app.request<T>(
        installationId,
        "GET",
        `/repos/${repository.full_name}${path}`,
        undefined,
        repository.name,
      ),
    installationId,
    owner: repository.owner.login,
    repo: repository.name,
    number,
    requestedBy: by,
    deliveryId,

    ...(await reviewImages(ctx, args)),
  });
}

export async function qaFor(ctx: Intake, args: PullRequest, plan?: QaPlan) {
  const {
    installationId,
    repository,
    number,
    deliveryId,
    requestedBy: by,
  } = args;

  if (!ctx.qa || by === ctx.app.botLogin) {
    return undefined;
  }

  if (!(await ctx.handlers.isMember(args, by))) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "QA asked by a non-member",
      sender: by,
      repository: repository.full_name,
    });

    return undefined;
  }

  return ctx.qa.task({
    owner: repository.owner.login,
    repo: repository.name,
    number,
    requestedBy: by,
    deliveryId,
    installationId,
    ...(plan && { plan }),

    ...(await reviewImages(ctx, args)),
  });
}
