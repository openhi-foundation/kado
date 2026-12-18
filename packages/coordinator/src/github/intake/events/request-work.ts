import type { Intake } from "../context";
import type { IssueRequest } from "../issue/request";
import type { CreateTaskInput } from "../../../coordinator";
import { resolveDependencyWait, dependencyRefs } from "../issue/dependencies";
import { issueTask } from "../issue/task";
import type { IssueEvent } from "./issue-event";
import { steerOpen } from "../conversation/steer";

async function conversationState(ctx: Intake, issue: IssueRequest["issue"]) {
  const conversation = issue.node_id ? `github:${issue.node_id}` : undefined;

  if (!conversation) {
    return { conversation, pointed: undefined, open: undefined };
  }

  const pointed = await ctx.coordinator?.taskForConversation(conversation);
  const open = await ctx.coordinator?.openTask(conversation);

  return { conversation, pointed, open };
}

type ConversationState = Awaited<ReturnType<typeof conversationState>>;

function waitingOnPerson({ pointed, open }: ConversationState) {
  return (
    !dependencyRefs(pointed).length &&
    (open?.active.state === "waiting_for_input" || pointed?.waiting)
  );
}

async function restart(
  ctx: Intake,
  args: IssueRequest,
  state: ConversationState,
) {
  const { pointed } = state;

  if (
    !pointed ||
    !waitingOnPerson(state) ||
    !(await ctx.store.supersede(pointed.taskId))
  ) {
    return false;
  }

  ctx.log({
    msg: "kado.rerouted",
    taskId: pointed.taskId,
    by: args.requestedBy,
    via: "assigned",
  });

  return withConversation(await issueTask(ctx, args), state);
}

export function withConversation(
  task: CreateTaskInput | undefined,
  {
    conversation,
    pointed,
  }: Pick<ConversationState, "conversation" | "pointed">,
) {
  return task && conversation
    ? {
        ...task,
        expectConversation: {
          name: conversation,
          ...(pointed && { taskId: pointed.taskId }),
        },
      }
    : task;
}

async function freshWork(
  ctx: Intake,
  args: IssueRequest,
  state: ConversationState,
) {
  const { conversation } = state;

  if (
    conversation &&
    (await resolveDependencyWait(ctx, { conversation, by: args.requestedBy }))
  ) {
    return undefined;
  }

  return withConversation(await issueTask(ctx, args), state);
}

export async function requestWork(
  ctx: Intake,
  event: IssueEvent,
  {
    trigger,
    role,
    comment,
  }: Pick<IssueRequest, "trigger" | "role" | "comment">,
) {
  const { deliveryId, installationId, repository, issue, requestedBy } = event;
  const fresh = isOpening(event);

  const args = {
    deliveryId,
    installationId,
    repository,
    issue,
    requestedBy,
    trigger,
    fresh,
  };

  const state = await conversationState(ctx, issue);

  if (reassigned(event, trigger)) {
    const task = await restart(ctx, args, state);

    if (task !== false) {
      return task;
    }
  }

  if (state.open) {
    await steerOpen(ctx, event, { open: state.open, trigger });

    return undefined;
  }

  return freshWork(ctx, { ...args, comment, ...(role && { role }) }, state);
}

function isOpening({ event, body }: IssueEvent) {
  return event === "issues" && body.action === "opened";
}

function reassigned(event: IssueEvent, trigger: string) {
  return trigger === "assigned" && event.body.action === "assigned";
}
