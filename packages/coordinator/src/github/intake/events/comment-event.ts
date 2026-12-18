import { createdComment } from "./triggers";
import { feedback } from "../conversation/feedback";
import type { Intake } from "../context";
import type { IssueEvent } from "./issue-event";
import { isKado } from "../../members";
import { HELP_LABEL } from "../../fixes";
import { unlessUnsupported } from "../../../memory-provider";
import type { PostedComment } from "../webhook";
import { route } from "../../../models/router";
import { withoutMention, mentions } from "../requests";
import { turn } from "../conversation/turn";
import { handleCommand, heldCommand } from "../conversation/commands";
import { REVIEW } from "../../reviews";
import { review, qaFor } from "../conversation/review";
import { QA, qaPlanOf } from "../../qa";
import { startIssue } from "./start";

function isHelper(ctx: Intake, delivery: IssueEvent) {
  const { requestedBy, issue } = delivery;

  return (
    createdComment(delivery) &&
    !isKado(ctx.app, requestedBy) &&
    (issue.labels ?? []).some((l) => l.name === HELP_LABEL)
  );
}

export async function learnHelper(ctx: Intake, event: IssueEvent) {
  const { memory } = ctx;

  if (
    !memory ||
    !isHelper(ctx, event) ||
    !(await ctx.handlers.isMember(event, event.requestedBy))
  ) {
    return;
  }

  const { repository, requestedBy, issue, body } = event;
  await unlessUnsupported(
    () =>
      memory.learn(repository.owner.login, {
        kind: "person",
        role: "helper",
        repository: repository.name,
        subject: requestedBy,
        ref: `${repository.full_name}#${issue.number}`,
        link: body.comment?.html_url ?? issue.html_url,
      }),
    false,
  );
}

async function pullTalk(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  if (!event.issue.pull_request || !ctx.talk || !ctx.coordinator) {
    return false;
  }

  return activePullTalk(ctx, event, comment);
}

async function activePullTalk(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  const pr = await ctx.store.getPullRequest(
    event.repository.full_name,
    event.issue.number,
  );

  if (!pr || pr.done || pr.followUp?.waiting) {
    return false;
  }

  return routePull(ctx, event, comment);
}

async function routePull(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  if (!ctx.talk || !(await ctx.handlers.isMember(event, event.requestedBy))) {
    return false;
  }

  const routed = await route(
    await ctx.talk.router({
      org: event.repository.owner.login,
      purpose: "routing",
    }),
    withoutMention(comment.body, ctx.app.accountLogin).trim(),
  );

  return routed.intent === "work"
    ? false
    : turn(ctx, event, { comment, routed });
}

async function commands(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  if (ctx.coordinator && (await handleCommand(ctx, event, comment))) {
    return undefined;
  }

  const text = withoutMention(comment.body, ctx.app.accountLogin);

  if (await heldCommand(ctx, event, text)) {
    return undefined;
  }

  return pullCommands(ctx, event, { comment, text });
}

function pullCommands(
  ctx: Intake,
  event: IssueEvent,
  { comment, text }: { comment: PostedComment; text: string },
) {
  const request = { ...event, number: event.issue.number };

  if (event.issue.pull_request && REVIEW.test(text)) {
    return review(ctx, request);
  }

  if (ctx.qa && QA.test(text)) {
    return qaFor(ctx, request, qaPlanOf(text));
  }

  return pullTalk(ctx, event, comment);
}

export async function onComment(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  const mentioned = mentions(comment.body, ctx.app.accountLogin);

  if (mentioned) {
    const handled = await commands(ctx, event, comment);

    if (handled !== false) {
      return handled;
    }
  }

  if (await feedback(ctx, event, comment)) {
    return undefined;
  }

  return mentioned ? startIssue(ctx, event, "mentioned") : undefined;
}
