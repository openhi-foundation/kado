import type { Intake } from "../context";
import type { IssueRequest } from "./request";
import { roleFromLabels } from "../../labels";
import { routeIssueRole } from "./routing";
import { figmaOwners } from "./memory";
import { figmaLinks } from "../../../figma";
import { issueImages } from "../../images";
import { earlier, history } from "./history";
import { requestedAgent } from "../requests";

async function issueRole(ctx: Intake, args: IssueRequest, labels: string[]) {
  const { repository } = args;
  // A role label (role:<name>) picks the role over the router; one that
  // needs no machine (PM) leaves the work in its default.
  const labelled = await labelledRole(ctx, repository.owner.login, labels);
  const roleName = labelled ?? args.role ?? (await routeIssueRole(ctx, args));

  return roleName
    ? ctx.coordinator?.roleFor(repository.owner.login, roleName)
    : undefined;
}

async function issueBoards(ctx: Intake, { issue, repository }: IssueRequest) {
  const boards =
    issue.node_id && ctx.boards
      ? await ctx.boards.boardsFor(issue.node_id)
      : [];

  const conventions = (
    await ctx.boards?.repositorySettings(repository.full_name)
  )?.settings;

  return { boards, conventions };
}

async function issueAttachments(ctx: Intake, args: IssueRequest) {
  const { repository, issue } = args;

  // The Figma frames it links to come first: they're the design.
  const frames = ctx.figma
    ? await ctx.figma.frameImages(
        await figmaOwners(ctx, repository.owner.login),
        figmaLinks(`${issue.body ?? ""}\n${args.comment ?? ""}`),
        (entry) => ctx.log(entry),
      )
    : [];

  return keepIssueImages(ctx, args, frames);
}

async function keepIssueImages(
  ctx: Intake,
  args: IssueRequest,
  frames: NonNullable<IssueRequest["images"]>,
) {
  const { repository, issue } = args;

  const attachments = ctx.coordinator
    ? await ctx.coordinator.keepImages(
        [
          ...frames,
          ...(args.images ?? []),
          ...(await issueImages(
            ctx.app,
            args.installationId,
            repository.full_name,
            issue.number,
          )),
        ],
        (entry) => ctx.log(entry),
      )
    : [];

  return attachments;
}

async function issueHistory(ctx: Intake, args: IssueRequest) {
  const { issue } = args;

  // Kado worked on this before: the new run starts from what happened.
  const prior =
    issue.node_id && ctx.coordinator
      ? await earlier(ctx, `github:${issue.node_id}`)
      : [];

  return { earlier: prior, history: await history(ctx, args) };
}

export async function issueDraft(ctx: Intake, args: IssueRequest) {
  const { issue } = args;
  const previous = await issueHistory(ctx, args);
  const labels = (issue.labels ?? []).map((l) => l.name);

  const role = await issueRole(ctx, args, labels);
  const comment = args.comment ?? "";
  const agent = requestedAgent(comment || (issue.body ?? ""), labels);

  const settings = await issueBoards(ctx, args);
  const attachments = await issueAttachments(ctx, args);

  return {
    args,
    ...previous,
    labels,
    role,
    comment,
    agent,
    ...settings,
    attachments,
  };
}

export type IssueDraft = Awaited<ReturnType<typeof issueDraft>>;

async function labelledRole(ctx: Intake, owner: string, labels: string[]) {
  return ctx.coordinator
    ? roleFromLabels(labels, await ctx.coordinator.labelPrefix(owner))
    : undefined;
}
