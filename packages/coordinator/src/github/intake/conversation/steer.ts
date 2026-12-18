import type { Coordinator } from "../../../coordinator";
import type { Intake } from "../context";
import type { IssueEvent } from "../events/issue-event";
import { withoutMention } from "../requests";
import { postComment } from "../membership";

type OpenTask = NonNullable<Awaited<ReturnType<Coordinator["openTask"]>>>;

function statusText(state: OpenTask["active"]["state"]) {
  return state === "queued"
    ? "this run is queued, waiting for a worker to pick it up."
    : state === "waiting_for_input"
      ? "this run is waiting on an answer."
      : state === "reconciliation_required"
        ? "this run needs reconciling before it can go on."
        : "I'm working on this now.";
}

function steerReply(
  login: string,
  state: OpenTask["active"]["state"],
  how: Awaited<ReturnType<Coordinator["steer"]>> | undefined,
) {
  return how === "live"
    ? state === "queued"
      ? `@${login} passed on. The agent gets it when the run starts, or it goes onto the PR as feedback if that agent can't take messages.`
      : `@${login} passed on. The agent gets it at its next step.`
    : how === "queued"
      ? `@${login} noted. I've kept it as feedback for the PR this run opens.`
      : `@${login} noted. That run has finished, so mention me again to start another.`;
}

export async function steerOpen(
  ctx: Intake,
  event: IssueEvent,
  { open, trigger }: { open: OpenTask; trigger: string },
) {
  const { repository, issue } = event;
  ctx.log({
    msg: "kado.github_ignored",
    reason: "issue already has a task",
    repository: repository.full_name,
    issue: issue.number,
  });

  if (trigger === "mentioned") {
    await sendSteering(ctx, event, open);
  }
}

async function sendSteering(ctx: Intake, event: IssueEvent, open: OpenTask) {
  const { body, requestedBy: login } = event;

  if (!body.comment) {
    return;
  }

  const steering = withoutMention(
    body.comment.body,
    ctx.app.accountLogin,
  ).trim();

  const state = open.active.state;

  const how = steering
    ? await ctx.store.steer(open.active.assignmentId, {
        id: `github:${body.comment.id}`,
        author: login,
        body: steering,
      })
    : undefined;

  // A redelivered webhook says it once.
  if (
    !(await ctx.store.claimEvent(
      "steer-reply",
      `${event.deliveryId}:${body.comment.id}`,
    ))
  ) {
    return undefined;
  }

  await postComment(
    ctx,
    event,
    !steering
      ? `@${login} ${statusText(state)} Say what you'd like changed and I'll pass it on.`
      : steerReply(login, state, how),
  );
}
