import type { Intake } from "../context";
import type { GateCheck, HoldMessage } from "./readiness";
import type { HoldRecord, CreateTaskInput } from "../../../coordinator";
import { writeComment, nextCheck, HOLD_MARKER } from "./hold-message";
import type { IssueRequest } from "../issue/request";

async function recordHold(
  ctx: Intake,
  { contentId, task, event }: GateCheck & { event: "mentioned" | "assigned" },
  { check, existing }: { check: HoldMessage; existing?: HoldRecord },
) {
  const commentId = await writeComment(ctx, {
    task,
    body: check.body,
    commentId: existing?.commentId,
  });

  await ctx.projects.putHold({
    contentId,
    task,
    trigger: event,
    ...(commentId && { commentId }),
    reason: check.reason,
    body: check.body,
    checks: 0,
    since: existing?.since ?? ctx.now(),
    nextCheckAt: nextCheck(check.reason, 0, ctx.now()),
  });
}

export async function held(
  ctx: Intake,
  { issue, trigger, fresh }: IssueRequest,
  task: CreateTaskInput,
): Promise<{ held: true } | { held: false; plan: boolean }> {
  const contentId = issue.node_id;

  if (!ctx.boards || !contentId) {
    return { held: false, plan: false };
  }

  const event = holdEvent(trigger, fresh);
  const check = await ctx.handlers.readiness({ contentId, task, event });
  const existing = await ctx.boards.hold(contentId);

  if (!check.ready) {
    await recordHold(
      ctx,
      {
        contentId,
        task,
        event: holdEvent(trigger),
      },
      { check, existing },
    );

    return { held: true };
  }

  await clearExisting(ctx, { contentId, task }, existing);

  return { held: false, plan: Boolean(check.plan) };
}

function holdEvent(trigger: string, fresh = false) {
  return trigger === "mentioned" && !fresh ? "mentioned" : "assigned";
}

async function clearExisting(
  ctx: Intake,
  { contentId, task }: Pick<GateCheck, "contentId" | "task">,
  existing?: HoldRecord,
) {
  if (existing && (await ctx.projects.removeHold(contentId))) {
    await writeComment(ctx, {
      task,
      body: [HOLD_MARKER, "Starting now."].join("\n"),
      commentId: existing.commentId,
    });
  }
}
