import { z } from "zod";
import { ModelTier, TierModels } from "./models";
import { PoolImage, RoleName } from "./roles";

/**
 * A worker pool: the containers that work for one or more owners, isolated
 * from every other pool. On-demand pools start a container when work arrives
 * and stop it when idle; dedicated pools keep their containers running.
 */
export const POOL_MODES = ["on-demand", "dedicated"] as const;
export const PoolMode = z.enum(POOL_MODES);
export type PoolMode = z.infer<typeof PoolMode>;

export const PoolId = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,30}$/,
    "lowercase letters, digits and dashes, starting with a letter, at most 31",
  );

/** Memory sizes (MiB) Fargate accepts for each CPU size (units of 1/1024 vCPU). */
const FARGATE_MEMORY: Record<
  number,
  { min: number; max: number; step: number }
> = {
  1024: { min: 2048, max: 8192, step: 1024 },
  2048: { min: 4096, max: 16384, step: 1024 },
  4096: { min: 8192, max: 30720, step: 1024 },
  8192: { min: 16384, max: 61440, step: 4096 },
  16384: { min: 32768, max: 122880, step: 8192 },
};

export const fargateSizeError = (
  cpu: number,
  memory: number,
): string | undefined => {
  const range = FARGATE_MEMORY[cpu];
  if (!range) {
    return `cpu must be one of ${Object.keys(FARGATE_MEMORY).join(", ")}`;
  }
  if (
    memory < range.min ||
    memory > range.max ||
    (memory - range.min) % range.step !== 0
  ) {
    return `with cpu ${cpu}, memory must be ${range.min}-${range.max} in steps of ${range.step}`;
  }
  return undefined;
};

export const PoolSettings = z
  .object({
    mode: PoolMode,
    cpu: z.number().int().default(4096),
    memory: z.number().int().default(16384),
    /**
     * On-demand: the most containers running at once. Dedicated: how many
     * are always running.
     */
    slots: z.number().int().min(1).max(20).default(1),
    /** On-demand containers stop after this long with nothing to do. */
    idleExitMs: z.number().int().min(60_000).max(3_600_000).default(180_000),
    /**
     * On-demand: containers kept running even with nothing to do, so work
     * starts at once. Zero, the default, costs nothing while idle.
     */
    warm: z.number().int().min(0).max(20).default(0),
    /**
     * Slots kept for conversation turns: code, QA and review runs never
     * take more than `slots - conversationSlots` machines at once, while a
     * conversation may use any slot. Left out, one (none for a one-slot
     * pool); zero turns it off.
     */
    conversationSlots: z.number().int().min(0).max(19).optional(),
    /** Each agent's model per tier, e.g. { claude: { small: "…haiku…" } }. */
    models: z.record(z.string(), TierModels).optional(),
    /**
     * How long work in a role that may run on a local model waits for a
     * free member of this pool with one before the pool starts a container
     * for it. Two minutes unless set; only while such a member is online,
     * unpaused and has its model.
     */
    localHeadStartMs: z.number().int().min(0).max(3_600_000).optional(),
    /**
     * A container image per role, for tooling the default image lacks
     * (`{ "designer": "…/kado-pool-figma:1" }`). Built and pushed like
     * `image`. A container started for a role's work runs its image and
     * takes only work whose role uses the same image.
     */
    roleImages: z.record(RoleName, PoolImage).optional(),
    /**
     * Whether an organization's own image for a role (its settings'
     * `roleImages`, else the role's `image`) is used when `roleImages`
     * names none, and only if it's in a kado-pool-* ECR repository. Off
     * unless set, so an organization's files alone never pick what this
     * pool runs.
     */
    orgImages: z.boolean().optional(),
    /** The largest tier this pool runs, whatever a request asks for. */
    maxTier: ModelTier.optional(),
    /**
     * A container image for this pool's workers instead of Kado's, for needs
     * too heavy for setup scripts (a GPU toolkit, a large SDK). Build it FROM
     * Kado's worker image so the worker and agents are there, and push it to
     * an ECR repository named kado-pool-* in this account, which pools may
     * pull from.
     */
    image: PoolImage.optional(),
  })
  .superRefine((value, ctx) => {
    const error = fargateSizeError(value.cpu, value.memory);
    if (error) {
      ctx.addIssue({ code: "custom", message: error, path: ["memory"] });
    }
    if (value.warm > value.slots) {
      ctx.addIssue({
        code: "custom",
        message: "warm can't be more than slots",
        path: ["warm"],
      });
    }
    if (
      value.conversationSlots !== undefined &&
      value.conversationSlots >= value.slots
    ) {
      ctx.addIssue({
        code: "custom",
        message: "conversationSlots must be less than slots",
        path: ["conversationSlots"],
      });
    }
  });
export type PoolSettings = z.infer<typeof PoolSettings>;

/** Slots a pool keeps for conversations when it doesn't say. */
export const DEFAULT_CONVERSATION_SLOTS = 1;

/**
 * How many of a pool's slots only conversations may use: its own setting,
 * or one, never all of them.
 */
export const conversationSlotsOf = (
  pool: Pick<PoolSettings, "slots" | "conversationSlots">,
): number =>
  Math.max(
    0,
    Math.min(
      pool.conversationSlots ?? DEFAULT_CONVERSATION_SLOTS,
      pool.slots - 1,
    ),
  );

/**
 * How big a job is, which picks the pool it runs in: conversation turns
 * and check-ins are small, code runs by how much the router thinks they
 * need.
 */
export const TASK_SIZES = ["small", "medium", "large"] as const;
export const TaskSize = z.enum(TASK_SIZES);
export type TaskSize = z.infer<typeof TaskSize>;

/**
 * An organization's pool, for every job or for one size. An organization
 * with only a default pool runs everything there.
 */
export const PoolAssignment = z.object({
  pool: PoolId,
  size: TaskSize.optional(),
});
export type PoolAssignment = z.infer<typeof PoolAssignment>;
