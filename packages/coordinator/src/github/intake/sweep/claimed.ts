import type { Intake } from "../context";
import type { TaskRecord } from "../../../coordinator";

async function busy(
  ctx: Intake,
  task: TaskRecord | undefined,
  includeWait: boolean,
) {
  if (!task) {
    return false;
  }

  if (waitClaim(task, includeWait)) {
    return true;
  }

  return Boolean(
    task.urgent ||
    task.guardStopRule ||
    (await ctx.store.activeAssignment(task)),
  );
}

async function movedSinceRun(ctx: Intake, task: TaskRecord, movedAt?: string) {
  const id = task.assignmentIds.at(-1);
  const last = id === undefined ? undefined : await ctx.store.getAssignment(id);

  return !last || (movedAt !== undefined && movedAt > last.updatedAt);
}

/** Check QA before the task, then require a new column move after a finished run. */
export async function unclaimed(
  ctx: Intake,
  contentId: string,
  movedAt?: string,
) {
  if (await ctx.projects.hold(contentId)) {
    return false;
  }

  const task = await ctx.store.taskForConversation(`github:${contentId}`);
  const qa = await ctx.store.taskForConversation(`qa:github:${contentId}`);

  if (await busy(ctx, qa, true)) {
    return false;
  }

  if (!task) {
    return true;
  }

  if (await busy(ctx, task, true)) {
    return false;
  }

  return movedSinceRun(ctx, task, movedAt);
}

/** Replenishment checks dependency waits separately from active claims. */
export async function isReplenishClaimed(ctx: Intake, contentId: string) {
  if (await ctx.projects.hold(contentId)) {
    return true;
  }

  const task = await ctx.store.taskForConversation(`github:${contentId}`);

  if (await busy(ctx, task, false)) {
    return true;
  }

  return busy(
    ctx,
    await ctx.store.taskForConversation(`qa:github:${contentId}`),
    true,
  );
}

function waitClaim(task: TaskRecord, includeWait: boolean) {
  return includeWait && task.waiting;
}
