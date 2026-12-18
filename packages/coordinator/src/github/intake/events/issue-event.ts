import { changedRequest, issueTrigger, createdComment } from "./triggers";
import type {
  IssueDelivery,
  Repository,
  User,
  WebhookPayload,
  WireGitHubEnvelopePayload,
} from "../webhook";
import { startLabel as loadStartLabel, asked } from "../labels";
import type { Intake } from "../context";

import { reroute } from "./reroute";
import { onComment, learnHelper } from "./comment-event";
import { startIssue } from "./start";
import { dropHold } from "../gates/holds";

export interface IssueEvent extends IssueDelivery, WireGitHubEnvelopePayload {
  startLabel: string;
}

function served(ctx: Intake, repository: Repository) {
  const owner = repository.owner.login;

  if (!ctx.app.serves(owner)) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "installation owner is not served",
      owner,
    });

    return false;
  }

  if (ctx.app.servesRepository(owner, repository.name)) {
    return true;
  }

  ctx.log({
    msg: "kado.github_ignored",
    reason: "repository is skipped",
    repository: `${owner}/${repository.name}`,
  });

  return false;
}

function canReroute(ctx: Intake, { event, issue }: IssueEvent) {
  return (
    (event === "issue_comment" || event === "issues") &&
    !issue.pull_request &&
    issue.node_id &&
    ctx.coordinator
  );
}

async function issueAction(ctx: Intake, delivery: IssueEvent) {
  if (canReroute(ctx, delivery)) {
    const task = await reroute(ctx, delivery);

    if (task) {
      return task === true ? undefined : task;
    }
  }

  return handleRequest(ctx, delivery);
}

async function handleRequest(ctx: Intake, delivery: IssueEvent) {
  const { event, body } = delivery;

  if (createdComment(delivery) && body.comment) {
    return onComment(ctx, delivery, body.comment);
  }

  if (event !== "issues") {
    return undefined;
  }

  const trigger = issueTrigger(ctx, delivery);

  return trigger ? startIssue(ctx, delivery, trigger) : undefined;
}

async function handleIssue(ctx: Intake, delivery: IssueEvent, sender: User) {
  const { issue, startLabel } = delivery;

  if (issue.node_id && removedRequest(ctx, delivery)) {
    if (!asked(ctx, issue, startLabel)) {
      await dropHold(ctx, issue.node_id, "assigned");
    }

    return undefined;
  }

  if (botSender(ctx, sender)) {
    return undefined;
  }

  await learnHelper(ctx, delivery);

  return issueAction(ctx, delivery);
}

function botSender(ctx: Intake, sender: User) {
  return sender.type === "Bot" || sender.login === ctx.app.botLogin;
}

function issueSender({
  repository,
  installation,
  sender,
  issue,
}: WebhookPayload) {
  if (!repository || !installation || !sender || !issue) {
    return undefined;
  }

  return { repository, installationId: installation.id, sender, issue };
}

export async function onIssue(
  ctx: Intake,
  payload: WireGitHubEnvelopePayload,
  deliveryId: string,
) {
  const details = issueSender(payload.body);

  if (!details || !served(ctx, details.repository)) {
    return undefined;
  }

  const { sender, ...issue } = details;

  const label =
    payload.event === "issues"
      ? await loadStartLabel(ctx, issue.repository.owner.login)
      : "kado";

  return handleIssue(
    ctx,
    {
      ...payload,
      ...issue,
      deliveryId,
      requestedBy: sender.login,
      startLabel: label,
    },
    sender,
  );
}

function removedRequest(ctx: Intake, delivery: IssueEvent) {
  return delivery.event === "issues" && changedRequest(ctx, delivery, true);
}
