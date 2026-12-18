import type { TaskRecord } from "../../../coordinator";
import type { Intake } from "../context";
import { listed } from "../../questions";

/**
 * Handle an issue whose task is waiting on dependencies to land.
 * First settles landed dependencies; if any remain open, preserves the wait
 * (avoiding duplicate tasks and fabricated overrides) unless `override` was
 * explicitly requested.
 */
export async function resolveDependencyWait(
  ctx: Intake,
  {
    conversation,
    by,
    override,
  }: { conversation: string; by: string; override?: boolean },
): Promise<
  | { kind: "resumed" | "overridden"; taskId: string }
  | { kind: "waiting"; taskId: string; on: ReadonlyArray<string> }
  | undefined
> {
  const task = await ctx.coordinator?.taskForConversation(conversation);

  if (!task) {
    return undefined;
  }

  const on = dependencyRefs(task);

  if (!on.length) {
    return undefined;
  }

  return settleWait(ctx, {
    taskId: task.taskId,
    on,
    by,
    override: override === true,
  });
}

export function dependencyRefs(task?: TaskRecord) {
  return task?.waiting?.on ?? [];
}

async function settleWait(
  ctx: Intake,
  {
    taskId,
    on,
    by,
    override,
  }: {
    taskId: string;
    on: ReadonlyArray<string>;
    by: string;
    override: boolean;
  },
): ReturnType<typeof resolveDependencyWait> {
  const settled = await ctx.waits?.settle(taskId, on);

  if (settled === "resumed") {
    return { kind: "resumed", taskId };
  }

  if (settled === "gone") {
    return undefined;
  }

  if (!override) {
    ctx.log({ msg: "kado.wait_kept", taskId, on, by });

    return { kind: "waiting", taskId, on };
  }

  return overrideWait(ctx, { taskId, on, by });
}

async function overrideWait(
  ctx: Intake,
  { taskId, on, by }: Omit<Parameters<typeof settleWait>[1], "override">,
): ReturnType<typeof resolveDependencyWait> {
  const how = await ctx.store.answer(
    taskId,
    `${by} explicitly overrode the dependency wait for ${listed(on)}. Start from the latest base branch and carry on with the task.`,
    by,
  );

  if (!how) {
    return undefined;
  }

  // Its rows go on the next settle, which finds it no longer waiting.
  ctx.log({ msg: "kado.wait_overridden", taskId, on, by });

  return { kind: "overridden", taskId };
}
