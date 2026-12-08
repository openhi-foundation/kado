import { z } from "zod";
import { ModelSize } from "./roles";

/**
 * How long a role's work that may run on a local model waits for a free
 * pool member that has one before the pool starts a container for it.
 */
export const DEFAULT_LOCAL_HEAD_START_MS = 120_000;

/**
 * Of the last few local-model runs in a repository, how many failing stops
 * local work there until an operator resets it or a local run succeeds
 * there again.
 */
export const LOCAL_WINDOW = 5;
export const LOCAL_FAILURES_TO_STOP = 3;

/**
 * The container runtime a self-hosted worker runs its tasks in (Docker,
 * or a compatible one such as OrbStack), as it last found it.
 */
export const ContainerStatus = z.object({
  available: z.boolean(),
  runtime: z.string().max(64).optional(),
  version: z.string().max(64).optional(),
  detail: z.string().max(500).optional(),
});
export type ContainerStatus = z.infer<typeof ContainerStatus>;

/**
 * The local model server a worker runs local work on, as the worker last
 * found it: whether it answered and had the model.
 */
export const LocalModelStatus = z.object({
  available: z.boolean(),
  agent: z.string().max(64).optional(),
  model: z.string().max(200).optional(),
  /** Why it isn't available, such as "the server didn't answer". */
  detail: z.string().max(500).optional(),
});
export type LocalModelStatus = z.infer<typeof LocalModelStatus>;

/**
 * An operator adds a computer to a pool. It then takes that pool's work for
 * any repository of the pool's owners, for roles at these levels, on its
 * local model when `local` allows it. Membership is never something a
 * worker says about itself; the agents and tooling it has, it does.
 */
export const WorkerMembership = z.object({
  /** A pool id; the coordinator checks the pool exists. */
  pool: z.string().min(1).max(31),
  /** The model sizes of work it takes; small unless set. */
  levels: z.array(ModelSize).min(1).default(["small"]),
  /** Whether it may run work on its own local model. */
  local: z.boolean().default(true),
});
export type WorkerMembership = z.infer<typeof WorkerMembership>;

/** One local-model run's result in a repository. */
export const LocalOutcome = z.object({
  ok: z.boolean(),
  at: z.string(),
  /** Why it failed, or what it was. */
  reason: z.string().max(500).optional(),
  ref: z.string().max(200).optional(),
});
export type LocalOutcome = z.infer<typeof LocalOutcome>;

/**
 * Whether recent local runs in a repository mostly failed: the last
 * `LOCAL_WINDOW` runs, oldest first, hold `LOCAL_FAILURES_TO_STOP`
 * failures or more.
 */
export const localMostlyFailed = (
  recent: ReadonlyArray<Pick<LocalOutcome, "ok">>,
): boolean =>
  recent.slice(-LOCAL_WINDOW).filter((o) => !o.ok).length >=
  LOCAL_FAILURES_TO_STOP;
