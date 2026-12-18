import type { Intake } from "../context";
import type { HoldRecord, CreateTaskInput } from "../../../coordinator";
import type { HoldMessage } from "./readiness";
import {
  writeComment,
  nextCheck,
  HOLD_MARKER,
  ownerOfTask,
} from "./hold-message";
import { stillAsked, dropHold } from "./holds";
import { withPlan } from "../issue/instructions";
import type { StartedTasks } from "../sweep/capacity";
import { reserve } from "../sweep/capacity";
import { errorMessage } from "../../../substrate/utils/strings";

async function extendHold(ctx: Intake, hold: HoldRecord, check: HoldMessage) {
  const commentId =
    check.body === hold.body
      ? hold.commentId
      : await writeComment(ctx, {
          task: hold.task,
          body: check.body,
          commentId: hold.commentId,
        });

  const checks = (hold.checks ?? 0) + 1;
  await ctx.projects.putHold({
    ...hold,
    ...(commentId && { commentId }),
    reason: check.reason,
    body: check.body,
    checks,
    nextCheckAt: nextCheck(check.reason, checks, ctx.now()),
  });
}

export async function tryRelease(
  ctx: Intake,
  {
    contentId,
    deliveryId,
    reserved,
  }: { contentId: string; deliveryId: string; reserved: number },
) {
  const hold = await ctx.boards?.hold(contentId);

  if (!hold) {
    return undefined;
  }

  const check = await ctx.handlers.readiness({
    contentId,
    task: hold.task,
    event: "recheck",
    reserved,
  });

  if (!check.ready) {
    await extendHold(ctx, hold, check);

    return undefined;
  }

  return releaseReady(ctx, hold, { contentId, deliveryId, plan: check.plan });
}

async function releaseReady(
  ctx: Intake,
  hold: HoldRecord,
  {
    contentId,
    deliveryId,
    plan,
  }: { contentId: string; deliveryId: string; plan?: boolean },
) {
  if (hold.trigger === "assigned" && !(await stillAsked(ctx, hold.task))) {
    await dropHold(ctx, contentId, "assigned");

    return undefined;
  }

  // Another delivery or a scheduled check may be releasing it too.
  if (!(await ctx.projects.removeHold(contentId))) {
    return undefined;
  }

  await writeComment(ctx, {
    task: hold.task,
    body: [HOLD_MARKER, "It's ready now, so I'm starting."].join("\n"),
    commentId: hold.commentId,
  });

  return withPlan(
    {
      ...hold.task,
      source: { ...hold.task.source, deliveryId },
    },
    Boolean(plan),
  );
}

async function releaseDue(ctx: Intake, hold: HoldRecord, pass: StartedTasks) {
  const { started, tasks } = pass;
  const owner = holdOwner(hold);

  try {
    const task = await ctx.api.tryRelease(
      hold.contentId,
      `hold:${hold.contentId}:${(hold.checks ?? 0) + 1}`,
      started.get(owner) ?? 0,
    );

    if (task) {
      tasks.push(task);
      reserve(started, owner);
    }
  } catch (error) {
    ctx.log({
      msg: "kado.hold_recheck_failed",
      contentId: hold.contentId,
      error: errorMessage(error),
    });
  }
}

export async function recheckHolds(
  ctx: Intake,
): Promise<Array<CreateTaskInput>> {
  if (!ctx.boards) {
    return [];
  }

  const now = ctx.now();
  const tasks: Array<CreateTaskInput> = [];
  // Started here, by organization: their tasks aren't made until after.
  const started = new Map<string, number>();

  const holds = (await ctx.boards.holds()).toSorted((a, b) =>
    (a.since ?? a.updatedAt).localeCompare(b.since ?? b.updatedAt),
  );

  for (const hold of holds.filter(
    (h) => !h.nextCheckAt || !(h.nextCheckAt > now),
  )) {
    await releaseDue(ctx, hold, { started, tasks });
  }

  return tasks;
}

function holdOwner(hold: HoldRecord) {
  return (ownerOfTask(hold.task) ?? "").toLowerCase();
}
