import {
  AssignmentKind,
  AssignmentSpec,
  AssignmentStateSchema,
  GuardDenial,
  ModelSize,
  PinnedDeliveryWorkflow,
  QaPlan,
  RoleDefinition,
  StoredOrgModel,
  TaskSize,
} from "@kado/protocol";
import { z } from "zod";
import { MemorySource } from "../../memory-provider";
import {
  SourceRef,
  StoredAttachment,
  WorkspaceChanges,
  WorkspaceRepository,
} from "./common";

/** The most steering messages one run takes. */
export const MAX_STEERING_MESSAGES = 20;

/**
 * The most steering records one assignment stores, so it stays well under
 * DynamoDB's 400 KB item limit (100 x MAX_STEERING_CHARS plus the folded
 * record). Messages past it fold into one last record.
 */
export const MAX_STEERING_RECORDS = 100;

/** Id of the record the messages past MAX_STEERING_RECORDS fold into. */
export const STEERING_OVERFLOW_ID = "steering-overflow";

/** Plain text, not a login: the notice never mentions it. */
export const STEERING_OVERFLOW_AUTHOR = "later messages";

/** The most folded message ids the overflow record remembers. */
export const MAX_STEERING_FOLDED_IDS = 500;

/** The most characters the folded record keeps. */
export const MAX_STEERING_OVERFLOW_CHARS = 20_000;

/** Continuations after a run's time limit before Kado stops and asks. */
export const MAX_TIME_LIMIT_HANDBACKS = 4;

/**
 * Runs lost before they finished (the machine stopped without handing the
 * work back) before Kado stops retrying. Each lost run costs a whole agent
 * run's tokens, and the same task usually loses the next one the same way.
 */
export const MAX_LOST_ATTEMPTS = 3;

/** The outbox reason when a Sr Engineer takes over a Jr Engineer's task. */
export const SENIOR_TAKEOVER = "senior takeover";

/** A member's message to a running agent. */
export const SteeringRecord = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  at: z.string(),
  /**
   * The agent can't take it mid-run: it becomes feedback on the PR the run
   * opens. A live one the agent never got is treated the same at the end.
   */
  queued: z.boolean().optional(),
  /** On the overflow record: ids of the messages folded into it. */
  folded: z.array(z.string()).optional(),
});

export type SteeringRecord = z.infer<typeof SteeringRecord>;

