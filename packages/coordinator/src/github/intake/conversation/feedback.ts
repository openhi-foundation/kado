import type { Intake } from "../context";
import type { IssueEvent } from "../events/issue-event";
import type { PostedComment } from "../webhook";

async function issuePull(ctx: Intake, { issue, repository }: IssueEvent) {
  const task = await ctx.coordinator?.taskForConversation(
    `github:${issue.node_id}`,
  );

  if (!task?.pullRequestNumber) {
    return undefined;
  }

  const pr = await ctx.store.getPullRequest(
    repository.full_name,
    task.pullRequestNumber,
  );

  return openPull(pr) ? task.pullRequestNumber : undefined;
}

function sendFeedback(
  ctx: Intake,
  { installationId, repository, requestedBy, issue }: IssueEvent,
  { comment, number }: { comment: PostedComment; number: number },
) {
  const url =
    issue.pull_request || comment.html_url
      ? { url: comment.html_url }
      : undefined;

  return ctx.pulls?.followUps.onFeedback(
    repository.full_name,
    number,
    installationId,
    {
      id: `comment:${comment.id}`,
      kind: "comment",
      author: requestedBy,
      body: comment.body,
      ...url,
      at: comment.created_at ?? new Date().toISOString(),
    },
  );
}

async function issueFeedback(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  if (!ctx.pulls) {
    return false;
  }

  const number = await issuePull(ctx, event);

  return number ? sendFeedback(ctx, event, { comment, number }) : false;
}

export async function feedback(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  const { issue, installationId, repository, requestedBy } = event;

  if (issue.pull_request) {
    return sendFeedback(ctx, event, { comment, number: issue.number });
  }

  if (!issue.node_id) {
    return false;
  }

  if (
    ctx.coordinator &&
    (await ctx.handlers.answered({
      installationId,
      repository,
      conversation: `github:${issue.node_id}`,
      sender: requestedBy,
      text: comment.body,
    }))
  ) {
    return true;
  }

  return issueFeedback(ctx, event, comment);
}

function openPull(pr: Awaited<ReturnType<Intake["store"]["getPullRequest"]>>) {
  return pr && !pr.done;
}
