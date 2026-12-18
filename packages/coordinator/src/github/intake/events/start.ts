import type { Intake } from "../context";
import type { IssueEvent } from "./issue-event";
import type { Route } from "../../../models/router";
import { route } from "../../../models/router";
import { withoutMention } from "../requests";
import { rolesOf } from "../issue/routing";
import { postComment } from "../membership";
import { sameIgnoreCase } from "../../../substrate/utils/strings";
import { turn } from "../conversation/turn";
import { requestWork } from "./request-work";
import { ensureStartLabel } from "../labels";

async function mentionRoute(
  ctx: Intake,
  { issue, repository }: IssueEvent,
  text: string,
): Promise<Route | undefined> {
  if (!ctx.talk || !ctx.coordinator) {
    return undefined;
  }

  const owner = repository.owner.login;

  return issue.pull_request || issue.state === "closed"
    ? { intent: "talk", tier: "medium", machine: true }
    : route(
        await ctx.talk.router({ org: owner, purpose: "routing" }),
        withoutMention(text, ctx.app.accountLogin)
          .replaceAll(/\s+/g, " ")
          .trim(),
        { roles: await rolesOf(ctx, owner) },
      );
}

async function closedIssue(ctx: Intake, event: IssueEvent) {
  const { issue, requestedBy } = event;
  await postComment(
    ctx,
    event,
    (issue.assignees ?? []).some((a) =>
      sameIgnoreCase(a.login, ctx.app.accountLogin),
    )
      ? `@${requestedBy} this issue is closed. Reopen it if there's more to do: I'm still assigned, so I'll start again when it's reopened.`
      : `@${requestedBy} this issue is closed. Reopen it if there's more to do, and mention me again.`,
  );
}

async function mention(
  ctx: Intake,
  event: IssueEvent,
  comment: { id?: number; body: string },
) {
  const routed = await mentionRoute(ctx, event, comment.body);

  if (routed && routed.intent !== "work") {
    return turn(ctx, event, { comment, routed });
  }

  return mentionWork(ctx, event, { comment, role: routed?.role });
}

async function mentionWork(
  ctx: Intake,
  event: IssueEvent,
  { comment, role }: { comment: { body: string }; role?: string },
) {
  if (event.issue.pull_request) {
    return undefined;
  }

  if (event.issue.state === "closed") {
    await closedIssue(ctx, event);

    return undefined;
  }

  return requestWork(ctx, event, {
    trigger: "mentioned",
    comment: comment.body,
    role,
  });
}

export async function startIssue(
  ctx: Intake,
  event: IssueEvent,
  trigger: string,
) {
  const { repository, requestedBy, body, issue } = event;
  const said = body.comment ?? { body: issue.body ?? "" };

  if (!(await ctx.handlers.isMember(event, requestedBy))) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "sender is not a member",
      sender: requestedBy,
      repository: repository.full_name,
    });

    return undefined;
  }

  await ensureStartLabel(ctx, event, event.startLabel);

  return trigger === "mentioned"
    ? mention(ctx, event, said)
    : requestWork(ctx, event, { trigger, comment: "" });
}
