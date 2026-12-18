import type { LeadGaveUpResult, LeadStopResult } from "../../lead";
import type { LeadActions } from "./activity";
import { urgent } from "./activity";
import type { GaveUpArgs } from "./restart";
import { restartWork } from "./restart";
import type { StopArgs } from "./stop";
import { markUnresolved, reportAnswer, stopDecision } from "./stop";

export type LeadStopOutcome = LeadStopResult | { readonly outcome: "handled" };

export async function claimLeadStop(
  ctx: LeadActions,
  args: StopArgs,
): Promise<LeadStopOutcome> {
  const { assignment } = args;
  const id = assignment.assignmentId;

  // A planted-instruction alarm isn't the Lead's to answer, only to flag.
  if (args.rule === "decoy") {
    await urgent(ctx, assignment, {
      kind: "guard_stop",
      reason: "Stopped by a security rule.",
    });

    return { outcome: "skipped", why: "decoy" };
  }

  if (!(await ctx.coordinator.claimEvent("lead-stop", id))) {
    return { outcome: "handled" };
  }

  return resolveClaim(ctx, args);
}

async function resolveClaim(
  ctx: LeadActions,
  args: StopArgs,
): Promise<LeadStopResult> {
  let answered = false;

  try {
    const answer = await answerStop(ctx, args);

    if (!answer.how) {
      return answer.result;
    }

    answered = true;
    await reportAnswer(ctx, args, answer.result);
    ctx.log({
      msg: "kado.lead_answered",
      kind: args.kind,
      taskId: args.assignment.taskId,
      how: answer.how,
    });

    return answer.result;
  } finally {
    // Only an answer is final; anything else may be tried again.
    if (!answered) {
      await ctx.coordinator.releaseEvent(
        "lead-stop",
        args.assignment.assignmentId,
      );
    }
  }
}

async function answerStop(ctx: LeadActions, args: StopArgs) {
  const result = await stopDecision(ctx, args);

  if (result.outcome !== "answered") {
    await markUnresolved(ctx, args, result);

    return { result };
  }

  if (!args.live) {
    await args.save();
  }

  const how = await ctx.coordinator.answer(
    args.assignment.taskId,
    `The Lead answered: ${result.answer}`,
  );

  if (!how) {
    return {
      result: { outcome: "skipped", why: "error" } satisfies LeadStopResult,
    };
  }

  return { result, how };
}

export async function claimGaveUp(
  ctx: LeadActions,
  args: GaveUpArgs,
): Promise<LeadGaveUpResult | { readonly action: "handled" }> {
  const { assignment } = args;

  const summary =
    args.attempt?.result?.summary ?? "It stopped without saying why.";

  await urgent(ctx, assignment, {
    kind: "gave_up",
    reason: summary,
  });

  if (
    !(await ctx.coordinator.claimEvent("lead-gave-up", assignment.assignmentId))
  ) {
    return { action: "handled" };
  }

  return resolveRestart(ctx, args, summary);
}

async function resolveRestart(
  ctx: LeadActions,
  args: GaveUpArgs,
  summary: string,
) {
  let done = false;

  try {
    const result = await restartWork(ctx, args, summary);
    done = result.action !== "skipped";

    return result;
  } finally {
    if (!done) {
      await ctx.coordinator.releaseEvent(
        "lead-gave-up",
        args.assignment.assignmentId,
      );
    }
  }
}
