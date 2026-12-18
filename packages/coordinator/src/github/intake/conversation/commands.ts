import type { Intake } from "../context";
import type { IssueEvent } from "../events/issue-event";
import { HELD_COMMAND } from "../../../guard/outbound";
import { postComment, taskOfPull, cancelTask } from "../membership";
import type { WorkflowCards } from "../../../workflows";
import type { DecisionResult, CoreDeps } from "../../../conversation/core";
import type { PostedComment } from "../webhook";
import { handleTurn } from "../../../conversation/core";
import { withoutMention } from "../requests";

export async function heldCommand(
  ctx: Intake,
  event: IssueEvent,
  text: string,
) {
  const { heldActions } = ctx;

  if (!heldActions) {
    return false;
  }

  const command = HELD_COMMAND.exec(text);

  if (!command) {
    return false;
  }

  const [, verb, id] = command;

  if (await ctx.handlers.isMember(event, event.requestedBy)) {
    const answer = await heldActions.decide(
      id,
      verb.toLowerCase() === "allow",
      {
        login: event.requestedBy,
        at: {
          kind: "github",
          repository: event.repository.full_name,
          number: event.issue.number,
        },
      },
    );

    await postComment(ctx, event, answer.text);
  }

  return true;
}

function decision(
  result: Awaited<ReturnType<WorkflowCards["decide"]>>,
): DecisionResult {
  if (result.outcome === "unauthorized") {
    return { outcome: "unauthorized", people: result.people };
  }

  if (result.outcome === "unknown") {
    return { outcome: "unknown", outcomes: result.outcomes };
  }

  return result.outcome === "decided"
    ? { outcome: "recorded" }
    : { outcome: result.outcome };
}

function decisions(
  workflows: WorkflowCards,
  card: string,
  { by, member, at }: { by: string; member: boolean; at?: string },
): CoreDeps["decisions"] {
  return {
    pending: () => workflows.pendingOutcomes(card),
    decide: async (outcome, feedback) =>
      decision(
        await workflows.decide({
          card,
          by,
          member,
          outcome,
          ...(feedback && { feedback }),
          ...(at && { at }),
        }),
      ),
  };
}

async function cancel(
  ctx: Intake,
  { issue, repository, requestedBy }: IssueEvent,
  workflows?: WorkflowCards,
) {
  const task = issue.pull_request
    ? await taskOfPull(ctx, repository.full_name, issue.number)
    : await ctx.store.taskForConversation(`github:${issue.node_id}`);

  const stopped = await cancelTask(ctx, task, requestedBy);
  const runs = await cancelRuns(workflows, issue.node_id);

  return stopped || runs > 0 ? "stopped" : "nothing";
}

async function cancelRuns(workflows?: WorkflowCards, id?: string) {
  return workflows && id ? workflows.cancel(id) : 0;
}

function commandDeps(
  ctx: Intake,
  event: IssueEvent,
  { member, at }: { member: boolean; at?: string },
): CoreDeps {
  const { issue, requestedBy: by } = event;

  const workflows =
    !issue.pull_request && issue.node_id ? ctx.workflows : undefined;

  return {
    control: { cancel: () => cancel(ctx, event, workflows) },
    ...(workflows &&
      issue.node_id && {
        decisions: decisions(workflows, issue.node_id, { by, member, at }),
      }),
  };
}

export async function handleCommand(
  ctx: Intake,
  event: IssueEvent,
  comment: PostedComment,
) {
  const { issue, requestedBy: by } = event;
  const member = await ctx.handlers.isMember(event, by);

  const at = comment.created_at;

  const result = await handleTurn(
    {
      surface: "github",
      conversation: `github:${issue.node_id}`,
      sender: { login: by, member },
      text: withoutMention(comment.body, ctx.app.accountLogin),
      mentionsKado: true,
      direct: false,
      followed: false,
      ...(at && { at }),
    },
    commandDeps(ctx, event, { member, at }),
  );

  if (result.kind === "conversation") {
    return false;
  }

  if (result.kind !== "ignored") {
    await postComment(ctx, event, result.text);
  }

  return true;
}
