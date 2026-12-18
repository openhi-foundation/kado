import type { IssueEvent } from "./issue-event";
import { rerouteTrigger, askedRole } from "./triggers";
import type { Intake } from "../context";
import { issueTask } from "../issue/task";

import { roleFromLabels } from "../../labels";
import type {
  Coordinator,
  TaskRecord,
  CreateTaskInput,
} from "../../../coordinator";
import { sameIgnoreCase } from "../../../substrate/utils/strings";

async function pausedRun(coordinator: Coordinator, task: TaskRecord) {
  const active = await coordinator.activeAssignment(task);

  if (active && active.state !== "waiting_for_input") {
    return false;
  }

  const paused =
    active ??
    (task.waiting
      ? await coordinator.getAssignment(task.waiting.assignmentId)
      : undefined);

  return paused;
}

async function rerouteRequest(ctx: Intake, event: IssueEvent) {
  const { issue, repository } = event;
  const said = rerouteTrigger(event);
  const coordinator = ctx.store;
  const owner = repository.owner.login;
  const prefix = await coordinator.labelPrefix(owner);
  const asked = askedRole(ctx, said, prefix);

  if (!asked) {
    return undefined;
  }

  return pausedRequest(coordinator, issue.node_id, { asked, prefix, said });
}

async function pausedRequest(
  coordinator: Coordinator,
  nodeId: string | undefined,
  {
    asked,
    prefix,
    said,
  }: { asked: string; prefix: string; said: ReturnType<typeof rerouteTrigger> },
) {
  const conversation = `github:${nodeId}`;
  const task = await coordinator.taskForConversation(conversation);

  if (!task) {
    return undefined;
  }

  const paused = await pausedRun(coordinator, task);

  if (!paused) {
    return undefined;
  }

  if (said.label && unchangedRole(paused, asked)) {
    return undefined;
  }

  return { task, conversation, asked, prefix, said };
}

/**
 * Re-route a paused card to a fresh run in a role a member asked for: by
 * a comment such as "re-run as qa", or by adding a role label that differs
 * from the paused run's. The paused run is retired first, so it can't be
 * resumed. Returns the new task to start, true when handled with nothing
 * to start, or false when this isn't a re-route.
 */
export async function reroute(
  ctx: Intake,
  event: IssueEvent,
): Promise<CreateTaskInput | boolean> {
  const request = await rerouteRequest(ctx, event);

  if (!request) {
    return false;
  }

  return retirePaused(ctx, event, request);
}

async function retirePaused(
  ctx: Intake,
  event: IssueEvent,
  request: NonNullable<Awaited<ReturnType<typeof rerouteRequest>>>,
): Promise<CreateTaskInput | boolean> {
  const { task, asked } = request;
  const { repository, requestedBy: sender } = event;
  const coordinator = ctx.store;

  if (!(await coordinator.roleFor(repository.owner.login, asked))) {
    return false;
  }

  if (!(await ctx.handlers.isMember(event, sender))) {
    ctx.log({
      msg: "kado.github_ignored",
      reason: "re-route from a non-member",
      sender,
      repository: repository.full_name,
    });

    return true;
  }

  if (!(await coordinator.supersede(task.taskId))) {
    return true;
  }

  ctx.log({
    msg: "kado.rerouted",
    taskId: task.taskId,
    by: sender,
    role: asked,
  });

  return startRerouted(ctx, event, request);
}

async function startRerouted(
  ctx: Intake,
  {
    deliveryId,
    installationId,
    repository,
    issue,
    requestedBy: sender,
  }: IssueEvent,
  {
    task,
    asked,
    conversation,
    prefix,
    said,
  }: NonNullable<Awaited<ReturnType<typeof rerouteRequest>>>,
): Promise<CreateTaskInput | true> {
  // Only the asked-for role label stays, so it's the one the run takes.
  const labels = (issue.labels ?? []).filter(
    (l) =>
      !roleFromLabels([l.name], prefix) ||
      sameIgnoreCase(l.name, said.label ?? ""),
  );

  const started = await issueTask(ctx, {
    deliveryId,
    installationId,
    repository,
    issue: { ...issue, labels },
    requestedBy: sender,
    trigger: "assigned",
    role: asked,
    ...(said.comment && { comment: said.comment.body }),
  });

  return started
    ? {
        ...started,
        expectConversation: { name: conversation, taskId: task.taskId },
      }
    : true;
}

function unchangedRole(
  paused: NonNullable<Awaited<ReturnType<Coordinator["activeAssignment"]>>>,
  asked: string,
) {
  return paused.role?.name === asked;
}
