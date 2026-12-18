import { isTerminal } from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { TaskRecord } from "../../coordinator";
import type { AssistantContext, Tool } from "../assistant";
import { Refused } from "../assistant";
import { parseRef } from "../github";

import type { CheckinInput, CheckinServices } from "./input";
import { str, object } from "./input";
import { followed } from "./access";

export const retryWork = (services: CheckinServices): Tool => ({
  spec: {
    name: "retry_work",
    description:
      "Restart Kado's own work that stalled: an issue whose run failed or vanished with no PR, or a PR whose feedback is waiting. Not for work that's running or waiting on a person's answer.",
    inputSchema: object(
      {
        item: str("owner/repo#number"),
        why: str("what went wrong, in a sentence"),
      },
      ["item", "why"],
    ),
  },
  run: run.bind(null, services),
});

type IssueRetry = { task: TaskRecord; ref: string; nodeId: string };

const checkRetry = async (
  { coordinator, MAX_RETRIES }: CheckinServices,
  { task, ref, nodeId }: IssueRetry,
) => {
  ensureNotWaiting(task, ref);
  const open = await coordinator.openTask(`github:${nodeId}`);

  if (open) {
    throw new Refused(`${ref} is already running`);
  }

  const retries = (await coordinator.checkins.getItem(ref)).actions.filter(
    (a) => a.action === "retry",
  ).length;

  if (retries >= MAX_RETRIES) {
    throw new Refused(
      `Kado already restarted ${ref} ${retries} times; ask a person to look`,
    );
  }
};

const retryIssue = async (
  services: CheckinServices,
  issue: IssueRetry,
  input: CheckinInput,
) => {
  await checkRetry(services, issue);
  const { coordinator } = services;
  const { task, ref } = issue;
  const first = await coordinator.getAssignment(task.assignmentIds[0]);

  if (!first) {
    throw new Refused(`Kado can't find how ${ref} started`);
  }

  await coordinator.addAssignment(task.taskId, {
    source: {
      ...first.source,
      deliveryId: `retry:${ref}@${task.assignmentIds.length}`,
    },
    title: first.title,
    instructions: first.instructions,
    baseRef: first.baseRef,
  });
  await coordinator.checkins.noteAction(ref, "retry", String(input.why));

  return { retried: ref };
};

const retryTarget = async (
  services: CheckinServices,
  c: AssistantContext,
  ref: string,
) => {
  const { github, coordinator } = services;
  const parsed = parseRef(ref);
  github.visibleOwner(c.owners, parsed.owner);

  // Kado's PRs are off the board (their issues are on it).
  const pr = await coordinator.getPullRequest(
    `${parsed.owner}/${parsed.repo}`,
    parsed.number,
  );

  if (pr) {
    return { pull: pr, label: ref };
  }

  return issueTarget(services, c, ref);
};

const issueTarget = async (
  services: CheckinServices,
  c: AssistantContext,
  ref: string,
) => {
  const { coordinator } = services;
  const item = await followed(services, c, ref);

  const task = await coordinator.taskForConversation(`github:${item.nodeId}`);

  if (!task) {
    throw new Refused(`Kado has no work on ${ref}`);
  }

  // The issue already has an open PR: the work lives there. Starting
  // the issue over would open a second PR and lose the review on it.
  const pull = (await coordinator.listPullRequests()).find(
    (p) => p.taskId === task.taskId,
  );

  if (pull) {
    return { pull, label: `${pull.repository}#${pull.number}` };
  }

  return { task, ref, nodeId: item.nodeId };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { coordinator, now } = services;
  const ref = String(input.item);
  const target = await retryTarget(services, c, ref);

  if (!target.pull) {
    return retryIssue(services, target, input);
  }

  const { pull: open, label } = target;

  if (!open.followUp?.pending.length) {
    throw new Refused(
      `${label} has no feedback waiting; nudge its reviewers instead`,
    );
  }

  await coordinator.changeFollowUp(open.repository, open.number, (f) =>
    f ? { ...f, dueAt: now().toISOString() } : undefined,
  );
  await coordinator.checkins.noteAction(ref, "retry", String(input.why));

  return {
    retried: label,
    next: "Its feedback starts within a minute.",
  };
};

const ensureNotWaiting = (task: TaskRecord, ref: string) => {
  if (task.waiting) {
    throw new Refused(
      task.waiting.on?.length
        ? `${ref} is waiting on ${task.waiting.on.join(", ")} to land`
        : `${ref} is waiting on a person's answer`,
    );
  }
};

export const retryFacts = ({
  updatedAt,
  state,
  source: { deliveryId },
}: AssignmentRecord) => ({
  updatedAt,
  finished: isTerminal(state),
  retry: deliveryId?.startsWith("retry:") ?? false,
});
