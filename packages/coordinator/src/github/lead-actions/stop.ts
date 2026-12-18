import type { LeadStop, LeadStopResult } from "../../lead";
import type { AssignmentRecord } from "../../coordinator";
import { errorMessage } from "../../substrate/utils/strings";
import type { LeadActions, Where } from "./activity";
import { comment, SIGNATURE, urgent } from "./activity";

export interface StopArgs extends Pick<
  LeadStop,
  "kind" | "question" | "rule" | "repeat"
> {
  readonly where: Where;
  /** The issue or PR the work is on. */
  readonly number: number | undefined;
  readonly assignment: AssignmentRecord;
  /** The run's machine is still waiting for the answer. */
  readonly live: boolean;
  readonly save: () => Promise<void>;
}

export async function stopDecision(ctx: LeadActions, args: StopArgs) {
  const { where, assignment } = args;
  const { card, thread } = await ctx.read(where, args.number);

  const stop: { -readonly [K in keyof LeadStop]: LeadStop[K] } = {
    owner: where.owner,
    repository: `${where.owner}/${where.repo}`,
    taskId: assignment.taskId,
    assignmentId: assignment.assignmentId,
    kind: args.kind,
    question: args.question,
    card,
    thread,
  };

  if (args.rule) {
    stop.rule = args.rule;
  }

  if (args.repeat) {
    stop.repeat = args.repeat;
  }

  if (args.number) {
    stop.link = `https://github.com/${where.owner}/${where.repo}/issues/${args.number}`;
  }

  return ctx.lead.decide(stop);
}

export async function markUnresolved(
  ctx: LeadActions,
  args: StopArgs,
  result: LeadStopResult,
) {
  const { where, assignment } = args;

  // Not the Lead's to answer: the person is asked, and a stop the
  // Lead couldn't resolve is urgent for the check-in.
  if (args.kind === "guard_stop") {
    await urgent(ctx, assignment, {
      kind: "guard_stop",
      reason: args.question,
    });
    await ctx.lead.countStall(
      {
        owner: where.owner,
        repository: `${where.owner}/${where.repo}`,
        taskId: assignment.taskId,
      },
      `guard_stop:${args.rule ?? "unknown"}`,
      args.question,
    );
  }

  // The sweep must not ask the Lead about it again.
  if (result.outcome === "escalate") {
    await ctx.coordinator.claimEvent("lead-escalated", assignment.assignmentId);
  }
}

export async function reportAnswer(
  ctx: LeadActions,
  args: StopArgs,
  result: Extract<LeadStopResult, { outcome: "answered" }>,
) {
  const { assignment, where } = args;

  // So a repeat of the same stop under the next run is seen as one.
  if (args.kind === "guard_stop" && args.rule) {
    await ctx.coordinator.guard
      .noteGuardStop(assignment.taskId, {
        rule: args.rule,
        assignmentId: assignment.assignmentId,
      })
      .catch((error: unknown) =>
        ctx.log({
          msg: "kado.lead_guard_note_failed",
          error: errorMessage(error),
        }),
      );
  }

  await ctx.coordinator.noteUrgent(assignment.taskId, undefined);

  if (args.number) {
    await comment(
      ctx,
      { where, number: args.number },
      [
        `${SIGNATURE}: ${result.answer}`,
        "",
        `Recorded as a decision: ${result.decision}`,
      ].join("\n"),
    ).catch((error: unknown) =>
      ctx.log({ msg: "kado.lead_comment_failed", error: errorMessage(error) }),
    );
  }
}
