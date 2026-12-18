import {
  AssignmentKind,
  AssignmentStateSchema,
  ModelSize,
  PinnedDeliveryWorkflow,
  QaPlan,
  RoleDefinition,
} from "@kado/protocol";
import { z } from "zod";
import { MemorySource } from "../../memory-provider";
import { SourceRef, StoredAttachment, WorkspaceRepository } from "./common";

export const CreateTaskInput = z.object({
  source: SourceRef,
  /**
   * The task a conversation pointed at when the caller decided to start
   * (none if it had no pointer). The start only goes through if the pointer
   * still says so, so two deliveries starting the same issue make one task.
   */
  expectConversation: z
    .object({ name: z.string(), taskId: z.string().optional() })
    .optional(),
  title: z.string(),
  instructions: z.string(),
  repository: z.string(),
  baseRef: z.string().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  agentProfile: z.string().optional(),
  /** "compact" runs on a cloud worker with no checkout; "converse" too, or on an opted-in laptop. */
  kind: AssignmentKind.optional(),
  /** How much model it needs, and a model asked for by name. */
  tier: ModelSize.optional(),
  model: z.string().optional(),
  /**
   * Repositories checked out beside this one. Left out, a code task gets
   * the repository's related ones from its settings.
   */
  workspace: z.array(WorkspaceRepository).optional(),
  /** Images from where it was asked for, already saved. */
  attachments: z.array(StoredAttachment).optional(),
  /**
   * The role it's in, as the router picked it from the organization's
   * roles. Left out, the built-in (or the organization's role replacing
   * it) its kind and size call for.
   */
  role: RoleDefinition.optional(),
  /** A QA run's steps and notes from the person who asked. */
  qaPlan: QaPlan.optional(),
  /** Pinned delivery workflow version and derived lifecycle policy for this task. */
  workflow: PinnedDeliveryWorkflow.optional(),
  /**
   * The notes its instructions carry, when they came from a provider with
   * its own versions (a ContextNest nest): which, and at what version or
   * checksum. Kept on the assignment; never sent to the worker.
   */
  memorySources: z.array(MemorySource).optional(),
});

export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

export interface CreateTaskResult {
  readonly taskId: string;
  readonly assignmentId: string;
  readonly duplicate: boolean;
}

export const OutboxRecord = z.object({
  outboxId: z.string(),
  taskId: z.string(),
  assignmentId: z.string(),
  state: AssignmentStateSchema,
  reason: z.string().optional(),
  detail: z.record(z.string(), z.string()).optional(),
  source: SourceRef,
  createdAt: z.string(),
  deliveredAt: z.string().optional(),
  /** Deliveries started, counted before each so a timeout counts too. */
  deliveryAttempts: z.number().optional(),
  /** Given up on after too many attempts; off the redrive index. */
  parkedAt: z.string().optional(),
  parkedReason: z.string().optional(),
});

export type OutboxRecord = z.infer<typeof OutboxRecord>;

/** Why a task is an urgent check-in item. */
export const UrgentRecord = z.object({
  kind: z.enum(["gave_up", "guard_stop"]),
  assignmentId: z.string(),
  reason: z.string(),
  at: z.string(),
});

export type UrgentRecord = z.infer<typeof UrgentRecord>;

export const WaitingRecord = z.object({
  assignmentId: z.string(),
  question: z.string(),
  /** The saved work's commit on GitHub; absent when nothing had changed. */
  fromSha: z.string().optional(),
  /** What the work's changes are measured from. */
  diffBase: z.string().optional(),
  /** The same for each of the workspace's other repositories that changed. */
  workspace: z
    .array(
      z.object({
        repository: z.string(),
        fromSha: z.string(),
        diffBase: z.string(),
      }),
    )
    .optional(),
  agent: z.string().optional(),
  sessionId: z.string().optional(),
  hasSession: z.boolean(),
  /**
   * Issues and PRs (`owner/repo#N`) the run is waiting on instead of a
   * person: when they've all landed, Kado answers for itself and carries on.
   */
  on: z.array(z.string()).optional(),
  /**
   * They've all landed, and it waits only for room in the working column,
   * which is looked at every minute rather than with the slower sweep.
   */
  landed: z.boolean().optional(),
});

export type WaitingRecord = z.infer<typeof WaitingRecord>;

export const TaskRecord = z.object({
  taskId: z.string(),
  title: z.string(),
  source: SourceRef,
  assignmentIds: z.array(z.string()),
  createdAt: z.string(),
  statusCommentId: z.string().optional(),
  /** The rule the guard last stopped this task's run under, to spot a repeat. */
  guardStopRule: z.string().optional(),
  /** The assignment that stop belongs to, so a redelivery isn't a repeat. */
  guardStopAssignmentId: z.string().optional(),
  /**
   * Work the Lead couldn't unstick: a worker that gave up, or a guard stop
   * it couldn't resolve. The check-in reports it as urgent until the work
   * moves again.
   */
  urgent: UrgentRecord.optional(),
  pullRequestUrl: z.string().optional(),
  pullRequestNumber: z.number().optional(),
  /**
   * The task's PRs in the workspace's other repositories, such as a shared
   * library's, by link. The task's own PR is `pullRequestUrl`.
   */
  workspacePullRequests: z.array(z.string()).optional(),
  /** The commit pushed onto someone's PR, when the change went there. */
  pushedSha: z.string().optional(),
  /** A check-in's top-level Slack post, once it has one. */
  checkinTs: z.string().optional(),
  /**
   * Everything in the status reply after its first line, for surfaces such as
   * Slack that rewrite the whole message to change that line.
   */
  statusRest: z.string().optional(),
  /**
   * A question nobody answered while the machine waited. The work is saved
   * at `fromSha` (or not changed yet), and the answer continues it.
   */
  waiting: WaitingRecord.optional(),
  /** When the card was moved to the blocked column to wait on a person. */
  blockedAt: z.string().optional(),
  /** Delivery workflow version and policy pinned when this task started. */
  workflow: PinnedDeliveryWorkflow.optional(),
});

export type TaskRecord = z.infer<typeof TaskRecord>;
