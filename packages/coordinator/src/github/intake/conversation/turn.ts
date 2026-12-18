import type { Route } from "../../../models/router";
import type { Intake } from "../context";
import type { IssueDelivery } from "../webhook";
import { taskOfPull } from "../membership";
import { linkedWorkspace } from "../issue/memory";
import type { TaskRecord, CreateTaskInput } from "../../../coordinator";
import type { AssistantContext } from "../../../assistant/assistant";
import { seen, talkHistory } from "./talk-history";
import { taskImages } from "./review";

export interface TurnInput {
  comment: { id?: number; body: string };
  routed: Route;
}

async function aboutTask(ctx: Intake, { repository, issue }: IssueDelivery) {
  const about = issue.pull_request
    ? await taskOfPull(ctx, repository.full_name, issue.number)
    : issue.node_id
      ? await ctx.store.taskForConversation(`github:${issue.node_id}`)
      : undefined;

  return about;
}

function turnLocation(
  { repository, issue, requestedBy: login }: IssueDelivery,
  workspace: Awaited<ReturnType<typeof linkedWorkspace>>,
  about?: TaskRecord,
) {
  const owner = repository.owner.login;

  const where: Omit<AssistantContext, "post"> = {
    team: workspace?.team ?? "",
    channel: "",
    threadTs: "github",
    user: "",
    userName: login,
    login,
    owners: workspaceOwners(workspace, owner),
    workspaceName: workspace?.name,
    surface: "github",
    where: `${repository.full_name}#${issue.number}`,
    ...(about && { taskId: about.taskId }),
  };

  return where;
}

function turnSource(
  {
    deliveryId,
    installationId,
    repository,
    issue,
    requestedBy: login,
  }: IssueDelivery,
  about?: TaskRecord,
): CreateTaskInput["source"] {
  const owner = repository.owner.login;

  return {
    kind: "github",
    deliveryId,
    link: issue.html_url,
    context: {
      installationId,
      owner,
      repo: repository.name,
      issueNumber: issue.number,
      // No issueNodeId: a conversation must not take over the issue's
      // pointer to its work.
      defaultBranch: repository.default_branch,
      requestedBy: login,
      surface: "github",
      ...(about && { aboutTask: about.taskId }),
    },
  };
}

export async function turn(
  ctx: Intake,
  event: IssueDelivery,
  { comment, routed }: TurnInput,
): Promise<CreateTaskInput | undefined> {
  const { repository, issue, requestedBy: login } = event;
  const workspace = await linkedWorkspace(ctx, repository.owner.login);

  const runtime = await ctx.store.runtimeFor([
    repository.owner.login.toLowerCase(),
  ]);

  if (!runtime) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "no machines to talk on",
      repository: repository.full_name,
    });

    return undefined;
  }

  const details = await turnDetails(ctx, event, comment);
  const { history, attachments, about } = details;

  const where = turnLocation(event, workspace, about);

  if (!ctx.talk) {
    throw new TypeError("missing GitHub talk router");
  }

  return {
    kind: "converse",
    source: turnSource(event, about),
    title: `Reply on ${repository.full_name}#${issue.number}`,
    instructions: await ctx.talk.instructions(
      where,
      history,
      `@${login}: ${comment.body}`,
    ),
    // On the organization's own machines, like a Slack turn.
    repository: `${runtime.owner}/_conversation`,
    tier: routed.tier,
    ...(routed.model && { model: routed.model }),
    ...(attachments.length && { attachments }),
  };
}

function workspaceOwners(
  workspace: Awaited<ReturnType<typeof linkedWorkspace>>,
  owner: string,
) {
  return workspace?.owners ?? [owner.toLowerCase()];
}

async function turnDetails(
  ctx: Intake,
  event: IssueDelivery,
  comment: TurnInput["comment"],
) {
  const { issue } = event;
  await seen(ctx, event, comment);
  const history = await talkHistory(ctx, event);
  const attachments = await taskImages(ctx, { ...event, number: issue.number });
  const about = await aboutTask(ctx, event);

  return { history, attachments, about };
}
