import { roleFromLabels } from "../../labels";
import type { Intake } from "../context";
import type { WebhookPayload } from "../webhook";
import type { IssueEvent } from "./issue-event";
import { asked } from "../labels";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { mentions, rerunRole } from "../requests";

export function changedRequest(
  ctx: Intake,
  { body, startLabel }: IssueEvent,
  removed: boolean,
) {
  if (body.action === (removed ? "unassigned" : "assigned")) {
    return (
      body.assignee?.login.toLowerCase() === ctx.app.accountLogin.toLowerCase()
    );
  }

  return labelChange(body, startLabel, removed);
}

function labelChange(
  body: WebhookPayload,
  startLabel: string,
  removed: boolean,
) {
  return (
    body.action === (removed ? "unlabeled" : "labeled") &&
    body.label &&
    sameIgnoreCase(body.label.name, startLabel)
  );
}

function openingMention(ctx: Intake, { issue, body, startLabel }: IssueEvent) {
  return (
    body.action === "opened" &&
    !issue.pull_request &&
    issue.body &&
    mentions(issue.body, ctx.app.accountLogin) &&
    !asked(ctx, issue, startLabel)
  );
}

export function issueTrigger(ctx: Intake, delivery: IssueEvent) {
  if (changedRequest(ctx, delivery, false)) {
    return "assigned";
  }

  if (
    delivery.body.action === "reopened" &&
    asked(ctx, delivery.issue, delivery.startLabel)
  ) {
    return "assigned";
  }

  return openingMention(ctx, delivery) ? "mentioned" : undefined;
}

export function createdComment({ event, body }: IssueEvent) {
  return event === "issue_comment" && body.action === "created";
}

export function rerouteTrigger(delivery: IssueEvent) {
  const { event, body } = delivery;

  if (createdComment(delivery)) {
    return { comment: body.comment };
  }

  if (event === "issues" && body.action === "labeled") {
    return { label: body.label?.name };
  }

  return {};
}

export function askedRole(
  ctx: Intake,
  said: ReturnType<typeof rerouteTrigger>,
  prefix: string,
) {
  return said.comment
    ? mentions(said.comment.body, ctx.app.accountLogin)
      ? rerunRole(said.comment.body, ctx.app.accountLogin)
      : undefined
    : said.label
      ? roleFromLabels([said.label], prefix)
      : undefined;
}
