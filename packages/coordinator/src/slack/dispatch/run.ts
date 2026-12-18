import { threadOf } from "../replies";
import { isTerminal } from "@kado/protocol";
import type { Coordinator, OutboxRecord, TaskRecord } from "../../coordinator";
import type { SlackReplies } from "../replies";
import type { GitHubApp } from "../../github/app";
import type { GitHubPublisher } from "../../github/publisher";
import { publishContextOf } from "../../github/publisher";
import type { GitHubCheckFixes } from "../../github/fixes";
import type { GitHubFollowUps } from "../../github/followups";
import type { GitHubLead } from "../../github/lead";
import type { OrgMemoryProvider } from "../../memory-provider";

export interface SlackServices {
  readonly coordinator: Coordinator;
  readonly replies: SlackReplies;
  readonly github?: {
    readonly app: GitHubApp;
    readonly publisher: GitHubPublisher;
    readonly fixes: GitHubCheckFixes;
    readonly followUps?: GitHubFollowUps;
  };
  readonly memory?: OrgMemoryProvider;
  lead?: GitHubLead;
}

async function currentAssignment(
  services: SlackServices,
  record: OutboxRecord,
) {
  const assignment = await services.coordinator.getAssignment(
    record.assignmentId,
  );

  if (!assignment) {
    return;
  }

  // A late "queued" or "running" must not undo a finished status.
  if (isTerminal(assignment.state) && !isTerminal(record.state)) {
    return;
  }

  return assignment;
}

export async function loadRun(services: SlackServices, record: OutboxRecord) {
  const context = publishContextOf(record.source);

  if (
    services.github &&
    !services.github.app.servesRepository(context.owner, context.repo)
  ) {
    return;
  }

  const assignment = await currentAssignment(services, record);

  if (!assignment) {
    return;
  }

  const attempt = assignment.currentAttemptId
    ? await services.coordinator.getAttempt(
        assignment.assignmentId,
        assignment.currentAttemptId,
      )
    : undefined;

  return {
    services,
    context,
    assignment,
    record,
    attempt,
    terminal: isTerminal(record.state),
  };
}

export type SlackRun = NonNullable<Awaited<ReturnType<typeof loadRun>>>;

export async function taskThread({ services, record }: SlackRun) {
  return threadDestination(await services.coordinator.getTask(record.taskId));
}

export function threadDestination(task: TaskRecord | undefined) {
  if (!task) {
    return;
  }

  const thread = threadOf(task);

  return thread ? { task, thread } : undefined;
}

export function slackMention(task: TaskRecord) {
  const user = task.source.context?.slackUser;

  return user ? `<@${String(user)}>` : "";
}
