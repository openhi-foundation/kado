import { isPermissionError } from "../../github";
import type { GitHubIntegration } from "../../github";
import type { Coordinator } from "../../coordinator";
import type { CreateTaskInput } from "../../substrate/types/task";
import { sweepFailure } from "./log";

/** How often to look again at what waiting tasks wait on. */
const WAITS_EVERY_MS = 15 * 60_000;

/** How often to sweep ready columns for cards nothing started. */
const READY_SWEEP_EVERY_MS = 15 * 60_000;

/**
 * Run board replenishment during the ready-sweep tick. Rethrows
 * CoordinatorError and permission errors fail-closed per caller contract;
 * transient non-permission errors are logged and isolated.
 */
export const runReplenishSweep = async (
  github: GitHubIntegration,
): Promise<{ readonly moved: number; readonly proposed: number }> => {
  try {
    const result = await github.replenishBoards();

    return {
      moved: result.moved.length,
      proposed: result.proposed.reduce((n, p) => n + p.candidates.length, 0),
    };
  } catch (error) {
    sweepFailure("kado.replenish_failed", error);

    if (isPermissionError(error)) {
      throw error;
    }

    return { moved: 0, proposed: 0 };
  }
};

const recoverReady = async (store: Coordinator, github: GitHubIntegration) => {
  let readySwept = 0;

  // A duplicate belongs to the earlier start. One failed card must not strand the rest.
  const start = async (task: CreateTaskInput) => {
    try {
      if (!(await store.createTask(task)).duplicate) {
        readySwept++;
      }
    } catch (error) {
      sweepFailure("kado.ready_sweep_task_failed", error, task.title);
    }
  };

  try {
    for (const task of await github.sweepReadyColumns()) {
      await start(task);
    }
  } catch (error) {
    sweepFailure("kado.ready_sweep_failed", error);
  }

  return readySwept;
};

const waitsFailed = (cause: unknown) => {
  sweepFailure("kado.waits_failed", cause);

  return 0;
};

const recoverWaits = async (store: Coordinator, github: GitHubIntegration) => {
  const landed = await github
    .sweepWaits({ landedOnly: true })
    .catch(waitsFailed);

  if (!(await store.acquireLock("dependency-waits", WAITS_EVERY_MS))) {
    return landed;
  }

  return landed + (await github.sweepWaits().catch(waitsFailed));
};

export const recoverBoards = async (
  store: Coordinator,
  github?: GitHubIntegration,
) => {
  const counts = {
    released: 0,
    readySwept: 0,
    replenished: 0,
    replenishProposed: 0,
    unblocked: 0,
  };

  if (!github) {
    return counts;
  }

  counts.released = await recoverHolds(store, github);

  if (await store.acquireLock("ready-sweep", READY_SWEEP_EVERY_MS)) {
    counts.readySwept = await recoverReady(store, github);
    const result = await runReplenishSweep(github);
    counts.replenished = result.moved;
    counts.replenishProposed = result.proposed;
  }

  counts.unblocked = await recoverWaits(store, github);

  return counts;
};

const recoverHolds = async (store: Coordinator, github: GitHubIntegration) => {
  const holds = await github.recheckHolds();

  for (const task of holds) {
    await store.createTask(task);
  }

  return holds.length;
};
