import type { AssignmentRecord, AttemptRecord } from "../../coordinator";
import { takeoverInstructions } from "../../coordinator";
import type { LeadGaveUpResult } from "../../lead";

import type { LeadActions, Where } from "./activity";
import { comment, SIGNATURE } from "./activity";

/** Deliveries the Lead's restarts use, so they count and never repeat. */
const RESTART_PREFIX = "lead:";

export interface GaveUpArgs {
  readonly where: Where;
  readonly number: number | undefined;
  readonly assignment: AssignmentRecord;
  readonly attempt: AttemptRecord | undefined;
  /** A plain code run on an issue: the only kind restarted from the card. */
  readonly restartable: boolean;
}

type RestartDecision = Extract<
  LeadGaveUpResult,
  { action: "retry" | "senior" }
>;

async function earlierAssignments(
  ctx: LeadActions,
  assignment: AssignmentRecord,
) {
  const task = await ctx.coordinator.getTask(assignment.taskId);
  const earlier: Array<AssignmentRecord> = [];

  async function collect(id: string) {
    const a = await ctx.coordinator.getAssignment(id);

    if (a) {
      earlier.push(a);
    }
  }

  for (const id of task?.assignmentIds ?? []) {
    await collect(id);
  }

  return earlier;
}

function restartAssignment(
  first: AssignmentRecord,
  result: RestartDecision,
  { summary, assignmentId }: { summary: string; assignmentId: string },
) {
  const why = `The last attempt gave up:\n${summary}\n\nThe Lead says to try differently: ${result.hint}`;

  const instructions =
    result.action === "senior"
      ? takeoverInstructions(first.instructions, why)
      : `${first.instructions}\n\n## The last attempt gave up\n\n${why}`;

  const next = {
    source: {
      ...first.source,
      deliveryId: `${RESTART_PREFIX}${result.action === "senior" ? "senior:" : ""}${assignmentId}`,
    },
    title: first.title,
    instructions,
    baseRef: first.baseRef,
  };

  return result.action === "senior"
    ? { ...next, seniorOnly: true, takeover: result.hint }
    : next;
}

export async function restartWork(
  ctx: LeadActions,
  args: GaveUpArgs,
  summary: string,
) {
  const { assignment, where } = args;
  const earlier = await earlierAssignments(ctx, assignment);

  const restarts = earlier.filter((a) =>
    a.source.deliveryId?.startsWith(RESTART_PREFIX),
  ).length;

  const { card, thread } = await ctx.read(where, args.number);

  const result = await ctx.lead.gaveUp({
    owner: where.owner,
    repository: `${where.owner}/${where.repo}`,
    taskId: assignment.taskId,
    assignmentId: assignment.assignmentId,
    summary,
    card,
    thread,
    restarts,
    senior: earlier.some((a) =>
      a.source.deliveryId?.startsWith(`${RESTART_PREFIX}senior:`),
    ),
  });

  if (result.action !== "retry" && result.action !== "senior") {
    return result;
  }

  if (args.restartable && earlier.length) {
    await ctx.coordinator.addAssignment(
      assignment.taskId,
      restartAssignment(earlier[0], result, {
        summary,
        assignmentId: assignment.assignmentId,
      }),
    );
    await restartComment(ctx, args, result);
  }

  return result;
}

async function restartComment(
  ctx: LeadActions,
  { where, number }: GaveUpArgs,
  result: RestartDecision,
) {
  if (!number) {
    return;
  }

  // The assignment already exists. Neither posting nor logging may reopen its claim.
  await comment(
    ctx,
    { where, number },
    `${SIGNATURE}: the last run gave up (${result.cause.replaceAll("-", " ")}), so I started it again${result.action === "senior" ? " with a Sr Engineer" : ""}: ${result.hint}`,
  ).catch(() => undefined);
}
