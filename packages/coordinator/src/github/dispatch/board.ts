import { cardFor, cardState } from "@kado/protocol";
import type { BoardState, DeliveryPolicy } from "@kado/protocol";
import type { Phase } from "../validation";
import { evaluate } from "../validation";
import type { PublishContext, PullRequest } from "../publisher";
import { blockCard } from "../blocked";
import type { DeliveryRun } from "./run";

/**
 * Where a card goes for this delivery, if anywhere. A finished attempt with
 * a PR goes where its validation phase says; nothing passed yet means the
 * card stays with the work.
 */
export const boardStateOf = (
  state: string,
  pullRequest?: Phase,
  policy?: Pick<DeliveryPolicy, "cards">,
): BoardState | undefined => {
  switch (state) {
    case "queued":
      return cardState(policy, "queued");
    case "running":
      return cardState(policy, "working");
    case "succeeded":
      return completedState(policy, pullRequest);
    case "failed":
      return cardState(policy, "stuck");
    default:
      return undefined;
  }
};

/**
 * An issue's work waits on a person: on a board with a blocked column,
 * the card goes there with the blocked label, so it stops holding a place
 * in the working column and people see it needs them. A PR's follow-up
 * leaves the card where it is.
 */
export async function block({ services, context, record }: DeliveryRun) {
  if (!blockable(context)) {
    return false;
  }

  return blockCard(services, context, record.taskId);
}

export async function unblock({
  services,
  context,
  record: { taskId },
}: DeliveryRun) {
  if (!blockable(context)) {
    return;
  }

  const label = await services.boards?.blockedLabel(context.issueNodeId);

  if (!label) {
    return;
  }

  await clearBlocked(services, taskId);
  await services.app
    .request(
      context.installationId,
      "DELETE",
      `/repos/${context.owner}/${context.repo}/issues/${context.issueNumber}/labels/${encodeURIComponent(label)}`,
      undefined,
      context.repo,
    )
    // Not there: nothing to take off.
    .catch(() => undefined);
}

function blockable(
  context: PublishContext,
): context is PublishContext & { issueNodeId: string } {
  return Boolean(
    context.issueNodeId &&
    context.issueNumber &&
    !context.followUp &&
    !context.pullNumber,
  );
}

function reviewReady(
  record: DeliveryRun["record"],
  pull: PullRequest | undefined,
  otherCount: number,
) {
  return (
    record.state === "succeeded" && (pull?.pushed || (!pull && otherCount > 0))
  );
}

async function nextState(
  { services, record, context }: DeliveryRun,
  pull: PullRequest | undefined,
  otherCount: number,
) {
  const policy = (await services.coordinator.getTask(record.taskId))?.workflow
    ?.policy;

  if (reviewReady(record, pull, otherCount)) {
    return cardState(policy, "review");
  }

  return boardStateOf(
    record.state,
    pull ? evaluate(context.checks, new Map()).phase : undefined,
    policy,
  );
}

export async function moveCard(
  run: DeliveryRun,
  pull: PullRequest | undefined,
  otherCount: number,
) {
  const { context, services } = run;
  const state = await nextState(run, pull, otherCount);

  if (!state || !context.issueNodeId) {
    return;
  }

  if (await blockFailed(run)) {
    return;
  }

  await services.boards?.move(context.issueNodeId, state, {
    owner: context.owner,
  });
  await unblock(run);
}

function completedState(
  policy?: Pick<DeliveryPolicy, "cards">,
  pullRequest?: Phase,
) {
  // Without a PR, a person verifies the result and closes the card.
  return pullRequest
    ? cardFor(policy, pullRequest)
    : cardState(policy, "testing");
}

async function clearBlocked(services: DeliveryRun["services"], taskId: string) {
  const task = await services.coordinator.getTask(taskId);

  if (task?.blockedAt) {
    await services.coordinator
      .noteBlocked(taskId, undefined)
      .catch(() => undefined);
  }
}

async function blockFailed(run: DeliveryRun) {
  return run.record.state === "failed" && (await block(run));
}