export const AssignmentRecord = z.object({
  assignmentId: z.string(),
  taskId: z.string(),
  title: z.string(),
  instructions: z.string(),
  /** Its plan was approved, so its next question is a plain one. */
  planApproved: z.boolean().optional(),
  repository: z.string(),
  baseRef: z.string(),
  requiredCapabilities: z.array(z.string()),
  agentProfile: z.string().optional(),
  /** Older records predate the field and are code. */
  kind: AssignmentKind.optional(),
  /** The pool its owner was assigned to when the task arrived. */
  poolId: z.string().optional(),
  /** How big the job is, which picked the pool. */
  size: TaskSize.optional(),
  state: AssignmentStateSchema,
  generation: z.number(),
  leaseOwner: z.string().optional(),
  leaseExpiresAt: z.string().optional(),
  currentAttemptId: z.string().optional(),
  cancelRequested: z.boolean().optional(),
  /** The run's agent takes steering messages while it works. */
  steerable: z.boolean().optional(),
  /** Members' messages sent while the run went, oldest first. */
  steering: z.array(SteeringRecord).optional(),
  /** The guard refused one of the run's actions; the run stops with it. */
  guardDenied: GuardDenial.optional(),
  /**
   * What a person allowed of what the outbound scan held in this run's
   * publish: each held part's fingerprint, so nothing else gets past.
   */
  outboundAllowed: z.array(z.string()).optional(),
  reason: z.string().optional(),
  source: SourceRef,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The question the worker is waiting on, and the answer once given. */
  question: z.string().optional(),
  answer: z.string().optional(),
  /** Who gave that answer. */
  answeredBy: z.string().optional(),
  /** The agent's session, saved when a question went unanswered. */
  sessionRef: z.string().optional(),
  sessionAgent: z.string().optional(),
  sessionId: z.string().optional(),
  tier: ModelSize.optional(),
  model: z.string().optional(),
  /** Repositories checked out beside `repository`. */
  workspace: z.array(WorkspaceRepository).optional(),
  /**
   * Work in progress an earlier attempt handed back, per repository: the
   * next attempt starts from it. Set when it was requeued with some.
   */
  continueFrom: z
    .array(
      WorkspaceChanges.pick({
        repository: true,
        headSha: true,
        baseSha: true,
        commitsRef: true,
      }),
    )
    .optional(),
  /** Runs of it that reached their time limit and continued. */
  timeLimitHandbacks: z.number().optional(),
  /**
   * Runs of it whose machine stopped before they finished, without handing
   * the work back (a crash, a lost container): each one is a whole agent run.
   */
  lostAttempts: z.number().optional(),
  /** Images the task came with; `ref` is where the bytes are kept. */
  attachments: z.array(StoredAttachment).optional(),
  /** A QA run's steps and notes from the person who asked. */
  qaPlan: QaPlan.optional(),
  /** Pinned delivery workflow version and derived lifecycle policy for this task. */
  workflow: PinnedDeliveryWorkflow.optional(),
  /** The notes its instructions carry, with versions or checksums. */
  memorySources: z.array(MemorySource).optional(),
  /** Continuing an assignment that stopped to ask a question. */
  resume: AssignmentSpec.shape.resume
    .unwrap()
    .safeExtend({
      /** The assignment whose saved session this resumes. */
      sessionFrom: z.string().optional(),
    })
    .optional(),
  /** What its runs cost together, as they reported it. */
  costUsd: z.number().optional(),
  /** What its runs generated with the image tool, and what that cost. */
  imageCount: z.number().optional(),
  imageBytes: z.number().optional(),
  imageCostUsd: z.number().optional(),
  /**
   * Held off the queue since then, because its organization reached its
   * monthly cap; it goes back when the cap is raised or the month turns.
   */
  heldAt: z.string().optional(),
  /** The role it's in, as it was when the work was asked for. */
  role: RoleDefinition.optional(),
  /**
   * What the organization's config said for it then: the models it may run
   * on in the order to try them, its image for the role, and its
   * free-first head start.
   */
  models: z.array(StoredOrgModel).optional(),
  roleImage: z.string().optional(),
  freeHeadStartMs: z.number().optional(),
  /** A Jr Engineer failed at it: only a Sr Engineer takes it, and why. */
  seniorOnly: z.boolean().optional(),
  takeover: z.string().optional(),
  /**
   * The current lease: its role's name, the agent the worker runs it on
   * (`local` for its own model), the local model, and whether a pool
   * member took it.
   */
  leaseRole: z.string().optional(),
  leaseAgent: z.string().optional(),
  leaseModel: z.string().nullish(),
  byMember: z.boolean().optional(),
});

export type AssignmentRecord = z.infer<typeof AssignmentRecord>;

export const isUnansweredReconcileWait = (active: AssignmentRecord) =>
  active.state === "reconciliation_required" &&
  Boolean(active.question) &&
  active.answer === undefined;

export const isLiveAnswerable = (
  active: AssignmentRecord | undefined,
): active is AssignmentRecord =>
  Boolean(
    active &&
    (active.state === "waiting_for_input" || isUnansweredReconcileWait(active)),
  );

export const AddAssignmentInput = z.strictObject({
  ...AssignmentRecord.pick({
    source: true,
    title: true,
    instructions: true,
    baseRef: true,
    workspace: true,
    agentProfile: true,
    resume: true,
    attachments: true,
    seniorOnly: true,
    takeover: true,
    role: true,
  }).shape,
  /** Another repository of the task's, such as a workspace PR's; the first one's otherwise. */
  repository: AssignmentRecord.shape.repository.optional(),
});

export type AddAssignmentInput = z.infer<typeof AddAssignmentInput>;

export const STEERABLE_STATES = new Set([
  "queued",
  "claimed",
  "running",
  "waiting_for_input",
  "reconciliation_required",
]);
