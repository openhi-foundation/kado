import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  ACTIVE_STATES,
  OrgSettings,
  StoredBoardSettings,
  StoredOrgSettings,
  classifyOutcome,
  isTerminal,
  stateAfterLeaseExpiry,
  type AssignmentKind,
  TASK_SIZES,
  type AssignmentSpec,
  type QaPlan,
  type PinnedDeliveryWorkflow,
  MAX_DIRECT_BYTES,
  isAwsEgressName,
  type AttachmentDownload,
  type AttachmentInfo,
  type TaskSize,
  type UploadSlot,
  type AssignmentState,
  type ClaimRequest,
  type ClaimResponse,
  type EnrollRequest,
  type EnrollResponse,
  type EventsRequest,
  type EventsResponse,
  type HeartbeatResponse,
  type GuardDenial,
  type RunGuardInfo,
  type ModelCatalog,
  type ModelTier,
  type PartialDownload,
  type SessionDownload,
  type SessionUpload,
  type WaitRequest,
  type LeaseRef,
  MAX_STEERING_CHARS,
  type StartRequest,
  labelsAskForBrowser,
  type ReconcileRequest,
  type ReconcileResponse,
  type PoolSettings,
  type BoardSettings,
  type RepositorySettings,
  type SlackChannelSettings,
  type SlackWorkspaceSettings,
  type ResultRequest,
  type ResultResponse,
  type Screenshot,
  type Versions,
  type WorkerKind,
  type ModelReport,
  type OrgSpend,
  type RateLookup,
  type Usage,
  type LocalOutcome,
  type LocalModelStatus,
  type RoleDefinition,
  type ContainerStatus,
  type ModelSize,
  type OrgModel,
  conversationSlotsOf,
  builtInRole,
  approachFor,
  effectiveConfig,
  comparisonModel,
  modelsFor,
  sizeNeeded,
  tierOfSize,
  LOCAL_AGENT,
  LOCAL_WINDOW,
  localMostlyFailed,
  SR_ENGINEER,
  parseRoleFile,
  type OrgConfig,
  type OrgWorkflows,
  type Connection,
  type ConnectionProvider,
  type ConnectRequest,
  type FigmaWriteScope,
  type MigrationReport,
  PLAN_MARKER,
  type ImageUse,
  planDecision,
  planFeedbackPrompt,
  planPending,
  leadBudgetUsd,
  leadNearBudget,
} from "@kado/protocol";
import type { ArtifactStore } from "./artifacts";
import type { ChatMessage } from "./assistant/model";
import { saveImages, type FoundImage, type SkippedFile } from "./attachments";
import type { MonthBill } from "./billing";
import {
  atCap,
  BUDGET_HOLD,
  DEFAULT_MONTHLY_CAP_USD,
  dayGap,
  holdLine,
  monthOf,
  orgOf,
  WARN_AT,
  type DayGap,
} from "./budget";
import type { CheckinReport } from "./checkins/changes";
import {
  cancelledIndexes,
  CoordinatorError,
  isConditionalFailure,
} from "./errors";
import {
  formatNotesToken,
  formatWorkerToken,
  newId,
  newSecret,
  parseNotesToken,
  parseWorkerToken,
  safeEqual,
  sha256,
} from "./ids";
import type { IngressEnvelope } from "./ingress";
import { KadoOrgs, orgOfOne, type KadoOrgScope } from "./kado-orgs";
import type { SuggestedReviewer } from "./memory";
import type { MemorySource } from "./memory-provider";
import { buildModelReport } from "./model-report";
import { priceUsage } from "./models/pricing";
import {
  capabilitiesOf,
  defaultRoleName,
  headStartOf,
  imageForRole,
  isJuniorRun,
  localAvailable,
  localImageForRole,
  modelsOfWork,
  pickRun,
  prefersFree,
  parseOrgConfig,
  parseOrgWorkflows,
  roleError,
  RoleCatalog,
  roleOfWork,
  type OrgFiles,
  type OrgRoles,
} from "./roles";
import {
  EVENT_RETENTION_DAYS,
  INDEX,
  itemsOfType,
  key,
  queueFor,
  TABLE_KEYS,
} from "./table";

export interface CoordinatorOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly artifacts: ArtifactStore;
  readonly leaseMs?: number;
  readonly idlePollMs?: number;
  readonly now?: () => Date;
  /** Each organization's monthly cap in dollars until one is set for it. */
  readonly defaultMonthlyCapUsd?: number;
  /**
   * The provider's published rates for each kind of token, to price what
   * a model used. Without them a cost is what the agent reported.
   */
  readonly rates?: RateLookup;
}

export interface SourceRef {
  readonly kind: string;
  readonly deliveryId: string;
  readonly link?: string;
  /** What the integration needs to reply, such as repository and issue. */
  readonly context?: Record<string, string | number>;
}

/**
 * Where the newest QA run of something is found: an issue or PR (by its
 * node id, as `github:<id>`) or a Slack thread it was asked for in. Kept
 * apart from the conversation's own pointer, so a QA run never takes a
 * thread or issue over from the work it's about.
 */
export const qaConversation = (conversation: string) => `qa:${conversation}`;

/**
 * The conversations a task is on: where it was asked for, and its GitHub
 * issue when it has one, so a reply in either reaches it. A QA run is
 * found from what it tests.
 */
export const conversationsOf = (source: SourceRef): Array<string> => {
  const c = source.context ?? {};
  const found = new Set<string>();
  if (c.conversation) found.add(String(c.conversation));
  if (c.issueNodeId) found.add(`github:${String(c.issueNodeId)}`);
  if (c.qaNodeId) found.add(qaConversation(`github:${String(c.qaNodeId)}`));
  return [...found];
};

export interface CreateTaskInput {
  readonly source: SourceRef;
  /**
   * The task a conversation pointed at when the caller decided to start
   * (none if it had no pointer). The start only goes through if the pointer
   * still says so, so two deliveries starting the same issue make one task.
   */
  readonly expectConversation?: {
    readonly name: string;
    readonly taskId?: string;
  };
  readonly title: string;
  readonly instructions: string;
  readonly repository: string;
  readonly baseRef?: string;
  readonly requiredCapabilities?: ReadonlyArray<string>;
  readonly agentProfile?: string;
  /** "compact" runs on a cloud worker with no checkout; "converse" too, or on an opted-in laptop. */
  readonly kind?: AssignmentKind;
  /** How much model it needs, and a model asked for by name. */
  readonly tier?: ModelTier;
  readonly model?: string;
  /**
   * Repositories checked out beside this one. Left out, a code task gets
   * the repository's related ones from its settings.
   */
  readonly workspace?: ReadonlyArray<WorkspaceRepository>;
  /** Images from where it was asked for, already saved. */
  readonly attachments?: ReadonlyArray<StoredAttachment>;
  /**
   * The role it's in, as the router picked it from the organization's
   * roles. Left out, the built-in (or the organization's role replacing
   * it) its kind and size call for.
   */
  readonly role?: RoleDefinition;
  /** A QA run's steps and notes from the person who asked. */
  readonly qaPlan?: QaPlan;
  /** Pinned delivery workflow version and derived lifecycle policy for this task. */
  readonly workflow?: PinnedDeliveryWorkflow;
  /**
   * The notes its instructions carry, when they came from a provider with
   * its own versions (a ContextNest nest): which, and at what version or
   * checksum. Kept on the assignment; never sent to the worker.
   */
  readonly memorySources?: ReadonlyArray<MemorySource>;
}

/** An image saved as an artifact, and what the worker is told about it. */
export interface StoredAttachment extends AttachmentInfo {
  readonly ref: string;
}

/** Another repository in a run's workspace, at its own base. */
export interface WorkspaceRepository {
  readonly repository: string;
  readonly baseRef: string;
  readonly note: string;
  /** Continuing saved work: what its changes are measured from. */
  readonly diffBase?: string;
}

/** A workspace repository's changes from one attempt. */
export interface WorkspaceChanges {
  readonly repository: string;
  readonly commitsRef: string;
  readonly changesRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly branch: string;
}

export interface CreateTaskResult {
  readonly taskId: string;
  readonly assignmentId: string;
  readonly duplicate: boolean;
}

export interface WorkerRecord {
  readonly workerId: string;
  readonly machineName: string;
  readonly platform: string;
  readonly versions: Versions;
  /** Older records predate the field and are laptops. */
  readonly kind?: WorkerKind;
  /** Pool workers claim only their pool's work; others claim unrouted work. */
  readonly poolId?: string;
  readonly slot?: number;
  readonly tokenHash: string;
  readonly revokedAt?: string;
  readonly enrolledAt: string;
  /** Organizations whose conversations this laptop answers, and when it last asked for work. */
  readonly conversationsFor?: Array<string>;
  readonly polledAt?: string;
  /**
   * The pool an operator added this computer to: it takes that pool's work
   * for any of its owners' repositories, for roles at `levels`, and on its
   * own model when `local` isn't false. Never `poolId`, which only Kado's
   * own containers have, so it never gets QA logins.
   */
  readonly memberOf?: string;
  /** Model sizes; older records may hold tier names, read as sizes. */
  readonly levels?: Array<ModelSize>;
  readonly local?: boolean;
  /** As the worker last said: its container runtime, which members need. */
  readonly container?: ContainerStatus;
  /** As the worker last said: paused for other work, and its local model. */
  readonly paused?: boolean;
  readonly pausedReason?: string;
  readonly localModel?: LocalModelStatus;
}

export interface AssignmentRecord {
  readonly assignmentId: string;
  readonly taskId: string;
  readonly title: string;
  readonly instructions: string;
  /** Its plan was approved, so its next question is a plain one. */
  readonly planApproved?: boolean;
  readonly repository: string;
  readonly baseRef: string;
  readonly requiredCapabilities: Array<string>;
  readonly agentProfile?: string;
  /** Older records predate the field and are code. */
  readonly kind?: AssignmentKind;
  /** The pool its owner was assigned to when the task arrived. */
  readonly poolId?: string;
  /** How big the job is, which picked the pool. */
  readonly size?: TaskSize;
  readonly state: AssignmentState;
  readonly generation: number;
  readonly leaseOwner?: string;
  readonly leaseExpiresAt?: string;
  readonly currentAttemptId?: string;
  readonly cancelRequested?: boolean;
  /** The run's agent takes steering messages while it works. */
  readonly steerable?: boolean;
  /** Members' messages sent while the run went, oldest first. */
  readonly steering?: Array<SteeringRecord>;
  /** The guard refused one of the run's actions; the run stops with it. */
  readonly guardDenied?: GuardDenial;
  /**
   * What a person allowed of what the outbound scan held in this run's
   * publish: each held part's fingerprint, so nothing else gets past.
   */
  readonly outboundAllowed?: ReadonlyArray<string>;
  readonly reason?: string;
  readonly source: SourceRef;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The question the worker is waiting on, and the answer once given. */
  readonly question?: string;
  readonly answer?: string;
  /** Who gave that answer. */
  readonly answeredBy?: string;
  /** The agent's session, saved when a question went unanswered. */
  readonly sessionRef?: string;
  readonly tier?: ModelTier;
  readonly model?: string;
  /** Repositories checked out beside `repository`. */
  readonly workspace?: ReadonlyArray<WorkspaceRepository>;
  /**
   * Work in progress an earlier attempt handed back, per repository: the
   * next attempt starts from it. Set when it was requeued with some.
   */
  readonly continueFrom?: ReadonlyArray<{
    readonly repository: string;
    readonly headSha: string;
    readonly baseSha: string;
    readonly commitsRef: string;
  }>;
  /** Runs of it that reached their time limit and continued. */
  readonly timeLimitHandbacks?: number;
  /**
   * Runs of it whose machine stopped before they finished, without handing
   * the work back (a crash, a lost container): each one is a whole agent run.
   */
  readonly lostAttempts?: number;
  /** Images the task came with; `ref` is where the bytes are kept. */
  readonly attachments?: ReadonlyArray<StoredAttachment>;
  /** A QA run's steps and notes from the person who asked. */
  readonly qaPlan?: QaPlan;
  /** Pinned delivery workflow version and derived lifecycle policy for this task. */
  readonly workflow?: PinnedDeliveryWorkflow;
  /** The notes its instructions carry, with versions or checksums. */
  readonly memorySources?: ReadonlyArray<MemorySource>;
  /** Continuing an assignment that stopped to ask a question. */
  readonly resume?: NonNullable<AssignmentSpec["resume"]> & {
    /** The assignment whose saved session this resumes. */
    readonly sessionFrom?: string;
  };
  /** What its runs cost together, as they reported it. */
  readonly costUsd?: number;
  /** What its runs generated with the image tool, and what that cost. */
  readonly imageCount?: number;
  readonly imageBytes?: number;
  readonly imageCostUsd?: number;
  /**
   * Held off the queue since then, because its organization reached its
   * monthly cap; it goes back when the cap is raised or the month turns.
   */
  readonly heldAt?: string;
  /** The role it's in, as it was when the work was asked for. */
  readonly role?: RoleDefinition;
  /**
   * What the organization's config said for it then: the models it may run
   * on in the order to try them, its image for the role, and its
   * free-first head start.
   */
  readonly models?: ReadonlyArray<OrgModel>;
  readonly roleImage?: string;
  readonly freeHeadStartMs?: number;
  /** A Jr Engineer failed at it: only a Sr Engineer takes it, and why. */
  readonly seniorOnly?: boolean;
  readonly takeover?: string;
  /**
   * The current lease: its role's name, the agent the worker runs it on
   * (`local` for its own model), the local model, and whether a pool
   * member took it.
   */
  readonly leaseRole?: string;
  readonly leaseAgent?: string;
  readonly leaseModel?: string;
  readonly byMember?: boolean;
}

export interface AttemptRecord {
  readonly assignmentId: string;
  readonly attemptId: string;
  readonly workerId: string;
  readonly generation: number;
  readonly claimedAt: string;
  /** The notes lookup token's hash; the token itself is never stored. */
  readonly notesTokenHash?: string;
  readonly result?: ResultRequest["outcome"];
  readonly provenance?: ResultRequest["provenance"];
  /** Ids of the steering messages the agent was handed while it ran. */
  readonly steeringDelivered?: Array<string>;
  /** The pictures the run generated, when it did. */
  readonly images?: { readonly count: number; readonly costUsd: number };
  readonly commitsRef?: string;
  readonly changesRef?: string;
  /** Work in progress saved when this attempt was handed back unfinished. */
  readonly partialCommitsRef?: string;
  readonly partialChangesRef?: string;
  readonly partialHeadSha?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly branch?: string;
  /** Changes in the workspace's other repositories. */
  readonly workspaceChanges?: ReadonlyArray<WorkspaceChanges>;
  /** Their work in progress, when this attempt was handed back unfinished. */
  readonly partialWorkspace?: ReadonlyArray<WorkspaceChanges>;
  /** A QA run's screenshots, in its upload slots until delivery posts them. */
  readonly screenshots?: ReadonlyArray<Screenshot>;
  readonly finishedAt?: string;
  readonly abandonedAt?: string;
  /** What the run used, when its worker said. */
  readonly usage?: Usage;
  /** When the run was counted toward its organization's monthly spend. */
  readonly countedAt?: string;
  /**
   * The role it was taken in and its display name, the agent the
   * coordinator picked, and the local model it ran on.
   */
  readonly role?: string;
  readonly roleName?: string;
  readonly agent?: string;
  /** The organization's model it ran on, by name, and the model's id. */
  readonly modelName?: string;
  readonly model?: string;
}

export interface OutboxRecord {
  readonly outboxId: string;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly state: AssignmentState;
  readonly reason?: string;
  readonly detail?: Record<string, string>;
  readonly source: SourceRef;
  readonly createdAt: string;
  readonly deliveredAt?: string;
  /** Deliveries started, counted before each so a timeout counts too. */
  readonly deliveryAttempts?: number;
  /** Given up on after too many attempts; off the redrive index. */
  readonly parkedAt?: string;
  readonly parkedReason?: string;
}

export interface TaskRecord {
  readonly taskId: string;
  readonly title: string;
  readonly source: SourceRef;
  readonly assignmentIds: Array<string>;
  readonly createdAt: string;
  readonly statusCommentId?: string;
  /** The rule the guard last stopped this task's run under, to spot a repeat. */
  readonly guardStopRule?: string;
  /** The assignment that stop belongs to, so a redelivery isn't a repeat. */
  readonly guardStopAssignmentId?: string;
  /**
   * Work the Lead couldn't unstick: a worker that gave up, or a guard stop
   * it couldn't resolve. The check-in reports it as urgent until the work
   * moves again.
   */
  readonly urgent?: UrgentRecord;
  readonly pullRequestUrl?: string;
  readonly pullRequestNumber?: number;
  /**
   * The task's PRs in the workspace's other repositories, such as a shared
   * library's, by link. The task's own PR is `pullRequestUrl`.
   */
  readonly workspacePullRequests?: Array<string>;
  /** The commit pushed onto someone's PR, when the change went there. */
  readonly pushedSha?: string;
  /** A check-in's top-level Slack post, once it has one. */
  readonly checkinTs?: string;
  /**
   * Everything in the status reply after its first line, for surfaces such as
   * Slack that rewrite the whole message to change that line.
   */
  readonly statusRest?: string;
  /**
   * A question nobody answered while the machine waited. The work is saved
   * at `fromSha` (or not changed yet), and the answer continues it.
   */
  readonly waiting?: WaitingRecord;
  /** Delivery workflow version and policy pinned when this task started. */
  readonly workflow?: PinnedDeliveryWorkflow;
}

/** Why a task is an urgent check-in item. */
export interface UrgentRecord {
  readonly kind: "gave_up" | "guard_stop";
  readonly assignmentId: string;
  readonly reason: string;
  readonly at: string;
}

export interface WaitingRecord {
  readonly assignmentId: string;
  readonly question: string;
  /** The saved work's commit on GitHub; absent when nothing had changed. */
  readonly fromSha?: string;
  /** What the work's changes are measured from. */
  readonly diffBase?: string;
  /** The same for each of the workspace's other repositories that changed. */
  readonly workspace?: ReadonlyArray<{
    readonly repository: string;
    readonly fromSha: string;
    readonly diffBase: string;
  }>;
  readonly agent?: string;
  readonly sessionId?: string;
  readonly hasSession: boolean;
  /**
   * Issues and PRs (`owner/repo#N`) the run is waiting on instead of a
   * person: when they've all landed, Kado answers for itself and carries on.
   */
  readonly on?: ReadonlyArray<string>;
  /**
   * They've all landed, and it waits only for room in the working column,
   * which is looked at every minute rather than with the slower sweep.
   */
  readonly landed?: boolean;
}

/** AWS resources the provisioner made for a pool, recorded as it makes them. */
export interface PoolResources {
  readonly roleArn?: string;
  readonly accessPointId?: string;
  readonly accessPointArn?: string;
  /**
   * The pool's tool cache, through its own access point and mount, so the
   * agent can write to it without reaching the journals.
   */
  readonly toolsAccessPointId?: string;
  readonly toolsAccessPointArn?: string;
  readonly secretArn?: string;
  readonly taskDefinitionArn?: string;
  /** Image and size the task definition was registered for. */
  readonly fingerprint?: string;
  /**
   * Task definitions for roles' own images, by image: the same family,
   * another image, for containers started for those roles' work.
   */
  readonly imageTaskDefinitions?: Record<
    string,
    { readonly arn: string; readonly fingerprint: string }
  >;
  /** Worker id per slot; tokens live only in the pool's secret. */
  readonly slotWorkers?: Record<string, string>;
  /** Containers running at the provisioner's last pass. */
  readonly running?: number;
  readonly checkedAt?: string;
}

export interface PoolRecord extends PoolSettings {
  readonly poolId: string;
  /** "removing" until the provisioner has taken its resources down. */
  readonly status: "active" | "removing";
  readonly resources: PoolResources;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SlackWorkspaceRecord extends SlackWorkspaceSettings {
  readonly team: string;
  readonly updatedAt: string;
}

export interface SlackChannelRecord extends SlackChannelSettings {
  readonly team: string;
  readonly channel: string;
  readonly updatedAt: string;
}

/** What check-ins did about one issue or PR. */
export interface CheckinItemRecord {
  readonly item: string;
  readonly lastNudgeAt?: string;
  /** The newest actions first, a few kept for the agent and for people. */
  readonly actions: Array<{ action: string; at: string; detail?: string }>;
}

/** Something a person told Kado to remember in a channel. */
export interface ChannelNote {
  readonly id: string;
  readonly text: string;
  /** Who said it: a GitHub login, or a Slack name. */
  readonly by: string;
  readonly at: string;
}

/** Notes kept per channel, and the longest one. */
export const MAX_CHANNEL_NOTES = 30;
export const MAX_CHANNEL_NOTE_CHARS = 600;

/**
 * Where a held action's question was asked, and so where its answer is
 * posted: a GitHub issue or PR, or a Slack thread.
 */
export type HeldWhere =
  | {
      readonly kind: "github";
      readonly installationId: number;
      readonly repository: string;
      readonly number: number;
    }
  | {
      readonly kind: "slack";
      readonly team: string;
      readonly channel: string;
      readonly threadTs: string;
    };

/** What sending a held action takes, once a person allows it. */
export type HeldSend =
  /** One of Kado's tools, called by a run's agent. */
  | {
      readonly kind: "tool";
      readonly tool: string;
      readonly input: Record<string, unknown>;
    }
  /** A GitHub post, sent again with its own fields where the notice went. */
  | {
      readonly kind: "github";
      readonly installationId: number;
      readonly method: string;
      readonly path: string;
      readonly fields: Record<string, unknown>;
      readonly repository?: string;
    }
  /** A Slack post, put back in place of the notice. */
  | {
      readonly kind: "slack";
      readonly team: string;
      readonly channel: string;
      readonly ts: string;
      readonly fields: Record<string, unknown>;
    }
  /** A run's publish (its PR, or saved work), delivered again. */
  | {
      readonly kind: "redeliver";
      readonly outbox: OutboxRecord;
      /** The held part a person may allow; nothing else in the publish. */
      readonly fingerprint: string;
    };

/** Something the guard held for a person to allow or deny. */
export interface HeldRecord {
  readonly id: string;
  /** The run it came from, when it came from one. */
  readonly assignmentId?: string;
  /** The rule that held it and why, never the value it found. */
  readonly rule: string;
  readonly reason: string;
  /** What it was, as the question showed it: "a comment on acme/app#12". */
  readonly what: string;
  readonly where?: HeldWhere;
  readonly send: HeldSend;
  readonly createdAt: string;
  /** Dropped if nobody decides by then. */
  readonly expiresAt: string;
}

const heldOf = (item: Record<string, unknown>): HeldRecord => {
  const rest = strip(item) as Record<string, unknown>;
  return {
    ...(rest as unknown as HeldRecord),
    send: JSON.parse(String(rest.send)) as HeldSend,
  };
};

/** A change the assistant proposed, for a person to confirm with a button. */
export interface ProposalRecord {
  readonly id: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly summary: string;
  readonly team: string;
  readonly channel: string;
  readonly threadTs: string;
  /** The Slack person it was proposed to. */
  readonly user: string;
  readonly createdAt: string;
}

/** One of an organization's roles, as set: its markdown and what Kado read from it. */
export interface OrgRoleRecord {
  readonly owner: string;
  readonly name: string;
  /** The markdown as given, frontmatter and body. */
  readonly text: string;
  readonly role: RoleDefinition;
  readonly updatedAt: string;
  /** Who set it: a GitHub login, or "admin" through the admin API. */
  readonly updatedBy?: string;
}

/** An organization's models and their settings, as set: the YAML and what Kado read from it. */
export interface OrgModelsRecord {
  readonly owner: string;
  readonly text: string;
  readonly config: OrgConfig;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

/** An organization's workflow registry, as set: the text and what Kado read from it. */
export interface OrgWorkflowsRecord {
  readonly owner: string;
  readonly text: string;
  readonly config: OrgWorkflows;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

/** A GitHub organization linked to the Slack workspace that directs it. */
export interface OrgLinkRecord {
  readonly org: string;
  readonly team: string;
  /** Who linked it, by GitHub login. */
  readonly linkedBy: string;
  readonly linkedAt: string;
}

/** Where a workspace's onboarding conversation stands, and with whom. */
export interface OnboardingRecord {
  readonly team: string;
  /** The Slack user onboarding the workspace, and their DM with Kado. */
  readonly user: string;
  readonly channel: string;
  readonly step: "link" | "orgs" | "install" | "runtime" | "done";
  /** Organizations named but not linked yet. */
  readonly pending: Array<string>;
  readonly updatedAt: string;
}

/** Who a Slack person is on GitHub, proven by signing in once. */
export interface SlackUserRecord {
  readonly user: string;
  readonly login: string;
  /** The workspace they signed in from; missing on older records. */
  readonly team?: string;
  readonly linkedAt: string;
}

/**
 * Who a GitHub login is in Slack because someone said so, for mentions
 * only: it proves nothing and grants nothing.
 */
export interface SlackMentionRecord {
  readonly login: string;
  readonly user: string;
  readonly team: string;
  /** The Slack person who said so. */
  readonly by: string;
  readonly at: string;
}

/** How to mention a GitHub login in Slack, and how Kado knows. */
export interface SlackMention {
  readonly user: string;
  readonly how: "signed_in" | "told";
}

export interface OwnerRecord {
  readonly owner: string;
  /** Where every job runs that no size below names. */
  readonly poolId: string;
  /** A pool for each size of job, where the organization wants one. */
  readonly sizes?: Partial<Record<TaskSize, string>>;
  readonly updatedAt: string;
}

/**
 * How big a job is: conversation turns, check-ins and compactions are
 * small; a review or QA run is medium; code goes by the router's tier.
 */
export const taskSize = (
  kind: AssignmentKind | undefined,
  tier: ModelTier | undefined,
): TaskSize => {
  if (kind === "converse" || kind === "compact") return "small";
  if (kind === "review" || kind === "qa") return "medium";
  return tier === "small" ? "small" : tier === "large" ? "large" : "medium";
};

/**
 * The pool for a job of this size: the organization's pool for that size,
 * or the next larger one it has, or its default pool.
 */
export const poolForSize = (
  owner: Pick<OwnerRecord, "poolId" | "sizes">,
  size: TaskSize,
): { poolId: string; size: TaskSize } => {
  for (const candidate of TASK_SIZES.slice(TASK_SIZES.indexOf(size))) {
    const pool = owner.sizes?.[candidate];
    if (pool) return { poolId: pool, size: candidate };
  }
  return { poolId: owner.poolId, size };
};

/** Cards each worker may have in the working column at once. */
export const DRINKING_PER_WORKER = 2;

/** How full an organization's working column is, against its workers. */
export interface Drinking {
  /** Kado's issue work running, queued, or paused on a question. */
  readonly used: number;
  readonly limit: number;
}

/**
 * Kado's own work on an organization's issue, the kind a card follows:
 * not a follow-up, check fix or review on a PR, nor QA of merged work.
 */
const issueWork = (owner: string, context: unknown): boolean => {
  const c = (context ?? {}) as Record<string, unknown>;
  return (
    String(c.owner ?? "").toLowerCase() === owner.toLowerCase() &&
    c.issueNumber !== undefined &&
    !c.followUp &&
    !c.pullNumber &&
    !c.review &&
    !c.qa
  );
};

export interface RepositoryRecord {
  readonly name: string;
  readonly settings: RepositorySettings;
  readonly updatedAt: string;
}

/** A PR Kado opened for a task, and what was last done to match it. */
export interface PullRequestRecord {
  readonly repository: string;
  readonly number: number;
  readonly taskId: string;
  readonly installationId?: number;
  /** The head commit and phase Kado last brought everything in line with. */
  readonly applied?: { sha: string; phase: string; at: string };
  /** Closed or merged: nothing more to do. */
  readonly done?: boolean;
  /** What Kado is doing about failed checks, if any. */
  readonly fix?: FixRecord;
  /** Feedback from people on the PR, and the run answering it. */
  readonly followUp?: FollowUpRecord;
  /** Checks the run said it couldn't run; the PR isn't ready while any are listed. */
  readonly unverified?: ReadonlyArray<string>;
  /** Who the agent that wrote it thinks should review it, and why. */
  readonly reviewers?: ReadonlyArray<SuggestedReviewer>;
  /** When Kado asked for reviews once the PR was ready, and whom. */
  readonly reviewRequested?: {
    readonly at: string;
    readonly logins: Array<string>;
  };
  /** Opened by a Jr Engineer: the Reviewer reviews it before people are asked. */
  readonly junior?: JuniorPullRecord;
  /** The Lead's read of the PR's head commit, so each commit gets one. */
  readonly lead?: LeadPullRecord;
  /** The head commit a preview run was started for, so each gets one. */
  readonly preview?: { readonly sha: string; readonly assignmentId: string };
  /** The organization's model whose run opened it, by name and id. */
  readonly ran?: { readonly modelName?: string; readonly model?: string };
  /**
   * Whether its required checks all passed the first time they finished,
   * set once, for comparing models.
   */
  readonly checksFirstTry?: boolean;
  /** How many pieces of feedback from people it got, and their ids. */
  readonly touches?: number;
  readonly touchIds?: Array<string>;
  /** When GitHub opened it, to tell a card's first PR. */
  readonly openedAt?: string;
  /** When it merged, as GitHub says (else when Kado noticed). */
  readonly mergedAt?: string;
}

/** What the Lead concluded about a PR's head commit. */
export interface LeadPullRecord {
  readonly sha: string;
  /**
   * "ready": the checklist is met. "findings": sent back to the worker.
   * "escalate": what's left is a person's call. "skipped": the Lead did less
   * (near its share of the budget) and said so.
   */
  readonly state: "ready" | "findings" | "escalate" | "skipped";
  readonly at: string;
  /** Times the Lead sent findings back on this PR. */
  readonly rounds?: number;
  /** The note for the person who signs off, until it's posted. */
  readonly note?: string;
  readonly noted?: boolean;
}

/** A Jr Engineer's PR, the Reviewer's review, and whether a Sr Engineer took it over. */
export interface JuniorPullRecord {
  /** The local model it ran on, when it ran on one. */
  readonly model?: string;
  /** Run on a pool member's own model: its outcome counts toward the repository's record. */
  readonly local?: boolean;
  readonly review?: {
    readonly assignmentId: string;
    readonly sha: string;
    readonly state: "running" | "passed" | "blocking";
  };
  readonly takenOver?: { readonly at: string; readonly reason: string };
}

/** How local-model runs have done in one repository, and whether it still gets them. */
export interface LocalRunsRecord {
  readonly repository: string;
  /** Oldest first, the last few. */
  readonly recent: Array<LocalOutcome>;
  /** No local runs here since then, until reset or a local run succeeds. */
  readonly stoppedAt?: string;
  readonly updatedAt: string;
}

/** The most steering messages one run takes. */
const MAX_STEERING_MESSAGES = 20;

/**
 * The most steering records one assignment stores, so it stays well under
 * DynamoDB's 400 KB item limit (100 x MAX_STEERING_CHARS plus the folded
 * record). Messages past it fold into one last record.
 */
const MAX_STEERING_RECORDS = 100;

/** Id of the record the messages past MAX_STEERING_RECORDS fold into. */
const STEERING_OVERFLOW_ID = "steering-overflow";

/** Plain text, not a login: the notice never mentions it. */
export const STEERING_OVERFLOW_AUTHOR = "later messages";

/** The most folded message ids the overflow record remembers. */
const MAX_STEERING_FOLDED_IDS = 500;

/** The most characters the folded record keeps. */
const MAX_STEERING_OVERFLOW_CHARS = 20_000;

/** A member's message to a running agent. */
export interface SteeringRecord {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly at: string;
  /**
   * The agent can't take it mid-run: it becomes feedback on the PR the run
   * opens. A live one the agent never got is treated the same at the end.
   */
  readonly queued?: boolean;
  /** On the overflow record: ids of the messages folded into it. */
  readonly folded?: ReadonlyArray<string>;
}

/** One piece of feedback on a Kado PR. */
export interface Feedback {
  /** GitHub's id for the review or comment, so a redelivery isn't kept twice. */
  readonly id: string;
  /**
   * "conflict": the PR conflicts with its base branch, found by Kado.
   * "lead": what the Lead found reading the PR, sent back to the worker.
   */
  readonly kind: "review" | "review_comment" | "comment" | "conflict" | "lead";
  readonly author: string;
  /** From an automated reviewer, such as Bugbot: weigh it, don't obey it. */
  readonly bot?: boolean;
  readonly body: string;
  /** A review's verdict, such as CHANGES_REQUESTED. */
  readonly state?: string;
  readonly path?: string;
  readonly line?: number;
  readonly url?: string;
  readonly at: string;
}

/**
 * Feedback on a PR waiting for a run, the run answering some, and whether
 * the people on it asked Kado to stay out.
 */
export interface FollowUpRecord {
  readonly pending: Array<Feedback>;
  /** Start a run once this passes: a whole review lands as one run. */
  readonly dueAt?: string;
  readonly inFlight?: Array<Feedback>;
  readonly assignmentId?: string;
  /** The run whose answer was last posted, so a retry doesn't post again. */
  readonly handled?: string;
  readonly runs: number;
  readonly paused?: boolean;
  /** Paused by the follow-up cap, its feedback kept for when a person asks Kado back. */
  readonly overLimit?: boolean;
  /** The run asked a question; the next reply on the PR answers it. */
  readonly waiting?: boolean;
  /** Base commits Kado already tried to merge in, so a conflict it couldn't fix isn't retried forever. */
  readonly conflictsTried?: Array<string>;
  /**
   * Bumped on every write, so two writers can't both start from the same
   * record and one quietly undo the other.
   */
  readonly version?: number;
}

/**
 * Failed checks on a PR's head commit, and how far Kado has got with them:
 * an agent run is reading them, the failed jobs were rerun, or it asked for
 * help. A push by someone else starts over.
 */
export interface FixRecord {
  /** The head commit whose checks failed. */
  readonly sha: string;
  readonly state: "working" | "rerun" | "help";
  /** Agent runs on this PR since the last push by someone else. */
  readonly runs: number;
  /** Reruns of `sha`'s failed jobs. */
  readonly reruns: number;
  /** When the last rerun was asked for; failures from before it are old news. */
  readonly rerunAt?: string;
  /** Commits Kado pushed as fixes, so it knows them from anyone else's. */
  readonly pushed: Array<string>;
  /** The failed checks, so a rerun that passes can be remembered as a flake. */
  readonly checks?: Array<string>;
  readonly assignmentId?: string;
  /** The assignment whose decision was last acted on, so a retry doesn't again. */
  readonly handled?: string;
}

export interface AddAssignmentInput {
  readonly source: SourceRef;
  readonly title: string;
  readonly instructions: string;
  readonly baseRef: string;
  /** Another repository of the task's, such as a workspace PR's; the first one's otherwise. */
  readonly repository?: string;
  /**
   * Left out, the first assignment's workspace when it's the same
   * repository. Either way the repository's related repositories are added.
   */
  readonly workspace?: ReadonlyArray<WorkspaceRepository>;
  readonly agentProfile?: string;
  readonly resume?: AssignmentRecord["resume"];
  readonly attachments?: ReadonlyArray<StoredAttachment>;
  /** Only a Sr Engineer takes it, because a Jr Engineer failed at the task, and why. */
  readonly seniorOnly?: boolean;
  readonly takeover?: string;
  /** Its role; left out, the task's own for code, else its kind's default. */
  readonly role?: RoleDefinition;
}

/** What `board set` found on GitHub: ids the moves need. */
export interface ResolvedBoard {
  readonly projectId: string;
  /** The board's name, as people call it. */
  readonly title?: string;
  readonly fieldId: string;
  /** Column name to option id, for the columns the settings name. */
  readonly options: Record<string, string>;
  readonly sprintFieldId?: string;
}

/** What to call a followed board: its name, or "owner/number" without one. */
export const boardName = (record: { board: string; project?: ResolvedBoard }) =>
  record.project?.title ?? record.board;

export interface BoardRecord {
  readonly board: string;
  readonly settings: BoardSettings;
  readonly project: ResolvedBoard;
  readonly updatedAt: string;
}

/** A request waiting for its card to reach a ready column. */
/**
 * Why work waits: its card's column, a board Kado can't read, no room, the
 * board's rules, or a card just assigned that isn't on its board yet
 * (people often assign first and place the card a moment later).
 */
export type HoldReason =
  "column" | "unverified" | "full" | "rules" | "settling";

export interface HoldRecord {
  readonly contentId: string;
  /** The task to create once the card is ready. */
  readonly task: CreateTaskInput;
  /** An assignment is released only while the issue stays assigned. */
  readonly trigger: "assigned" | "mentioned";
  /** The comment that says why Kado is waiting, edited when that changes. */
  readonly commentId?: string;
  /**
   * Waiting on the card's column, a board Kado couldn't read, room in the
   * working column, or the board's rules.
   */
  readonly reason?: HoldReason;
  /** The comment's text, so it's only edited when it would change. */
  readonly body?: string;
  /** How many times the hold has been looked at again. */
  readonly checks?: number;
  /** When it was first held, so the longest waiting starts first. */
  readonly since?: string;
  /** When the scheduled backstop looks at it next. */
  readonly nextCheckAt?: string;
  readonly updatedAt: string;
}

export interface BoardItemRecord {
  readonly contentId: string;
  readonly board: string;
  readonly itemId: string;
  /**
   * The card's column as last seen in a webhook. GitHub hides a card's field
   * values from an installation that can't read its issue (one in another
   * organization), so this is what the gate falls back on.
   */
  readonly column?: string | null;
  /** When the column last changed; a field edit that leaves it alone doesn't move this. */
  readonly columnChangedAt?: string;
  readonly updatedAt: string;
}

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_IDLE_POLL_MS = 15_000;
const CLAIM_SCAN_LIMIT = 25;

/**
 * Conversation turns, or everything else (code, QA, review and compaction
 * runs), for counting a pool's work: slots kept for conversations count
 * them apart.
 */
export type WorkKind = "conversations" | "other";

/** A count query's filter on an assignment's kind; code runs have none stored. */
const kindFilter = (
  which: WorkKind | undefined,
  values: Record<string, unknown>,
): {
  FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
} =>
  which
    ? {
        FilterExpression:
          which === "conversations"
            ? "#kind = :converse"
            : "(attribute_not_exists(#kind) OR #kind <> :converse)",
        ExpressionAttributeNames: { "#kind": "kind" },
        ExpressionAttributeValues: { ...values, ":converse": "converse" },
      }
    : { ExpressionAttributeValues: values };

/** When a queued item joined its queue, from its sort key. */
const queuedAt = (item: Record<string, unknown>): number => {
  const at = Date.parse(String(item.gsi1sk ?? "").split("#")[0]);
  return Number.isNaN(at) ? 0 : at;
};

const strip = <T extends Record<string, unknown>>(item: T) => {
  const { pk: _pk, sk: _sk, gsi1pk: _a, gsi1sk: _b, type: _t, ...rest } = item;
  return rest;
};

/**
 * Authoritative task, assignment, and ownership logic. Every ownership change
 * is a conditional write on the assignment's generation, so a worker that lost
 * its lease cannot change state.
 */
/** Continuations after a run's time limit before Kado stops and asks. */
export const MAX_TIME_LIMIT_HANDBACKS = 4;

/**
 * Runs lost before they finished (the machine stopped without handing the
 * work back) before Kado stops retrying. Each lost run costs a whole agent
 * run's tokens, and the same task usually loses the next one the same way.
 */
export const MAX_LOST_ATTEMPTS = 3;

/**
 * Where a handed-back assignment continues from: this attempt's saved work,
 * plus what an earlier attempt saved in a repository this one didn't save
 * again.
 */
export const carryOver = <T extends { readonly repository: string }>(
  fresh: ReadonlyArray<T>,
  earlier: ReadonlyArray<T> = [],
): Array<T> => [
  ...fresh,
  ...earlier.filter((e) => !fresh.some((f) => f.repository === e.repository)),
];

/** The outbox reason when a Sr Engineer takes over a Jr Engineer's task. */
export const SENIOR_TAKEOVER = "senior takeover";

/**
 * Why a Jr Engineer's run failed, when it did: it errored, or it made no
 * change to an issue that needed one. A question or a wait isn't a failure.
 */
export const juniorFailure = (
  assignment: Pick<
    AssignmentRecord,
    "leaseRole" | "leaseAgent" | "kind" | "source"
  >,
  outcome: ResultRequest["outcome"],
): string | undefined => {
  if (!isJuniorRun(assignment.leaseRole, assignment.leaseAgent)) {
    return undefined;
  }
  if ((assignment.kind ?? "code") !== "code") return undefined;
  const first = outcome.summary.trim().split("\n")[0]?.slice(0, 200);
  switch (outcome.kind) {
    case "agent_failed":
    case "validation_failed":
    case "refused":
      return `the Jr Engineer's run failed${first ? ` (${first})` : ""}`;
    case "no_changes": {
      const c = assignment.source.context ?? {};
      const onIssue = c.issueNumber !== undefined && !c.pullNumber;
      const askedOrWaits = /^\s*\**(Question|Waiting on):/im.test(
        outcome.summary,
      );
      return onIssue && !askedOrWaits
        ? "the Jr Engineer's run made no changes"
        : undefined;
    }
    default:
      return undefined;
  }
};

/** The task's instructions, telling the Sr Engineer taking over what happened. */
export const takeoverInstructions = (instructions: string, why: string) =>
  [
    instructions,
    "",
    "## A Jr Engineer tried this first",
    "",
    `A Jr Engineer worked on this before you, and ${why}. You're the Sr Engineer taking it over: do the task as written, and check anything the Jr Engineer left behind rather than trusting it.`,
  ].join("\n");

/** Dollars to a hundredth of a cent, which is all a cap needs. */
const round4 = (usd: number) => Math.round(usd * 10_000) / 10_000;

/** How often the provider's bill is read: each read is a paid call. */
const RECONCILE_EVERY_MS = 60 * 60_000;

export class Coordinator {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly artifacts: ArtifactStore;
  private readonly leaseMs: number;
  private readonly idlePollMs: number;
  private readonly now: () => Date;
  private readonly defaultCapUsd: number;
  private readonly rates?: RateLookup;
  /** Kado orgs' roles and models, read from this table and kept briefly. */
  private readonly roles: RoleCatalog;
  /** Kado orgs, their connections, and which one an account belongs to. */
  public readonly kadoOrgs: KadoOrgs;

  private labelReader?: (
    context: Record<string, unknown>,
  ) => Promise<ReadonlyArray<string> | undefined>;

  public constructor(options: CoordinatorOptions) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.artifacts = options.artifacts;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.now = options.now ?? (() => new Date());
    this.defaultCapUsd =
      options.defaultMonthlyCapUsd ?? DEFAULT_MONTHLY_CAP_USD;
    this.rates = options.rates;
    this.kadoOrgs = new KadoOrgs(this.client, this.tableName, this.now);
    // Keyed by the partition a Kado org's records sit in, so its GitHub
    // organizations share one entry.
    this.roles = new RoleCatalog(async (pk) =>
      this.orgFiles(await this.scopeByPk(pk)),
    );
  }

  /* ---------------------------------------------------------------------- */
  /* Kado orgs                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * The Kado org a GitHub organization or Slack workspace belongs to, or a
   * Kado org by id. A GitHub organization no Kado org claims is a Kado org
   * of one, whose id is its login.
   */
  public kadoOrgFor(q: { githubOwner: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: { id: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: {
    slackTeam: string;
  }): Promise<KadoOrgScope | undefined>;
  public kadoOrgFor(q: {
    githubOwner?: string;
    slackTeam?: string;
    id?: string;
  }): Promise<KadoOrgScope | undefined> {
    return this.kadoOrgs.kadoOrgFor(q);
  }

  /** A Kado org id or a GitHub login, to its Kado org. */
  private async scopeOf(ref: string): Promise<KadoOrgScope> {
    return this.kadoOrgs.resolve(ref);
  }

  private async scopeByPk(pk: string): Promise<KadoOrgScope> {
    if (pk.startsWith("KORG#")) return this.scopeOf(pk.slice(5));
    return orgOfOne(pk.replace(/^ORG#/, ""));
  }

  /** A Kado org with its connections, admins, cap and spend. */
  public async kadoOrgView(ref: string) {
    const [org, spend] = await Promise.all([
      this.kadoOrgs.view(ref),
      this.orgSpend(ref),
    ]);
    return { ...org, spend };
  }

  /**
   * Connect an account to a Kado org. A GitHub organization joining a Kado
   * org with a Slack workspace is linked to it, as onboarding does, and a
   * Slack workspace serves the Kado org's GitHub organizations.
   */
  public async connectKadoOrg(
    ref: string,
    request: ConnectRequest,
    by: string,
  ): Promise<Connection> {
    const id = await this.kadoOrgId(ref);
    const connection = await this.kadoOrgs.connect(id, request, by);
    const scope = await this.kadoOrgFor({ id });
    if (
      scope.slackTeam &&
      (request.provider === "github" || request.provider === "slack")
    ) {
      for (const login of scope.githubOrgs) {
        await this.linkWorkspace(login, scope.slackTeam, by);
      }
    }
    this.roles.forget(scope.pk);
    return connection;
  }

  /**
   * Where a Kado org's Designer may write in Figma, on its Figma
   * connection; null stops writes. Refused until the org has a connection.
   */
  public async setFigmaWrite(
    ref: string,
    scope: FigmaWriteScope | null,
    by: string,
  ): Promise<Connection> {
    const id = await this.kadoOrgId(ref);
    const figma = (await this.kadoOrgs.connections(id)).find(
      (c) => c.provider === "figma" && c.status === "active",
    );
    if (!figma) {
      throw new CoordinatorError(
        "bad_request",
        `${id} has no Figma connection; an owner adds one with \`kado org figma ${id}\` first`,
      );
    }
    return this.connectKadoOrg(
      id,
      { provider: "figma", accountId: figma.accountId, figmaWrite: scope },
      by,
    );
  }

  /** Disconnect an account; a GitHub organization's workspace stops serving it. */
  public async disconnectKadoOrg(
    ref: string,
    provider: ConnectionProvider,
    account: string,
  ): Promise<void> {
    const id = await this.kadoOrgId(ref);
    const before = await this.kadoOrgFor({ id });
    await this.kadoOrgs.disconnect(id, provider, account);
    if (provider === "github" && before.slackTeam) {
      await this.unlinkWorkspace(account, before.slackTeam);
    }
    this.roles.forget(before.pk);
  }

  /** Add or remove a Kado org's admins, by its id or a GitHub org in it. */
  public async setKadoOrgAdmins(
    ref: string,
    change: {
      readonly add?: ReadonlyArray<string>;
      readonly remove?: ReadonlyArray<string>;
    },
  ) {
    return this.kadoOrgs.setAdmins(await this.kadoOrgId(ref), change);
  }

  /** Add or remove hosts a Kado org's runs may reach. */
  public async setKadoOrgEgress(
    ref: string,
    change: {
      readonly add?: ReadonlyArray<string>;
      readonly remove?: ReadonlyArray<string>;
    },
  ) {
    return this.kadoOrgs.setEgress(await this.kadoOrgId(ref), change);
  }

  /** A Kado org's id from it or a GitHub org in it; refused for one of one. */
  public async kadoOrgId(ref: string): Promise<string> {
    const scope = await this.scopeOf(ref);
    if (!scope.seeded) {
      throw new CoordinatorError(
        "not_found",
        `no Kado org ${ref}; make one with kado org create`,
      );
    }
    return scope.id;
  }

  /** `kado org migrate`: a dry run unless `apply`. */
  public async migrateKadoOrgs(apply: boolean): Promise<MigrationReport> {
    const report = await this.kadoOrgs.migrate(apply);
    if (apply) this.roles.clear();
    return report;
  }

  /** Link a GitHub organization to a workspace, unless another has it. */
  private async linkWorkspace(org: string, team: string, linkedBy: string) {
    const login = org.toLowerCase();
    const link = await this.getOrgLink(login);
    if (link && link.team !== team) return;
    if (!link) {
      const record: OrgLinkRecord = {
        org: login,
        team,
        linkedBy,
        linkedAt: this.now().toISOString(),
      };
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { ...key.orgLink(login), type: "org_link", ...record },
            ConditionExpression: "attribute_not_exists(pk) OR team = :team",
            ExpressionAttributeValues: { ":team": team },
          }),
        );
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
        return;
      }
    }
    const workspace = await this.getSlackWorkspace(team);
    if (workspace?.owners.includes(login)) return;
    await this.putSlackWorkspace(team, {
      ...(workspace?.name ? { name: workspace.name } : {}),
      owners: [...(workspace?.owners ?? []), login],
    });
  }

  private async unlinkWorkspace(org: string, team: string) {
    const login = org.toLowerCase();
    if ((await this.getOrgLink(login))?.team === team) {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.orgLink(login),
        }),
      );
    }
    const workspace = await this.getSlackWorkspace(team);
    if (workspace?.owners.includes(login)) {
      await this.putSlackWorkspace(team, {
        ...(workspace.name ? { name: workspace.name } : {}),
        owners: workspace.owners.filter((o) => o !== login),
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Organizations' roles and models                                        */
  /* ---------------------------------------------------------------------- */

  /** What a Kado org set, as text, for the catalog to read. */
  private async orgFiles(scope: KadoOrgScope): Promise<OrgFiles> {
    const [roles, models] = await Promise.all([
      this.listOrgRoles(scope.id, scope),
      this.getOrgModels(scope.id, scope),
    ]);
    return {
      roles: roles.map((r) => ({ name: r.name, text: r.text })),
      ...(models ? { config: models.text } : {}),
    };
  }

  /** An organization's roles: built-ins with its own over them, and its models. */
  public async orgRoles(owner: string): Promise<OrgRoles> {
    return this.roles.rolesOf((await this.scopeOf(owner)).pk);
  }

  /** The roles a Kado org set, by name. */
  public async listOrgRoles(
    owner: string,
    scope?: KadoOrgScope,
  ): Promise<Array<OrgRoleRecord>> {
    const items = await this.kadoOrgs.queryScoped(
      scope ?? (await this.scopeOf(owner)),
      "ROLE#",
    );
    return items
      .map((i) => strip(i) as unknown as OrgRoleRecord)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public async getOrgRole(
    owner: string,
    name: string,
  ): Promise<OrgRoleRecord | undefined> {
    const Item = await this.kadoOrgs.getScoped(
      await this.scopeOf(owner),
      `ROLE#${name}`,
    );
    return Item ? (strip(Item) as unknown as OrgRoleRecord) : undefined;
  }

  /**
   * Set one of an organization's roles from its markdown. It's checked
   * first, and refused with what's wrong; one named after a built-in
   * replaces it.
   */
  public async putOrgRole(
    owner: string,
    name: string,
    text: string,
    updatedBy?: string,
  ): Promise<OrgRoleRecord> {
    let role: RoleDefinition;
    try {
      role = parseRoleFile(name, text);
    } catch (error) {
      throw new CoordinatorError("bad_request", roleError(error));
    }
    const scope = await this.scopeOf(owner);
    const record: OrgRoleRecord = {
      owner: scope.id,
      name,
      text,
      role,
      updatedAt: this.now().toISOString(),
      ...(updatedBy ? { updatedBy } : {}),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.scoped(scope.pk, `ROLE#${name}`),
          type: "org_role",
          ...record,
        },
      }),
    );
    this.roles.forget(scope.pk);
    return record;
  }

  /** Remove one of an organization's roles; a built-in of its name comes back. */
  public async removeOrgRole(owner: string, name: string): Promise<boolean> {
    const scope = await this.scopeOf(owner);
    const existed = await this.kadoOrgs.removeScoped(scope, `ROLE#${name}`);
    this.roles.forget(scope.pk);
    return existed;
  }

  /**
   * An organization's workflow registry and the people behind its roles,
   * as set, or undefined when it set none.
   */
  public async getOrgWorkflows(
    owner: string,
  ): Promise<OrgWorkflowsRecord | undefined> {
    const Item = await this.kadoOrgs.getScoped(
      await this.scopeOf(owner),
      "WORKFLOWS",
    );
    return Item ? (strip(Item) as unknown as OrgWorkflowsRecord) : undefined;
  }

  /**
   * Set an organization's workflow registry from YAML or JSON, checked
   * first. Empty text clears it, so only the built-in software delivery
   * workflow is left.
   */
  public async putOrgWorkflows(
    owner: string,
    text: string,
    updatedBy?: string,
  ): Promise<OrgWorkflowsRecord | undefined> {
    const scope = await this.scopeOf(owner);
    if (!text.trim()) {
      await this.kadoOrgs.removeScoped(scope, "WORKFLOWS");
      return undefined;
    }
    const read = parseOrgWorkflows(text);
    if ("error" in read) {
      throw new CoordinatorError("bad_request", read.error);
    }
    const record: OrgWorkflowsRecord = {
      owner: scope.id,
      text,
      config: read.config,
      updatedAt: this.now().toISOString(),
      ...(updatedBy ? { updatedBy } : {}),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.scoped(scope.pk, "WORKFLOWS"),
          type: "org_workflows",
          ...record,
        },
      }),
    );
    return record;
  }

  public async getOrgModels(
    owner: string,
    scope?: KadoOrgScope,
  ): Promise<OrgModelsRecord | undefined> {
    const Item = await this.kadoOrgs.getScoped(
      scope ?? (await this.scopeOf(owner)),
      "MODELS",
    );
    return Item ? (strip(Item) as unknown as OrgModelsRecord) : undefined;
  }

  /**
   * Set an organization's models and their settings from YAML, checked
   * first. Empty text clears them, so the built-ins stand in.
   */
  public async putOrgModels(
    owner: string,
    text: string,
    updatedBy?: string,
  ): Promise<OrgModelsRecord | undefined> {
    const scope = await this.scopeOf(owner);
    if (!text.trim()) {
      await this.kadoOrgs.removeScoped(scope, "MODELS");
      this.roles.forget(scope.pk);
      return undefined;
    }
    const read = parseOrgConfig(text);
    if ("error" in read) {
      throw new CoordinatorError("bad_request", read.error);
    }
    const record: OrgModelsRecord = {
      owner: scope.id,
      text,
      config: read.config,
      updatedAt: this.now().toISOString(),
      ...(updatedBy ? { updatedBy } : {}),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.scoped(scope.pk, "MODELS"),
          type: "org_models",
          ...record,
        },
      }),
    );
    this.roles.forget(scope.pk);
    return record;
  }

  /**
   * A role by name for an organization: its own, else the built-in; the
   * built-in when its roles can't be read.
   */
  public async roleFor(
    owner: string,
    name: string,
  ): Promise<RoleDefinition | undefined> {
    const found = await this.scopeOf(owner)
      .then((scope) => this.roles.role(scope.pk, name))
      .catch(() => undefined);
    return found ?? builtInRole(name);
  }

  /**
   * What an organization's config says for work in a role at a tier: the
   * models to try, the image it set for the role, and its head start.
   */
  public async configFor(
    owner: string,
    role: RoleDefinition,
    tier: ModelTier | undefined,
    taskId?: string,
  ): Promise<{
    models: Array<OrgModel>;
    roleImage?: string;
    freeHeadStartMs?: number;
  }> {
    const config =
      (await this.orgRoles(owner).catch(() => undefined))?.config ??
      effectiveConfig();
    const settings = config.settings;
    const roleImage = settings.roleImages?.[role.name] ?? role.image;
    const models = modelsFor(role, sizeNeeded(role, tier), config);
    // A card in the comparison's share tries the alternate model first; the
    // rest follow, for a worker that can't run it. Free models drop out, so
    // the free-first head start doesn't hand the card to a local worker.
    const alternate = taskId
      ? comparisonModel(config, role, taskId)
      : undefined;
    return {
      models: alternate
        ? [
            alternate,
            ...models.filter(
              (m) => m.name !== alternate.name && m.cost !== "free",
            ),
          ]
        : models,
      ...(roleImage ? { roleImage } : {}),
      ...(settings.freeHeadStartMinutes !== undefined
        ? {
            freeHeadStartMs: Math.round(settings.freeHeadStartMinutes * 60_000),
          }
        : {}),
    };
  }

  /** The label prefix that picks a role in an organization: "role:" unless it says. */
  public async labelPrefix(owner: string): Promise<string> {
    return (
      (await this.orgRoles(owner).catch(() => undefined))?.config.settings
        .labelPrefix ?? "role:"
    );
  }

  /** The development approach an organization's cards run with when they opt in: goal-driven unless it says. */
  public async approachFor(
    owner: string,
    instructions: string,
  ): Promise<{ name: string; instructions: string } | undefined> {
    const standard = (await this.orgRoles(owner).catch(() => undefined))?.config
      .settings.approach;
    const found = approachFor(instructions, standard);
    return found && { name: found.name, instructions: found.instructions };
  }

  /** The label that hands an issue to Kado in an organization: "kado" unless it says. */
  public async startLabel(owner: string): Promise<string> {
    return (await this.orgRoles(owner))?.config.settings.startLabel ?? "kado";
  }

  /** The role new work goes in: the one given if it needs a machine, else its default. */
  private async roleOfNew(
    repository: string,
    work: {
      readonly role?: RoleDefinition;
      readonly kind?: AssignmentKind;
      readonly tier?: ModelTier;
      readonly size?: TaskSize;
    },
  ): Promise<RoleDefinition | undefined> {
    if (work.role?.machine) return work.role;
    return this.roleFor(orgOf(repository), defaultRoleName(work));
  }

  /* ---------------------------------------------------------------------- */
  /* Enrollment                                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * A short-lived, single-use code that lets one computer enroll.
   */
  public async createGrant(
    ttlMinutes = 15,
  ): Promise<{ code: string; expiresAt: string }> {
    const code = `kgr_${newSecret()}`;
    const expires = new Date(this.now().getTime() + ttlMinutes * 60_000);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.grant(sha256(code)),
          type: "grant",
          expiresAt: expires.toISOString(),
          expiresAtEpoch: Math.floor(expires.getTime() / 1000) + 86_400,
        },
      }),
    );
    return { code, expiresAt: expires.toISOString() };
  }

  public async enroll(request: EnrollRequest): Promise<EnrollResponse> {
    const now = this.now().toISOString();
    const workerId = newId("wrk");
    const secret = newSecret();

    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.grant(sha256(request.grant)),
                UpdateExpression: "SET usedAt = :now, workerId = :w",
                ConditionExpression:
                  "attribute_exists(pk) AND attribute_not_exists(usedAt) AND expiresAt > :now",
                ExpressionAttributeValues: { ":now": now, ":w": workerId },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.worker(workerId),
                  type: "worker",
                  workerId,
                  machineName: request.machineName,
                  platform: request.platform,
                  kind: request.kind ?? "laptop",
                  versions: request.versions,
                  tokenHash: sha256(secret),
                  enrolledAt: now,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError(
          "unauthorized",
          "enrollment code is invalid, expired, or already used",
        );
      }
      throw error;
    }

    return { workerId, token: formatWorkerToken(workerId, secret) };
  }

  /**
   * Enroll a computer for someone already trusted to, with no code: an
   * admin of a pool's organizations signed in from the CLI, or the admin
   * who approved their request. It joins the pool in the same write, for
   * work of the sizes it said it can run, on its local model unless
   * `local` is false, as `joinPool` sets them.
   */
  public async enrollMember(
    request: Omit<EnrollRequest, "grant" | "kind">,
    membership: {
      readonly pool: string;
      readonly sizes: ReadonlyArray<ModelSize>;
      readonly local: boolean;
    },
    enrolledBy: string,
  ): Promise<EnrollResponse> {
    const pool = await this.getPool(membership.pool);
    if (!pool || pool.status !== "active") {
      throw new CoordinatorError("not_found", `no pool ${membership.pool}`);
    }
    const workerId = newId("wrk");
    const secret = newSecret();
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.worker(workerId),
          type: "worker",
          workerId,
          machineName: request.machineName,
          platform: request.platform,
          kind: "laptop",
          versions: request.versions,
          tokenHash: sha256(secret),
          enrolledAt: this.now().toISOString(),
          enrolledBy,
          memberOf: membership.pool,
          levels: [
            ...new Set(membership.sizes.length ? membership.sizes : ["small"]),
          ],
          local: membership.local,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return { workerId, token: formatWorkerToken(workerId, secret) };
  }

  public async authenticateWorker(token: string): Promise<WorkerRecord> {
    const parsed = parseWorkerToken(token);
    if (!parsed) throw new CoordinatorError("unauthorized", "invalid token");
    const worker = await this.getWorker(parsed.workerId);
    if (!worker || !safeEqual(worker.tokenHash, sha256(parsed.secret))) {
      throw new CoordinatorError("unauthorized", "invalid token");
    }
    if (worker.revokedAt) {
      throw new CoordinatorError("unauthorized", "this worker was revoked");
    }
    return worker;
  }

  /**
   * The assignment a notes lookup token was issued for, while the attempt it
   * came with still holds the lease. Any other time the token is dead.
   */
  public async authenticateNotesToken(
    token: string,
  ): Promise<AssignmentRecord> {
    const parsed = parseNotesToken(token);
    if (!parsed) throw new CoordinatorError("unauthorized", "invalid token");
    const attempt = await this.getAttempt(
      parsed.assignmentId,
      parsed.attemptId,
    );
    if (
      !attempt?.notesTokenHash ||
      !safeEqual(attempt.notesTokenHash, sha256(parsed.secret))
    ) {
      throw new CoordinatorError("unauthorized", "invalid token");
    }
    const assignment = await this.getAssignment(parsed.assignmentId);
    if (
      !assignment ||
      assignment.currentAttemptId !== parsed.attemptId ||
      !(ACTIVE_STATES as ReadonlyArray<string>).includes(assignment.state)
    ) {
      throw new CoordinatorError("unauthorized", "the lease has ended");
    }
    return assignment;
  }

  public async getWorker(workerId: string): Promise<WorkerRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.worker(workerId) }),
    );
    return Item ? (strip(Item) as unknown as WorkerRecord) : undefined;
  }

  public async revokeWorker(workerId: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.worker(workerId),
          UpdateExpression: "SET revokedAt = if_not_exists(revokedAt, :now)",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":now": this.now().toISOString() },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `no worker ${workerId}`);
      }
      throw error;
    }
  }

  public async listWorkers(): Promise<Array<Omit<WorkerRecord, "tokenHash">>> {
    const items = await this.scanType("worker");
    return items.map((item) => {
      const { tokenHash: _hash, ...rest } = item as unknown as WorkerRecord;
      return rest;
    });
  }

  /**
   * Add a computer to a pool, by an operator: it takes the pool's work for
   * any of its owners' repositories, for roles at these levels, and on its
   * own model unless `local` is false. Kado's own containers already belong
   * to their pool and can't join another.
   */
  public async joinPool(
    workerId: string,
    poolId: string,
    membership: {
      readonly levels: ReadonlyArray<ModelSize>;
      readonly local?: boolean;
    },
  ): Promise<Omit<WorkerRecord, "tokenHash">> {
    const worker = await this.getWorker(workerId);
    if (!worker || worker.revokedAt) {
      throw new CoordinatorError("not_found", `no worker ${workerId}`);
    }
    if (worker.poolId) {
      throw new CoordinatorError(
        "bad_request",
        `${workerId} is one of pool ${worker.poolId}'s containers`,
      );
    }
    const pool = await this.getPool(poolId);
    if (!pool || pool.status === "removing") {
      throw new CoordinatorError("not_found", `no pool ${poolId}`);
    }
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.worker(workerId),
        UpdateExpression: "SET memberOf = :p, levels = :l, #local = :local",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#local": "local" },
        ExpressionAttributeValues: {
          ":p": poolId,
          ":l": [...new Set(membership.levels)],
          ":local": membership.local !== false,
        },
      }),
    );
    const { tokenHash: _hash, ...rest } = (await this.getWorker(workerId))!;
    return rest;
  }

  /** Take a computer out of its pool; it goes back to its own clones. */
  public async leavePool(workerId: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.worker(workerId),
          UpdateExpression: "REMOVE memberOf, levels, #local",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#local": "local" },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `no worker ${workerId}`);
      }
      throw error;
    }
  }

  /** Whether a member of the pool would take local work at this level now. */
  public async localAvailableIn(
    poolId: string,
    needed: ModelSize = "small",
  ): Promise<boolean> {
    const now = this.now().getTime();
    const workers = (await this.scanType(
      "worker",
    )) as unknown as Array<WorkerRecord>;
    return workers.some((w) => localAvailable(w, poolId, now, needed));
  }

  /**
   * Work in a pool's queue whose role may run on a local model, still
   * inside its head start while a member that could run it locally is
   * free: the pool starts no container for it yet.
   */
  public async localHeadStart(poolId: string): Promise<number> {
    const pool = await this.getPool(poolId);
    if (!pool) return 0;
    const items = await this.queryAll({
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :q",
      ExpressionAttributeValues: { ":q": queueFor(poolId) },
    });
    const now = this.now().getTime();
    const free = new Map<ModelSize, Promise<boolean>>();
    let count = 0;
    for (const item of items) {
      const assignment = item as unknown as AssignmentRecord;
      const role = roleOfWork(assignment);
      if (!prefersFree(role, modelsOfWork(assignment))) continue;
      if (now - queuedAt(item) >= headStartOf(pool, assignment)) continue;
      if ((await this.getLocalRuns(assignment.repository))?.stoppedAt) continue;
      const needed = sizeNeeded(role, assignment.tier);
      if (!free.has(needed)) {
        free.set(needed, this.localAvailableIn(poolId, needed));
      }
      if (await free.get(needed)) count++;
    }
    return count;
  }

  /**
   * Queued work in a pool whose role runs in an image of its own, counted
   * by image: what the provisioner starts those containers for.
   */
  public async queuedImages(poolId: string): Promise<Map<string, number>> {
    const pool = await this.getPool(poolId);
    const counts = new Map<string, number>();
    if (!pool) return counts;
    const items = await this.queryAll({
      IndexName: "gsi1",
      KeyConditionExpression: "gsi1pk = :q",
      ExpressionAttributeValues: { ":q": queueFor(poolId) },
    });
    for (const item of items) {
      const work = item as unknown as AssignmentRecord;
      const image = imageForRole(pool, roleOfWork(work), work.roleImage);
      if (image) counts.set(image, (counts.get(image) ?? 0) + 1);
    }
    return counts;
  }

  /** How local-model runs have done in a repository. */
  public async getLocalRuns(
    repository: string,
  ): Promise<LocalRunsRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.localRuns(repository),
      }),
    );
    return Item ? (strip(Item) as unknown as LocalRunsRecord) : undefined;
  }

  /**
   * Remember how a local-model run went in a repository. When recent runs
   * there mostly failed, its work stops going to local models until an
   * operator resets it or a local run succeeds there again.
   */
  public async recordLocalOutcome(
    repository: string,
    outcome: Omit<LocalOutcome, "at">,
  ): Promise<LocalRunsRecord> {
    const now = this.now().toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.getLocalRuns(repository);
      const recent = [
        ...(current?.recent ?? []),
        { ...outcome, at: now },
      ].slice(-LOCAL_WINDOW);
      const stoppedAt = outcome.ok
        ? undefined
        : (current?.stoppedAt ?? (localMostlyFailed(recent) ? now : undefined));
      const record: LocalRunsRecord = {
        repository: repository.toLowerCase(),
        recent,
        ...(stoppedAt ? { stoppedAt } : {}),
        updatedAt: now,
      };
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...key.localRuns(repository),
              type: "local_runs",
              ...record,
            },
            ConditionExpression: current
              ? "updatedAt = :was"
              : "attribute_not_exists(pk)",
            ...(current
              ? { ExpressionAttributeValues: { ":was": current.updatedAt } }
              : {}),
          }),
        );
        return record;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    throw new CoordinatorError(
      "conflict",
      `local runs' record for ${repository} kept changing`,
    );
  }

  /** An operator trusts local models with a repository again, from a clean slate. */
  public async resetLocalRuns(repository: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key.localRuns(repository),
      }),
    );
  }

  /* ---------------------------------------------------------------------- */
  /* Repositories                                                           */
  /* ---------------------------------------------------------------------- */

  public async putRepository(
    name: string,
    settings: RepositorySettings,
  ): Promise<RepositoryRecord> {
    const record: RepositoryRecord = {
      name,
      settings,
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.repository(name), type: "repository", ...record },
      }),
    );
    return record;
  }

  /** A repository's settings; rows from before settings existed read as none. */
  public async getRepository(
    name: string,
  ): Promise<RepositoryRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.repository(name) }),
    );
    return Item?.settings
      ? (strip(Item) as unknown as RepositoryRecord)
      : undefined;
  }

  public async listRepositories(): Promise<Array<RepositoryRecord>> {
    const items = (await this.scanType("repository")) as unknown as Array<
      Partial<RepositoryRecord>
    >;
    return (items.filter((r) => r.settings) as Array<RepositoryRecord>).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
  }

  public async removeRepository(name: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.repository(name),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `no settings for ${name}`);
      }
      throw error;
    }
  }

  /**
   * A repository moved to another account or was renamed on GitHub: its
   * settings, other repositories' links to it, Kado's PRs in it, the Slack
   * channels that default to it, and its unfinished work follow it. Safe to
   * repeat; returns how many records changed.
   */
  public async moveRepository(from: string, to: string): Promise<number> {
    if (from === to) return 0;
    const same = (a: string) => a.toLowerCase() === from.toLowerCase();
    const [toOwner, toRepo] = to.split("/");
    let moved = 0;

    const settings = await this.getRepository(from);
    if (settings) {
      if (!(await this.getRepository(to))) {
        await this.putRepository(to, settings.settings);
      }
      if (from.toLowerCase() !== to.toLowerCase()) {
        await this.removeRepository(from);
      }
      moved++;
    }
    for (const other of await this.listRepositories()) {
      const related = other.settings.related ?? [];
      if (!related.some((r) => same(r.repository))) continue;
      await this.putRepository(other.name, {
        ...other.settings,
        related: related.map((r) =>
          same(r.repository) ? { ...r, repository: to } : r,
        ),
      });
      moved++;
    }

    for (const item of await this.scanType("pull_request")) {
      const pr = item as unknown as PullRequestRecord;
      if (!same(pr.repository)) continue;
      await this.putPullRequest({ ...pr, repository: to });
      if (from.toLowerCase() !== to.toLowerCase()) {
        await this.client.send(
          new DeleteCommand({
            TableName: this.tableName,
            Key: key.pullRequest(from, pr.number),
          }),
        );
      }
      moved++;
    }

    for (const item of await this.scanType("slack_channel")) {
      const channel = item as unknown as SlackChannelRecord;
      if (!same(channel.repository)) continue;
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.slackChannel(channel.team, channel.channel),
            type: "slack_channel",
            ...channel,
            repository: to,
            updatedAt: this.now().toISOString(),
          },
        }),
      );
      moved++;
    }

    // Unfinished work: its runs check out, and its replies post, in the
    // repository's new home.
    const moveSource = (source: SourceRef): SourceRef | undefined => {
      const c = source.context ?? {};
      if (
        !c.owner ||
        !c.repo ||
        !same(`${String(c.owner)}/${String(c.repo)}`)
      ) {
        return undefined;
      }
      return { ...source, context: { ...c, owner: toOwner, repo: toRepo } };
    };
    const tasks = new Set<string>();
    for (const item of await this.scanType("assignment")) {
      const assignment = item as unknown as AssignmentRecord;
      if (isTerminal(assignment.state) || !same(assignment.repository)) {
        continue;
      }
      const source = moveSource(assignment.source) ?? assignment.source;
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignment.assignmentId),
          UpdateExpression: "SET repository = :r, #source = :s",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#source": "source" },
          ExpressionAttributeValues: { ":r": to, ":s": source },
        }),
      );
      tasks.add(assignment.taskId);
      moved++;
    }
    for (const taskId of tasks) {
      const task = await this.getTask(taskId);
      const source = task && moveSource(task.source);
      if (!source) continue;
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.task(taskId),
          UpdateExpression: "SET #source = :s",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#source": "source" },
          ExpressionAttributeValues: { ":s": source },
        }),
      );
    }
    return moved;
  }

  /**
   * Every repository of an account that Kado keeps something for: settings,
   * PR records, channel defaults or unfinished work.
   */
  public async repositoriesOf(owner: string): Promise<Array<string>> {
    const mine = (name: unknown) =>
      typeof name === "string" &&
      name.split("/")[0].toLowerCase() === owner.toLowerCase();
    const names = new Set<string>();
    for (const r of await this.listRepositories()) {
      if (mine(r.name)) names.add(r.name);
    }
    for (const type of ["pull_request", "slack_channel"]) {
      for (const item of await this.scanType(type)) {
        if (mine(item.repository)) names.add(String(item.repository));
      }
    }
    for (const item of await this.scanType("assignment")) {
      const a = item as unknown as AssignmentRecord;
      if (!isTerminal(a.state) && mine(a.repository)) names.add(a.repository);
    }
    return [...names].sort();
  }

  public async putPullRequest(record: PullRequestRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.pullRequest(record.repository, record.number),
          type: "pull_request",
          ...record,
        },
      }),
    );
  }

  /**
   * Set some of a PR record's fields and leave the rest, so reconciling and
   * a fix run's delivery don't undo each other. A null `fix` removes it.
   */
  public async updatePullRequest(
    repository: string,
    number: number,
    fields: {
      readonly installationId?: number;
      readonly applied?: PullRequestRecord["applied"] | null;
      readonly fix?: FixRecord | null;
      readonly followUp?: FollowUpRecord | null;
      readonly reviewRequested?: PullRequestRecord["reviewRequested"];
      readonly junior?: JuniorPullRecord | null;
      readonly lead?: LeadPullRecord | null;
      readonly preview?: PullRequestRecord["preview"];
      readonly checksFirstTry?: boolean;
      readonly done?: boolean;
      readonly mergedAt?: string;
      readonly unverified?: ReadonlyArray<string> | null;
    },
  ): Promise<void> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const set: Array<string> = [];
    const remove: Array<string> = [];
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      names[`#${field}`] = field;
      if (value === null) {
        remove.push(`#${field}`);
      } else {
        values[`:${field}`] = value;
        set.push(`#${field} = :${field}`);
      }
    }
    if (set.length === 0 && remove.length === 0) return;
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.pullRequest(repository, number),
        UpdateExpression: [
          set.length ? `SET ${set.join(", ")}` : "",
          remove.length ? `REMOVE ${remove.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join(" "),
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: names,
        ...(set.length ? { ExpressionAttributeValues: values } : {}),
      }),
    );
  }

  /** Open PRs Kado is still validating. */
  /**
   * Change a PR's follow-up record from its latest stored value. `change`
   * gets the record as it is now (undefined when there's none) and returns
   * the next one, or undefined to leave it be. The write only lands if no one
   * else wrote in between; otherwise it reads again and calls `change` again.
   * Feedback queued while a run finishes is kept, not overwritten.
   */
  public async changeFollowUp(
    repository: string,
    number: number,
    change: (
      current: FollowUpRecord | undefined,
      record: PullRequestRecord,
    ) => FollowUpRecord | undefined,
  ): Promise<FollowUpRecord | undefined> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const record = await this.getPullRequest(repository, number);
      if (!record) return undefined;
      const current = record.followUp;
      const next = change(current, record);
      if (!next) return current;
      const version = current?.version;
      const stored = JSON.parse(
        JSON.stringify({ ...next, version: (version ?? 0) + 1 }),
      ) as FollowUpRecord;
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key.pullRequest(repository, number),
            UpdateExpression: "SET #f = :next",
            ConditionExpression:
              version === undefined
                ? "attribute_exists(pk) AND attribute_not_exists(#f.#v)"
                : "attribute_exists(pk) AND #f.#v = :v",
            ExpressionAttributeNames: { "#f": "followUp", "#v": "version" },
            ExpressionAttributeValues: {
              ":next": stored,
              ...(version === undefined ? {} : { ":v": version }),
            },
          }),
        );
        return stored;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    throw new CoordinatorError(
      "conflict",
      `PR ${repository}#${number} kept changing; its follow-up was not saved`,
    );
  }

  public async listPullRequests(): Promise<Array<PullRequestRecord>> {
    const items = (await this.scanType(
      "pull_request",
    )) as unknown as Array<PullRequestRecord>;
    return items.filter((pr) => !pr.done);
  }

  public async getPullRequest(
    repository: string,
    number: number,
  ): Promise<PullRequestRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.pullRequest(repository, number),
      }),
    );
    return Item ? (strip(Item) as unknown as PullRequestRecord) : undefined;
  }

  /**
   * Count a person's feedback on a PR, once per piece of feedback however
   * often it's delivered.
   */
  public async countTouch(
    repository: string,
    number: number,
    feedbackId: string,
  ): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.pullRequest(repository, number),
          UpdateExpression:
            "SET touchIds = list_append(if_not_exists(touchIds, :none), :id), touches = if_not_exists(touches, :zero) + :one",
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(touchIds) OR NOT contains(touchIds, :feedback))",
          ExpressionAttributeValues: {
            ":none": [],
            ":id": [feedbackId],
            ":feedback": feedbackId,
            ":zero": 0,
            ":one": 1,
          },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
  }

  /**
   * How each model's runs did for a Kado org, from its GitHub
   * organizations' pull requests and the runs behind them, side by side.
   */
  public async modelReport(org: string): Promise<ModelReport> {
    const scope = await this.scopeOf(org);
    const owners = new Set(scope.githubOrgs.map((o) => o.toLowerCase()));
    const prs = (
      (await this.scanType(
        "pull_request",
      )) as unknown as Array<PullRequestRecord>
    ).filter((p) => owners.has(orgOf(p.repository)));
    const tasks = new Set(prs.map((p) => p.taskId));
    const assignments = (
      (await this.scanType("assignment")) as unknown as Array<AssignmentRecord>
    ).filter((a) => tasks.has(a.taskId));
    return { org: scope.id, models: buildModelReport(prs, assignments) };
  }

  /* ---------------------------------------------------------------------- */
  /* Boards                                                                 */
  /* ---------------------------------------------------------------------- */

  public async putBoard(
    board: string,
    settings: BoardSettings,
    project: ResolvedBoard,
  ): Promise<BoardRecord> {
    const record: BoardRecord = {
      board,
      settings,
      project,
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.board(board), type: "board", ...record },
      }),
    );
    return record;
  }

  public async listBoards(): Promise<Array<BoardRecord>> {
    const items = await this.scanType("board");
    const boards: Array<BoardRecord> = [];
    for (const b of items as unknown as Array<BoardRecord>) {
      const settings = StoredBoardSettings.safeParse(b.settings ?? {});
      if (!settings.success) {
        // One bad row must not hide every other board.
        console.warn(
          `skipping board ${b.board}: invalid stored settings: ${settings.error.message}`,
        );
        continue;
      }
      boards.push({ ...b, settings: settings.data });
    }
    return boards.sort((a, b) => a.board.localeCompare(b.board));
  }

  public async removeBoard(board: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.board(board),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `no board ${board}`);
      }
      throw error;
    }
  }

  public async putHold(hold: Omit<HoldRecord, "updatedAt">): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.hold(hold.contentId),
          type: "hold",
          ...hold,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
  }

  public async getHold(contentId: string): Promise<HoldRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.hold(contentId) }),
    );
    return Item ? (strip(Item) as unknown as HoldRecord) : undefined;
  }

  public async listHolds(): Promise<Array<HoldRecord>> {
    return (await this.scanType("hold")) as unknown as Array<HoldRecord>;
  }

  /** Note that a task waits on an issue or PR, so its closing finds it. */
  public async putWaitOn(ref: string, taskId: string): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.waitOn(ref, taskId),
          type: "wait_on",
          ref: ref.toLowerCase(),
          taskId,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
  }

  /** The tasks waiting on an issue or PR. */
  public async waitersOn(ref: string): Promise<Array<string>> {
    const { Items } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": key.waitOn(ref, "").pk },
      }),
    );
    return (Items ?? []).map((item) => String(item.taskId));
  }

  /** Every task waiting on an issue or PR, and what on. */
  public async listWaitOns(): Promise<Array<{ ref: string; taskId: string }>> {
    return (await this.scanType("wait_on")).map((item) => ({
      ref: String(item.ref),
      taskId: String(item.taskId),
    }));
  }

  public async removeWaitOn(ref: string, taskId: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key.waitOn(ref, taskId),
      }),
    );
  }

  /** Remove a hold; false when another event released or dropped it first. */
  public async removeHold(contentId: string): Promise<boolean> {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.hold(contentId),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /**
   * Record that an issue or PR has a card on a board, and its column when
   * known. Leaving `column` out keeps the one already recorded; null clears it.
   */
  /**
   * Record a card, and its column when known. Returns the column it was in
   * before and when that was recorded, so exactly one caller sees a card
   * enter a column, however many report it.
   */
  public async putBoardItem(
    contentId: string,
    board: string,
    itemId: string,
    column?: string | null,
  ): Promise<{ previous?: string | null; previousAt?: string }> {
    const values: Record<string, unknown> = {
      ":type": "board_item",
      ":contentId": contentId,
      ":board": board,
      ":itemId": itemId,
      ":updatedAt": this.now().toISOString(),
    };
    let update =
      "SET #type = :type, contentId = :contentId, board = :board, itemId = :itemId, updatedAt = :updatedAt";
    if (column !== undefined) {
      update += ", #column = :column";
      values[":column"] = column;
    }
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.boardItem(contentId, board),
        UpdateExpression: update,
        ExpressionAttributeNames: {
          "#type": "type",
          ...(column !== undefined ? { "#column": "column" } : {}),
        },
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_OLD",
      }),
    );
    const previous = Attributes?.column as string | null | undefined;
    if (column !== undefined && (!Attributes || previous !== column)) {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.boardItem(contentId, board),
          UpdateExpression: "SET columnChangedAt = :at",
          ExpressionAttributeValues: { ":at": values[":updatedAt"] },
        }),
      );
    }
    return {
      previous,
      previousAt: Attributes?.updatedAt as string | undefined,
    };
  }

  public async removeBoardItem(
    contentId: string,
    board: string,
  ): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key.boardItem(contentId, board),
      }),
    );
  }

  /** The cards an issue or PR has, on boards that were configured when seen. */
  public async boardItems(contentId: string): Promise<Array<BoardItemRecord>> {
    const { Items } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": `ITEM#${contentId}` },
      }),
    );
    return (Items ?? []).map(
      (item) => strip(item) as unknown as BoardItemRecord,
    );
  }

  /** Every card recorded on any board, for sweeps that look at columns. */
  public async listBoardItems(): Promise<Array<BoardItemRecord>> {
    return (await this.scanType(
      "board_item",
    )) as unknown as Array<BoardItemRecord>;
  }

  /* ---------------------------------------------------------------------- */
  /* Worker pools                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Create a pool or change its settings. The provisioner makes the AWS side
   * match on its next pass.
   */
  public async putPool(
    poolId: string,
    settings: PoolSettings,
  ): Promise<PoolRecord> {
    const now = this.now().toISOString();
    const existing = await this.getPool(poolId);
    if (existing?.status === "removing") {
      throw new CoordinatorError(
        "conflict",
        `pool ${poolId} is being removed; wait until it is gone`,
      );
    }
    const record: PoolRecord = {
      poolId,
      ...settings,
      status: "active",
      resources: existing?.resources ?? {},
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.pool(poolId), type: "pool", ...record },
      }),
    );
    return record;
  }

  public async getPool(poolId: string): Promise<PoolRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.pool(poolId) }),
    );
    return Item ? (strip(Item) as unknown as PoolRecord) : undefined;
  }

  public async listPools(): Promise<Array<PoolRecord>> {
    const items = (await this.scanType("pool")) as unknown as Array<PoolRecord>;
    return items.sort((a, b) => a.poolId.localeCompare(b.poolId));
  }

  /** Record what the provisioner made; only fields given are changed. */
  public async setPoolResources(
    poolId: string,
    resources: PoolResources,
  ): Promise<void> {
    const pool = await this.getPool(poolId);
    if (!pool) return;
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.pool(poolId),
        UpdateExpression: "SET resources = :r",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: {
          ":r": { ...pool.resources, ...resources },
        },
      }),
    );
  }

  /**
   * Mark a pool for removal. Owners must be moved off it first, so no new
   * work is routed to a pool that is going away.
   */
  public async removePool(poolId: string): Promise<void> {
    const owners = (await this.listOwners()).filter(
      (o) =>
        o.poolId === poolId || Object.values(o.sizes ?? {}).includes(poolId),
    );
    if (owners.length > 0) {
      throw new CoordinatorError(
        "conflict",
        `pool ${poolId} still serves ${owners.map((o) => o.owner).join(", ")}; unassign them first`,
      );
    }
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.pool(poolId),
          UpdateExpression: "SET #status = :removing, updatedAt = :now",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":removing": "removing",
            ":now": this.now().toISOString(),
          },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `no pool ${poolId}`);
      }
      throw error;
    }
  }

  /** Called by the provisioner once a removed pool's resources are gone. */
  public async deletePool(poolId: string): Promise<void> {
    const pool = await this.getPool(poolId);
    for (const workerId of Object.values(pool?.resources.slotWorkers ?? {})) {
      await this.revokeWorker(workerId).catch(() => undefined);
    }
    await this.client.send(
      new DeleteCommand({ TableName: this.tableName, Key: key.pool(poolId) }),
    );
  }

  /**
   * A worker identity for one slot of a pool, made by the provisioner. The
   * token is returned once, for the pool's secret.
   */
  public async enrollSlot(
    poolId: string,
    slot: number,
    versions: Versions,
  ): Promise<EnrollResponse> {
    const now = this.now().toISOString();
    const workerId = newId("wrk");
    const secret = newSecret();
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.worker(workerId),
          type: "worker",
          workerId,
          machineName: `${poolId}-${slot}`,
          platform: "linux",
          kind: "cloud",
          poolId,
          slot,
          versions,
          tokenHash: sha256(secret),
          enrolledAt: now,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return { workerId, token: formatWorkerToken(workerId, secret) };
  }

  /* ---------------------------------------------------------------------- */
  /* Slack                                                                  */
  /* ---------------------------------------------------------------------- */

  /** Serve a Slack workspace, for these owners only. */
  public async putSlackWorkspace(
    team: string,
    settings: SlackWorkspaceSettings,
  ): Promise<SlackWorkspaceRecord> {
    const record: SlackWorkspaceRecord = {
      team,
      ...settings,
      owners: settings.owners.map((o) => o.toLowerCase()),
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.slackWorkspace(team),
          type: "slack_workspace",
          ...record,
        },
      }),
    );
    return record;
  }

  public async getSlackWorkspace(
    team: string,
  ): Promise<SlackWorkspaceRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.slackWorkspace(team),
      }),
    );
    return Item ? (strip(Item) as unknown as SlackWorkspaceRecord) : undefined;
  }

  public async listSlackWorkspaces(): Promise<
    Array<SlackWorkspaceRecord & { channels: Array<SlackChannelRecord> }>
  > {
    const teams = (await this.scanType(
      "slack_workspace",
    )) as unknown as Array<SlackWorkspaceRecord>;
    const channels = (await this.scanType(
      "slack_channel",
    )) as unknown as Array<SlackChannelRecord>;
    return teams
      .sort((a, b) => a.team.localeCompare(b.team))
      .map((t) => ({
        ...t,
        channels: channels.filter((c) => c.team === t.team),
      }));
  }

  /** Stop serving a workspace; its channel defaults go with it. */
  public async removeSlackWorkspace(team: string): Promise<void> {
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": key.slackWorkspace(team).pk },
      }),
    );
    if (Items.length === 0) {
      throw new CoordinatorError("not_found", `${team} is not served`);
    }
    for (const item of Items) {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: item.pk, sk: item.sk },
        }),
      );
    }
  }

  public async putSlackChannel(
    team: string,
    channel: string,
    settings: SlackChannelSettings,
  ): Promise<SlackChannelRecord> {
    const workspace = await this.getSlackWorkspace(team);
    if (!workspace) {
      throw new CoordinatorError("not_found", `${team} is not served`);
    }
    const owner = settings.repository.split("/")[0].toLowerCase();
    if (!workspace.owners.includes(owner)) {
      throw new CoordinatorError(
        "bad_request",
        `${team} may not direct work at ${owner}`,
      );
    }
    const record: SlackChannelRecord = {
      team,
      channel,
      ...settings,
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.slackChannel(team, channel),
          type: "slack_channel",
          ...record,
        },
      }),
    );
    return record;
  }

  public async getSlackChannel(
    team: string,
    channel: string,
  ): Promise<SlackChannelRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.slackChannel(team, channel),
      }),
    );
    return Item ? (strip(Item) as unknown as SlackChannelRecord) : undefined;
  }

  /**
   * How a Kado org works, for a GitHub organization in it or its id;
   * defaults until someone sets it.
   */
  public async getOrgSettings(
    owner: string,
    scope?: KadoOrgScope,
  ): Promise<OrgSettings> {
    const Item = await this.kadoOrgs.getScoped(
      scope ?? (await this.scopeOf(owner)),
      "SETTINGS",
    );
    return StoredOrgSettings.parse(Item?.settings ?? {});
  }

  public async putOrgSettings(
    owner: string,
    settings: OrgSettings,
  ): Promise<OrgSettings> {
    const parsed = OrgSettings.parse(settings);
    const scope = await this.scopeOf(owner);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.scoped(scope.pk, "SETTINGS"),
          type: "org_settings",
          owner: scope.id,
          settings: parsed,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
    // A raised cap lets held work go now rather than at the next sweep.
    // Work held before the Kado org existed is held under its GitHub org.
    for (const prefix of new Set([scope.id, ...scope.githubOrgs])) {
      await this.releaseHeld(prefix);
    }
    return parsed;
  }

  /* ---------------------------------------------------------------------- */
  /* Monthly spend                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * A Kado org's spend: its GitHub organizations' rows for the month,
   * summed, against its cap. The default cap applies per Kado org.
   */
  private spendOf(
    scope: KadoOrgScope,
    month: string,
    cap: number | undefined,
    items: ReadonlyArray<{
      readonly org: string;
      readonly item?: Record<string, unknown>;
    }>,
  ): OrgSpend {
    const capUsd = cap ?? this.defaultCapUsd;
    const round = (usd: number) => Math.round(usd * 10_000) / 10_000;
    const githubOrgs = items.map(({ org, item }) => ({
      org,
      costUsd: round(Number(item?.costUsd ?? 0)),
      runs: Number(item?.runs ?? 0),
    }));
    const costUsd = round(githubOrgs.reduce((sum, g) => sum + g.costUsd, 0));
    const reconciledUsd = round(
      items.reduce((sum, i) => sum + Number(i.item?.reconciledUsd ?? 0), 0),
    );
    return {
      org: scope.id,
      // A Kado org of one reads as it did before Kado orgs.
      ...(scope.seeded ? { name: scope.name, githubOrgs } : {}),
      month,
      costUsd,
      ...(reconciledUsd ? { reconciledUsd } : {}),
      runs: githubOrgs.reduce((sum, g) => sum + g.runs, 0),
      capUsd,
      defaultCap: cap === undefined,
      percent: capUsd > 0 ? Math.round((costUsd / capUsd) * 100) : 100,
    };
  }

  private async spendItem(month: string, org: string) {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.spend(month, org),
      }),
    );
    return Item;
  }

  /** A Kado org's spend this month against its cap, by its id or a GitHub org in it. */
  public async orgSpend(org: string): Promise<OrgSpend> {
    return this.spendFor(await this.scopeOf(org));
  }

  private async spendFor(scope: KadoOrgScope): Promise<OrgSpend> {
    const month = monthOf(this.now());
    const [settings, items] = await Promise.all([
      this.getOrgSettings(scope.id, scope),
      Promise.all(
        scope.githubOrgs.map(async (login) => ({
          org: login,
          item: await this.spendItem(month, login),
        })),
      ),
    ]);
    return this.spendOf(scope, month, settings.monthlyCapUsd, items);
  }

  /**
   * This month's spend for every Kado org that has some or a pool, each
   * with its GitHub organizations' shares.
   */
  public async listSpend(): Promise<Array<OrgSpend>> {
    const month = monthOf(this.now());
    const items = await this.queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
    });
    const logins = new Set([
      ...items.filter((i) => i.type === "spend").map((i) => String(i.org)),
      ...(await this.listOwners()).map((o) => o.owner.toLowerCase()),
    ]);
    const scopes = new Map<string, KadoOrgScope>();
    for (const login of logins) {
      const scope = await this.kadoOrgFor({ githubOwner: login });
      scopes.set(scope.pk, scope);
    }
    for (const org of await this.kadoOrgs.list()) {
      const scope = await this.kadoOrgFor({ id: org.id });
      scopes.set(scope.pk, scope);
    }
    const out: Array<OrgSpend> = [];
    for (const scope of [...scopes.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    )) {
      out.push(await this.spendFor(scope));
    }
    return out;
  }

  /** Set a Kado org's monthly cap; held work goes if it's now under. */
  public async setMonthlyCap(org: string, usd: number): Promise<OrgSpend> {
    const settings = await this.getOrgSettings(org);
    await this.putOrgSettings(org, { ...settings, monthlyCapUsd: usd });
    return this.orgSpend(org);
  }

  /**
   * The Kado org's spend when it has reached its cap, so new work in any
   * of its GitHub organizations is held; undefined while it may run.
   * `seen` saves reads across a claim.
   */
  public async budgetReached(
    org: string,
    seen?: Map<string, OrgSpend>,
  ): Promise<OrgSpend | undefined> {
    const scope = await this.kadoOrgFor({ githubOwner: org });
    const spend = seen?.get(scope.pk) ?? (await this.spendFor(scope));
    seen?.set(scope.pk, spend);
    return atCap(spend) ? spend : undefined;
  }

  /**
   * The writes that count a run toward its organization's spend this
   * month: its cost and one more run. Go in the same transaction as the
   * attempt's `countedAt`, which is what keeps a retried result from
   * counting twice.
   */
  private spendAdd(
    repository: string,
    usage: Usage | undefined,
    now: string,
    runs = 1,
    imageUsd = 0,
    leadUsd = 0,
  ) {
    const org = orgOf(repository);
    const month = now.slice(0, 7);
    // Pictures are counted apart: the model bill doesn't include them.
    return {
      Update: {
        TableName: this.tableName,
        Key: key.spend(month, org),
        UpdateExpression: `ADD costUsd :cost, imageUsd :image, leadUsd :lead, runs :one SET #type = :type, org = :org, #month = :month, updatedAt = :now`,
        ExpressionAttributeNames: { "#type": "type", "#month": "month" },
        ExpressionAttributeValues: {
          ":cost": usage?.costUsd ?? 0,
          ":one": runs,
          ":image": imageUsd,
          ":lead": leadUsd,
          ":type": "spend",
          ":org": org,
          ":month": month,
          ":now": now,
        },
      },
    };
  }

  /** A usage priced at the provider's published rates, each kind of token at its own. */
  private priced(usage: Usage, runModel?: string): Promise<Usage>;
  private priced(
    usage: Usage | undefined,
    runModel?: string,
  ): Promise<Usage | undefined>;
  private async priced(usage: Usage | undefined, runModel?: string) {
    return usage ? priceUsage(usage, this.rates, runModel) : undefined;
  }

  /**
   * Count a model call Kado made itself (routing a message, applying a
   * board's rules, reviewing an agent's action) toward the Kado org it
   * served: its tokens, priced by kind. No run counts with it.
   */
  public async countModelCall(
    org: string,
    purpose: string,
    usage: Usage,
  ): Promise<void> {
    const priced = await this.priced(usage);
    await this.client.send(
      new UpdateCommand({
        ...this.spendAdd(
          `${org}/_${purpose}`,
          priced,
          this.now().toISOString(),
          0,
        ).Update,
      }),
    );
  }

  /**
   * Check Kado's month-to-date figure against the provider's bill for the
   * month, at most once an hour (each check is a paid Cost Explorer call).
   * When they differ by more than 5%, record the gap and use the higher
   * figure: a bill above Kado's count is shared among the orgs that spent,
   * in proportion to what each spent, so caps and reports see it. The
   * shares are worked out afresh from the whole month each time, so a
   * figure that was too high is taken back when the bill catches up. Early
   * in a month the month before is checked too, for what the bill settled
   * after it ended. Returns each month checked.
   */
  public async reconcileSpend(
    bill: MonthBill,
  ): Promise<Array<{ month: string } & DayGap>> {
    const now = this.now();
    const months = [monthOf(now)];
    if (now.getUTCDate() <= 2) {
      months.push(monthOf(new Date(now.getTime() - 3 * 86_400_000)));
    }
    const done: Array<{ month: string } & DayGap> = [];
    for (const month of months) {
      const recorded = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: key.reconciliation(month),
        }),
      );
      const last = Date.parse(String(recorded.Item?.checkedAt ?? ""));
      if (last > now.getTime() - RECONCILE_EVERY_MS) continue;
      const billUsd = await bill(month);
      if (billUsd === undefined) continue;
      const rows = (
        await this.queryAll({
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
        })
      ).filter((i) => i.type === "spend");
      // What the bill covers: model calls, not pictures, and not what an
      // earlier check added.
      const own = (row: Record<string, any>) =>
        Math.max(
          0,
          Number(row.costUsd ?? 0) -
            Number(row.reconciledUsd ?? 0) -
            Number(row.imageUsd ?? 0),
        );
      const kadoUsd = round4(rows.reduce((sum, i) => sum + own(i), 0));
      const gap = dayGap(kadoUsd, billUsd);
      const missing = gap.exceeded ? Math.max(0, gap.useUsd - kadoUsd) : 0;
      let added = 0;
      let raced = false;
      for (const row of rows) {
        const share =
          missing > 0 && kadoUsd > 0
            ? round4((missing * own(row)) / kadoUsd)
            : 0;
        if (share === round4(Number(row.reconciledUsd ?? 0))) {
          added += share;
          continue;
        }
        try {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { pk: row.pk, sk: row.sk },
              UpdateExpression:
                share > 0
                  ? "SET reconciledUsd = :share ADD costUsd :delta"
                  : "REMOVE reconciledUsd ADD costUsd :delta",
              // Another run of this may have adjusted the row since it was read.
              ConditionExpression: row.reconciledUsd
                ? "reconciledUsd = :was"
                : "attribute_exists(pk) AND attribute_not_exists(reconciledUsd)",
              ExpressionAttributeValues: {
                ...(row.reconciledUsd ? { ":was": row.reconciledUsd } : {}),
                ...(share > 0 ? { ":share": share } : {}),
                ":delta": round4(share - Number(row.reconciledUsd ?? 0)),
              },
            }),
          );
        } catch (error) {
          // Another check adjusted this row first; it finishes the month.
          if (!isConditionalFailure(error)) throw error;
          raced = true;
          break;
        }
        added += share;
      }
      if (raced) continue;
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.reconciliation(month),
            type: "reconciliation",
            month,
            ...gap,
            addedUsd: round4(added),
            checkedAt: now.toISOString(),
          },
        }),
      );
      done.push({ month, ...gap });
    }
    return done;
  }

  /**
   * The gap between Kado's count and the provider's bill for this month, as
   * the last check recorded it; undefined when none was made or the two are
   * within tolerance. Said in the next check-in.
   */
  public async spendGap(): Promise<
    ({ month: string } & DayGap & { checkedAt: string }) | undefined
  > {
    const month = monthOf(this.now());
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.reconciliation(month),
      }),
    );
    if (!Item?.exceeded) return undefined;
    return {
      month,
      kadoUsd: Number(Item.kadoUsd),
      billUsd: Number(Item.billUsd),
      gapUsd: Number(Item.gapUsd),
      gapShare: Number(Item.gapShare),
      useUsd: Number(Item.useUsd),
      exceeded: true,
      checkedAt: String(Item.checkedAt ?? ""),
    };
  }

  /**
   * Count a run whose result arrived after its assignment moved on (it was
   * superseded or already finished): it cost what it cost. Once per attempt.
   */
  private async countLateUsage(
    assignment: AssignmentRecord,
    attemptId: string,
    usage: Usage | undefined,
  ): Promise<void> {
    if (!usage) return;
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.attempt(assignment.assignmentId, attemptId),
                UpdateExpression: "SET #usage = :usage, countedAt = :now",
                ConditionExpression: "attribute_not_exists(countedAt)",
                ExpressionAttributeNames: { "#usage": "usage" },
                ExpressionAttributeValues: { ":usage": usage, ":now": now },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignment.assignmentId),
                UpdateExpression: "ADD costUsd :cost",
                ExpressionAttributeValues: { ":cost": usage.costUsd ?? 0 },
              },
            },
            this.spendAdd(assignment.repository, usage, now),
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) return;
      throw error;
    }
  }

  /**
   * Count a model call the Lead made: toward the organization's spend like
   * any call, and toward the Lead's own share of the monthly cap.
   */
  public async countLeadCall(org: string, usage: Usage): Promise<void> {
    const priced = await this.priced(usage);
    await this.client.send(
      new UpdateCommand(
        this.spendAdd(
          `${org}/_lead`,
          priced,
          this.now().toISOString(),
          0,
          0,
          priced?.costUsd ?? 0,
        ).Update,
      ),
    );
  }

  /**
   * What the Lead has spent this month against its share of the Kado org's
   * cap: the budget, whether it's near it (80%) and whether it's used it.
   */
  public async leadSpend(owner: string): Promise<{
    readonly spentUsd: number;
    readonly budgetUsd: number;
    readonly near: boolean;
    readonly over: boolean;
  }> {
    const scope = await this.kadoOrgFor({ githubOwner: owner });
    const month = monthOf(this.now());
    const [settings, items] = await Promise.all([
      this.getOrgSettings(scope.id, scope),
      Promise.all(
        scope.githubOrgs.map((login) => this.spendItem(month, login)),
      ),
    ]);
    const spentUsd = items.reduce((sum, i) => sum + Number(i?.leadUsd ?? 0), 0);
    const budgetUsd = leadBudgetUsd(settings, this.defaultCapUsd);
    return {
      spentUsd,
      budgetUsd,
      near: leadNearBudget(spentUsd, settings, this.defaultCapUsd),
      over: spentUsd >= budgetUsd,
    };
  }

  /**
   * Count a conversation turn Kado answered in the coordinator, without a
   * machine, toward its organization's spend this month: its model calls'
   * cost, and one run when it answered (a turn handed to a machine counts
   * as that machine's run). Once per turn, however often it's retried.
   * False when it was already counted, or there's nothing to count.
   */
  public async countTurnSpend(
    org: string,
    usage: Usage | undefined,
    turnId: string,
    options: { readonly run?: boolean } = {},
  ): Promise<boolean> {
    if (!usage) return false;
    usage = await this.priced(usage);
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.delivery("turn-spend", turnId),
                  type: "delivery",
                  receivedAt: now,
                  usage,
                  [TABLE_KEYS.ttl]:
                    Math.floor(this.now().getTime() / 1000) + 40 * 86_400,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            this.spendAdd(
              `${org}/_conversation`,
              usage,
              now,
              options.run === false ? 0 : 1,
            ),
          ],
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /**
   * Count pictures a run generated: toward the run, and the cost toward its
   * organization's spend this month. Refused (false) when they'd take the
   * run past its count cap, or it's already at its size cap (a picture's
   * size isn't known until it's made); both are checked where the counts
   * are kept, so two calls at once can't both squeeze in.
   */
  public async chargeImages(
    assignment: Pick<AssignmentRecord, "assignmentId" | "repository">,
    use: ImageUse,
    caps: { readonly count: number; readonly bytes: number },
  ): Promise<boolean> {
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignment.assignmentId),
                UpdateExpression:
                  "ADD imageCount :n, imageBytes :b, imageCostUsd :c, costUsd :c",
                ConditionExpression:
                  "attribute_exists(pk) AND (attribute_not_exists(imageCount) OR imageCount <= :maxN) AND (attribute_not_exists(imageBytes) OR imageBytes < :maxB)",
                ExpressionAttributeValues: {
                  ":n": use.count,
                  ":b": use.bytes,
                  ":c": use.costUsd,
                  ":maxN": caps.count - use.count,
                  ":maxB": caps.bytes,
                },
              },
            },
            this.spendAdd(
              assignment.repository,
              { costUsd: use.costUsd },
              now,
              0,
              use.costUsd,
            ),
          ],
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /**
   * Take queued work off its pool's queue because its organization is at
   * its cap. It stays queued; a GitHub issue it came from hears why, once.
   * False when another claim or change got to it first.
   */
  private async holdForBudget(
    candidate: AssignmentRecord,
    spend: OrgSpend,
  ): Promise<boolean> {
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(candidate.assignmentId),
                UpdateExpression:
                  "SET gsi1pk = :held, gsi1sk = :hsk, heldAt = :now",
                ConditionExpression:
                  "#state = :queued AND generation = :gen AND gsi1pk = :q",
                ExpressionAttributeNames: { "#state": "state" },
                ExpressionAttributeValues: {
                  ":held": INDEX.held,
                  ":hsk": `${spend.org}#${candidate.createdAt}#${candidate.assignmentId}`,
                  ":now": now,
                  ":queued": "queued",
                  ":gen": candidate.generation,
                  ":q": queueFor(candidate.poolId),
                },
              },
            },
            ...(this.holdsIssue(
              candidate.source,
              candidate.kind,
              orgOf(candidate.repository),
            )
              ? [
                  this.outboxPut({
                    taskId: candidate.taskId,
                    assignmentId: candidate.assignmentId,
                    state: "queued",
                    reason: BUDGET_HOLD,
                    detail: { hold: holdLine(spend) },
                    source: candidate.source,
                    now,
                  }),
                ]
              : []),
          ],
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
        return false;
      }
      throw error;
    }
  }

  /** Whether held work came from a GitHub issue, which gets the hold line. */
  private holdsIssue(
    source: SourceRef,
    kind: AssignmentKind | undefined,
    org: string,
  ): boolean {
    return (
      source.kind === "github" &&
      kind !== "qa" &&
      kind !== "review" &&
      issueWork(org, source.context)
    );
  }

  /**
   * Put held work back on its pool's queue, in the order it arrived, for
   * every organization (or just `org`) that's under its cap again: raised,
   * or a new month. Run by the scheduled backstop. Returns how many went.
   */
  public async releaseHeld(org?: string): Promise<number> {
    const held = (
      await this.queryAll({
        IndexName: "gsi1",
        KeyConditionExpression: org
          ? "gsi1pk = :h AND begins_with(gsi1sk, :org)"
          : "gsi1pk = :h",
        ExpressionAttributeValues: {
          ":h": INDEX.held,
          ...(org ? { ":org": `${org.toLowerCase()}#` } : {}),
        },
      })
    ).map((item) => strip(item) as unknown as AssignmentRecord);
    const seen = new Map<string, OrgSpend>();
    let released = 0;
    for (const assignment of held) {
      if (await this.budgetReached(orgOf(assignment.repository), seen)) {
        continue;
      }
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key.assignment(assignment.assignmentId),
            UpdateExpression:
              "SET gsi1pk = :q, gsi1sk = :qsk, updatedAt = :now REMOVE heldAt",
            ConditionExpression: "#state = :queued AND gsi1pk = :h",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: {
              ":q": queueFor(assignment.poolId),
              ":qsk": `${assignment.createdAt}#${assignment.assignmentId}`,
              ":now": this.now().toISOString(),
              ":queued": "queued",
              ":h": INDEX.held,
            },
          }),
        );
        released++;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    return released;
  }

  /**
   * This month's notices that are due: a warning at 80% of an
   * organization's cap and a notice at the cap, each taken (recorded) here
   * so it's handed out once a month. Reaching the cap takes the warning
   * too, so a raised cap doesn't bring a late one.
   */
  public async dueBudgetNotices(): Promise<
    Array<{ kind: "warn" | "cap"; spend: OrgSpend }>
  > {
    const month = monthOf(this.now());
    const items = await this.queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `SPEND#${month}` },
    });
    const due: Array<{ kind: "warn" | "cap"; spend: OrgSpend }> = [];
    // One notice per Kado org, however many of its GitHub organizations
    // spent: a Kado org of one keeps its notices on its own spend row, a
    // Kado org on a row of its own.
    const notices = new Map(items.map((i) => [String(i.sk), i]));
    const scopes = new Map<string, KadoOrgScope>();
    for (const item of items) {
      if (item.type !== "spend") continue;
      const scope = await this.kadoOrgFor({ githubOwner: String(item.org) });
      scopes.set(scope.pk, scope);
    }
    for (const scope of scopes.values()) {
      const noticeKey = scope.seeded
        ? key.kadoSpend(month, scope.id)
        : key.spend(month, scope.id);
      const item = notices.get(noticeKey.sk);
      if (item?.cappedAt) continue;
      const spend = await this.spendFor(scope);
      const kind = atCap(spend)
        ? "cap"
        : !item?.warnedAt && spend.costUsd >= spend.capUsd * WARN_AT
          ? "warn"
          : undefined;
      if (!kind) continue;
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: noticeKey,
            UpdateExpression:
              kind === "cap"
                ? "SET cappedAt = :now, warnedAt = if_not_exists(warnedAt, :now)"
                : "SET warnedAt = :now",
            ConditionExpression:
              kind === "cap"
                ? "attribute_not_exists(cappedAt)"
                : "attribute_not_exists(warnedAt)",
            ExpressionAttributeValues: { ":now": this.now().toISOString() },
          }),
        );
        due.push({ kind, spend });
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
      }
    }
    return due;
  }

  /** Every item a query finds, page after page. */
  private async queryAll(
    input: Omit<
      ConstructorParameters<typeof QueryCommand>[0],
      "TableName" | "ExclusiveStartKey"
    >,
  ): Promise<Array<Record<string, unknown>>> {
    const items: Array<Record<string, unknown>> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          ...input,
          TableName: this.tableName,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  /** What the last check-in on a board reported. */
  public async getCheckinReport(
    board: string,
  ): Promise<CheckinReport | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.checkinReport(board),
      }),
    );
    return Item ? (strip(Item) as unknown as CheckinReport) : undefined;
  }

  /** Keep what a check-in reported on a board. */
  public async putCheckinReport(report: CheckinReport): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinReport(report.board),
          type: "checkin_report",
          ...report,
        },
      }),
    );
  }

  /** Hold what a check-in found until its post succeeds. */
  public async putPendingCheckinReport(
    assignmentId: string,
    report: CheckinReport,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinPending(assignmentId, report.board),
          type: "checkin_pending",
          ...report,
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
        },
      }),
    );
  }

  /** The check-in posted: what it found is now what the board last reported. */
  public async commitCheckinReports(assignmentId: string): Promise<void> {
    const { Items } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: {
          ":pk": key.checkinPending(assignmentId, "x").pk,
        },
      }),
    );
    for (const Item of Items ?? []) {
      const { pk, sk, type: _t, [TABLE_KEYS.ttl]: _ttl, ...rest } = Item;
      await this.putCheckinReport(rest as unknown as CheckinReport);
      await this.client.send(
        new DeleteCommand({ TableName: this.tableName, Key: { pk, sk } }),
      );
    }
  }

  /** A check-in's thread, so replies there count as answers. */
  public async putCheckinThread(
    team: string,
    channel: string,
    threadTs: string,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinThread(team, channel, threadTs),
          type: "checkin_thread",
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
        },
      }),
    );
  }

  /** The latest urgent DM to a person, and the run waiting on them, if any. */
  public async putUrgentDm(
    team: string,
    user: string,
    dm: { channel: string; taskId?: string },
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinUrgentDm(team, user),
          type: "checkin_urgent_dm",
          ...dm,
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
        },
      }),
    );
  }

  public async getUrgentDm(
    team: string,
    user: string,
  ): Promise<{ channel: string; taskId?: string } | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.checkinUrgentDm(team, user),
      }),
    );
    return Item
      ? {
          channel: String(Item.channel),
          ...(Item.taskId ? { taskId: String(Item.taskId) } : {}),
        }
      : undefined;
  }

  /** Remember what a person was asked in a check-in, until they reply. */
  public async addCheckinAsks(
    team: string,
    user: string,
    items: ReadonlyArray<string>,
  ): Promise<void> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.checkinAsks(team, user),
      }),
    );
    const known = (Item?.items as Array<string> | undefined) ?? [];
    const all = [...new Set([...known, ...items])].slice(-50);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinAsks(team, user),
          type: "checkin_asks",
          items: all,
        },
      }),
    );
  }

  /**
   * A person replied in a check-in's thread or in the DM Kado sent them:
   * whatever check-ins asked them counts as answered, so nudges to them
   * start over. Anywhere else, it isn't an answer.
   */
  public async noteCheckinReply(
    team: string,
    user: string,
    where: { channel: string; threadTs?: string; direct: boolean },
  ): Promise<void> {
    if (where.direct) {
      const dm = await this.getUrgentDm(team, user);
      if (dm?.channel !== where.channel) return;
    } else {
      if (!where.threadTs) return;
      const { Item: thread } = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: key.checkinThread(team, where.channel, where.threadTs),
        }),
      );
      if (!thread) return;
    }
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.checkinAsks(team, user),
      }),
    );
    const items = (Item?.items as Array<string> | undefined) ?? [];
    if (!Item) return;
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key.checkinAsks(team, user),
      }),
    );
    for (const item of items) await this.noteCheckinAction(item, "reply");
  }

  /** Whether a person's one DM for a check-in run has been taken. */
  public async hasCheckinDm(
    assignmentId: string,
    login: string,
  ): Promise<boolean> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.checkinDm(assignmentId, login),
      }),
    );
    return !!Item;
  }

  /** Take a person's one DM for a check-in run; false if it already sent it. */
  public async takeCheckinDm(
    assignmentId: string,
    login: string,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.checkinDm(assignmentId, login),
            type: "checkin_dm",
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** What check-ins did about an issue or PR ("owner/repo#n"). */
  public async getCheckinItem(item: string): Promise<CheckinItemRecord> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.checkinItem(item) }),
    );
    return Item
      ? (strip(Item) as unknown as CheckinItemRecord)
      : { item: item.toLowerCase(), actions: [] };
  }

  /** Record what a check-in did about an issue or PR. */
  public async noteCheckinAction(
    item: string,
    action: string,
    detail?: string,
  ): Promise<void> {
    const at = this.now().toISOString();
    const current = await this.getCheckinItem(item);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.checkinItem(item),
          type: "checkin_item",
          item: item.toLowerCase(),
          ...(action === "nudge"
            ? { lastNudgeAt: at }
            : current.lastNudgeAt
              ? { lastNudgeAt: current.lastNudgeAt }
              : {}),
          actions: [
            { action, at, ...(detail ? { detail: detail.slice(0, 300) } : {}) },
            ...current.actions,
          ].slice(0, 10),
        },
      }),
    );
  }

  /**
   * Take one of a check-in run's nudges; false once it has sent `max`.
   * Safe against a run calling twice at once.
   */
  public async takeCheckinNudge(
    assignmentId: string,
    max: number,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.checkinRun(assignmentId),
          UpdateExpression: "ADD nudges :one SET #type = :type",
          ConditionExpression: "attribute_not_exists(nudges) OR nudges < :max",
          ExpressionAttributeNames: { "#type": "type" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":max": max,
            ":type": "checkin_run",
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** What people told Kado to remember in a channel, oldest first. */
  public async getChannelNotes(
    team: string,
    channel: string,
  ): Promise<Array<ChannelNote>> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.slackChannelNotes(team, channel),
      }),
    );
    return (Item?.notes as Array<ChannelNote> | undefined) ?? [];
  }

  /** Remember something for a channel; the oldest go once it's full. */
  public async addChannelNote(
    team: string,
    channel: string,
    text: string,
    by: string,
  ): Promise<ChannelNote> {
    const trimmed = text.trim();
    if (!trimmed) throw new CoordinatorError("bad_request", "empty note");
    if (trimmed.length > MAX_CHANNEL_NOTE_CHARS) {
      throw new CoordinatorError(
        "bad_request",
        `notes are at most ${MAX_CHANNEL_NOTE_CHARS} characters`,
      );
    }
    const note: ChannelNote = {
      id: newId("cn").slice(0, 11),
      text: trimmed,
      by,
      at: this.now().toISOString(),
    };
    const notes = [...(await this.getChannelNotes(team, channel)), note].slice(
      -MAX_CHANNEL_NOTES,
    );
    await this.putChannelNotes(team, channel, notes);
    return note;
  }

  /** Forget a channel note; returns whether there was one. */
  public async removeChannelNote(
    team: string,
    channel: string,
    id: string,
  ): Promise<boolean> {
    const notes = await this.getChannelNotes(team, channel);
    const kept = notes.filter((n) => n.id !== id);
    if (kept.length === notes.length) return false;
    await this.putChannelNotes(team, channel, kept);
    return true;
  }

  private async putChannelNotes(
    team: string,
    channel: string,
    notes: ReadonlyArray<ChannelNote>,
  ) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.slackChannelNotes(team, channel),
          type: "slack_channel_notes",
          team,
          channel,
          notes,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
  }

  public async removeSlackChannel(team: string, channel: string) {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.slackChannel(team, channel),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `${channel} has no default`);
      }
      throw error;
    }
  }

  /**
   * Link an organization to a workspace. One workspace per organization:
   * linking one that another workspace has is refused. The organization
   * joins the workspace's Kado org, which is made on the first link with
   * the organizations the workspace already serves; one in another Kado
   * org is refused.
   */
  public async linkOrg(
    org: string,
    team: string,
    linkedBy: string,
  ): Promise<OrgLinkRecord> {
    const linked = await this.getOrgLink(org);
    if (linked && linked.team !== team) {
      throw new CoordinatorError(
        "conflict",
        `${org} belongs to another workspace`,
      );
    }
    let kadoOrg = (await this.kadoOrgFor({ slackTeam: team }))?.id;
    const current = await this.kadoOrgFor({ githubOwner: org });
    if (current.seeded && current.id !== kadoOrg) {
      throw new CoordinatorError(
        "conflict",
        `${org.toLowerCase()} belongs to another Kado org`,
      );
    }
    const workspaceBefore = await this.getSlackWorkspace(team);
    if (!kadoOrg) {
      const name = workspaceBefore?.name ?? org.toLowerCase();
      const created = await this.kadoOrgs.createUnique(
        [workspaceBefore?.name ?? "", org, `slack-${team}`],
        name,
      );
      kadoOrg = created.id;
      await this.kadoOrgs.connect(
        kadoOrg,
        { provider: "slack", accountId: team },
        linkedBy,
      );
      // What the workspace already served joins too, unless another Kado
      // org has it.
      for (const owner of workspaceBefore?.owners ?? []) {
        if (owner === org.toLowerCase()) continue;
        await this.kadoOrgs
          .connect(kadoOrg, { provider: "github", accountId: owner }, linkedBy)
          .catch((error: unknown) => {
            if (!(error instanceof CoordinatorError)) throw error;
          });
      }
    }
    await this.kadoOrgs.connect(
      kadoOrg,
      { provider: "github", accountId: org },
      linkedBy,
    );
    this.roles.clear();
    const record: OrgLinkRecord = {
      org: org.toLowerCase(),
      team,
      linkedBy,
      linkedAt: this.now().toISOString(),
    };
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { ...key.orgLink(org), type: "org_link", ...record },
          ConditionExpression: "attribute_not_exists(pk) OR team = :team",
          ExpressionAttributeValues: { ":team": team },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError(
          "conflict",
          `${org} belongs to another workspace`,
        );
      }
      throw error;
    }
    const workspace = await this.getSlackWorkspace(team);
    const owners = new Set(workspace?.owners ?? []);
    owners.add(org.toLowerCase());
    await this.putSlackWorkspace(team, {
      ...(workspace?.name ? { name: workspace.name } : {}),
      owners: [...owners],
    });
    return record;
  }

  /**
   * An account's repositories moved to another, such as a person's to their
   * new organization: what Kado keeps for the account (its machines, working
   * hours and notes) moves with them, unless the new account has its own,
   * and the workspace stops serving the old one. Both must be linked to
   * this workspace. Returns how many records moved.
   */
  public async moveOwner(
    from: string,
    to: string,
    team: string,
  ): Promise<number> {
    for (const account of [from, to]) {
      if ((await this.getOrgLink(account))?.team !== team) {
        throw new CoordinatorError(
          "bad_request",
          `${account} isn't linked to this workspace`,
        );
      }
    }
    const target = to.toLowerCase();
    const Items: Array<Record<string, unknown>> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": key.owner(from).pk },
          ExclusiveStartKey: start,
        }),
      );
      Items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    let moved = 0;
    for (const item of Items) {
      const { pk: _pk, ...rest } = item;
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...rest,
              pk: key.owner(to).pk,
              ...("owner" in rest ? { owner: target } : {}),
            },
            ConditionExpression: "attribute_not_exists(pk)",
          }),
        );
        moved++;
      } catch (error) {
        // The new account's own settings win.
        if (!isConditionalFailure(error)) throw error;
      }
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: item.pk, sk: item.sk },
        }),
      );
    }
    await this.client.send(
      new DeleteCommand({ TableName: this.tableName, Key: key.orgLink(from) }),
    );
    // It leaves the workspace's Kado org; `to` joined it when it was linked.
    const kadoOrg = await this.kadoOrgFor({ slackTeam: team });
    if (
      kadoOrg &&
      (await this.kadoOrgs.getConnection(kadoOrg.id, "github", from))
    ) {
      await this.kadoOrgs.disconnect(kadoOrg.id, "github", from);
    }
    if (
      kadoOrg &&
      !(await this.kadoOrgs.getConnection(kadoOrg.id, "github", to))
    ) {
      await this.kadoOrgs.connect(
        kadoOrg.id,
        { provider: "github", accountId: to },
        "move",
      );
    }
    // Its roles and models moved with the rest of its settings.
    this.roles.clear();
    const workspace = await this.getSlackWorkspace(team);
    if (workspace) {
      await this.putSlackWorkspace(team, {
        ...(workspace.name ? { name: workspace.name } : {}),
        owners: workspace.owners.filter((o) => o !== from.toLowerCase()),
      });
    }
    return moved;
  }

  public async getOrgLink(org: string): Promise<OrgLinkRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.orgLink(org) }),
    );
    return Item ? (strip(Item) as unknown as OrgLinkRecord) : undefined;
  }

  /** Organizations linked through onboarding, which Kado serves. */
  public async listOrgLinks(): Promise<Array<OrgLinkRecord>> {
    return (await this.scanType("org_link")) as unknown as Array<OrgLinkRecord>;
  }

  public async putOnboarding(
    record: Omit<OnboardingRecord, "updatedAt">,
  ): Promise<OnboardingRecord> {
    const full = { ...record, updatedAt: this.now().toISOString() };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.onboarding(record.team), type: "onboarding", ...full },
      }),
    );
    return full;
  }

  public async listOnboardings(): Promise<Array<OnboardingRecord>> {
    return (await this.scanType(
      "onboarding",
    )) as unknown as Array<OnboardingRecord>;
  }

  public async getOnboarding(
    team: string,
  ): Promise<OnboardingRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.onboarding(team) }),
    );
    return Item ? (strip(Item) as unknown as OnboardingRecord) : undefined;
  }

  public async putSlackUser(user: string, login: string, team?: string) {
    const record: SlackUserRecord = {
      user,
      login,
      ...(team ? { team } : {}),
      linkedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.slackUser(user), type: "slack_user", ...record },
      }),
    );
    return record;
  }

  public async getSlackUser(
    user: string,
  ): Promise<SlackUserRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.slackUser(user) }),
    );
    return Item ? (strip(Item) as unknown as SlackUserRecord) : undefined;
  }

  /** Save who a GitHub login is in a Slack workspace, for mentions only. */
  public async putSlackMention(
    team: string,
    login: string,
    user: string,
    by: string,
  ): Promise<SlackMentionRecord> {
    const record: SlackMentionRecord = {
      login: login.toLowerCase(),
      user,
      team,
      by,
      at: this.now().toISOString(),
    };
    // One Slack person per login and workspace: the newest word wins.
    for (const old of await this.slackMentionRecords(login)) {
      if (old.team === team && old.user !== user) {
        await this.client.send(
          new DeleteCommand({
            TableName: this.tableName,
            Key: key.slackMention(login, old.user),
          }),
        );
      }
    }
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.slackMention(login, user),
          type: "slack_mention",
          ...record,
        },
      }),
    );
    return record;
  }

  private async slackMentionRecords(
    login: string,
  ): Promise<Array<SlackMentionRecord>> {
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: {
          ":pk": key.slackMention(login, "").pk,
        },
      }),
    );
    return Items.map(strip) as unknown as Array<SlackMentionRecord>;
  }

  /**
   * How to mention each GitHub login in a Slack workspace: the person who
   * signed in as it, else who someone said it is there. Logins nobody
   * linked are left out.
   */
  public async slackMentions(
    team: string,
    logins: ReadonlyArray<string>,
  ): Promise<Map<string, SlackMention>> {
    const wanted = new Set(logins.map((l) => l.toLowerCase()));
    const found = new Map<string, SlackMention>();
    for (const login of wanted) {
      const told = (await this.slackMentionRecords(login)).find(
        (r) => r.team === team,
      );
      if (told) found.set(login, { user: told.user, how: "told" });
    }
    // Signing in proves it, so it wins. A person has a Slack id per
    // workspace: older records don't say which, so one is trusted only
    // when it's the only one.
    const signedIn = new Map<string, Array<SlackUserRecord>>();
    for (const record of (await this.scanType(
      "slack_user",
    )) as unknown as Array<SlackUserRecord>) {
      const login = record.login.toLowerCase();
      if (!wanted.has(login)) continue;
      if (record.team && record.team !== team) continue;
      signedIn.set(login, [...(signedIn.get(login) ?? []), record]);
    }
    for (const [login, records] of signedIn) {
      const here = records.filter((r) => r.team === team);
      const pick = here[0] ?? (records.length === 1 ? records[0] : undefined);
      if (pick) found.set(login, { user: pick.user, how: "signed_in" });
    }
    return found;
  }

  /**
   * A Slack thread wants to hear how Kado's work on an issue goes, wherever
   * it's started. Kept for two weeks.
   */
  public async watchIssue(
    issueNodeId: string,
    thread: { team: string; channel: string; threadTs: string },
  ) {
    const id = `${thread.team}:${thread.channel}:${thread.threadTs}`;
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.issueWatcher(issueNodeId, id),
          type: "issue_watcher",
          ...thread,
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 14 * 86_400,
        },
      }),
    );
  }

  public async issueWatchers(
    issueNodeId: string,
  ): Promise<Array<{ team: string; channel: string; threadTs: string }>> {
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": `WATCH#${issueNodeId}` },
      }),
    );
    return Items.map((i) => ({
      team: String(i.team),
      channel: String(i.channel),
      threadTs: String(i.threadTs),
    }));
  }

  /** Keep a request until its sender links GitHub; at most a day. */
  public async holdSlackRequest(user: string, envelope: IngressEnvelope) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.slackUserHold(user, envelope.deliveryId),
          type: "slack_user_hold",
          envelope,
          [TABLE_KEYS.ttl]: Math.floor(this.now().getTime() / 1000) + 86_400,
        },
      }),
    );
  }

  /** Take the requests held for a person, oldest first, removing them. */
  public async takeSlackRequests(
    user: string,
  ): Promise<Array<IngressEnvelope>> {
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :hold)",
        ExpressionAttributeValues: {
          ":pk": key.slackUser(user).pk,
          ":hold": "HOLD#",
        },
      }),
    );
    for (const item of Items) {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk: item.pk, sk: item.sk },
        }),
      );
    }
    return Items.map((i) => i.envelope as IngressEnvelope).sort((a, b) =>
      a.receivedAt.localeCompare(b.receivedAt),
    );
  }

  /**
   * The open task for a conversation (a Slack thread, a GitHub issue), so a
   * reply there reaches it. The newest task wins.
   */
  public async taskForConversation(
    conversation: string,
  ): Promise<TaskRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.conversation(conversation),
      }),
    );
    return Item ? this.getTask(String(Item.taskId)) : undefined;
  }

  /** A conversation with the assistant; gone a week after it last moved. */
  public async getChat(
    conversation: string,
  ): Promise<
    | { messages: Array<ChatMessage>; startedBy: string; org?: string }
    | undefined
  > {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.chat(conversation),
      }),
    );
    if (!Item) return undefined;
    return {
      messages: JSON.parse(String(Item.messages)) as Array<ChatMessage>,
      startedBy: String(Item.startedBy),
      ...(Item.org ? { org: String(Item.org) } : {}),
    };
  }

  public async putChat(
    conversation: string,
    messages: ReadonlyArray<ChatMessage>,
    user: string,
    org?: string,
  ) {
    const current = await this.getChat(conversation);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.chat(conversation),
          type: "chat",
          messages: JSON.stringify(messages),
          startedBy: current?.startedBy ?? user,
          ...((current?.org ?? org) ? { org: current?.org ?? org } : {}),
          updatedAt: this.now().toISOString(),
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
        },
      }),
    );
  }

  /** Keep a proposal until someone confirms or discards it, at most a week. */
  public async putProposal(proposal: ProposalRecord) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.proposal(proposal.id),
          type: "proposal",
          ...proposal,
          payload: JSON.stringify(proposal.payload),
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
        },
      }),
    );
  }

  /**
   * Take a proposal to act on it, removing it so a second click does
   * nothing. Undefined when it's gone already.
   */
  public async takeProposal(id: string): Promise<ProposalRecord | undefined> {
    try {
      const { Attributes } = await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.proposal(id),
          ConditionExpression: "attribute_exists(pk)",
          ReturnValues: "ALL_OLD",
        }),
      );
      if (!Attributes) return undefined;
      const item = strip(Attributes) as Record<string, unknown>;
      return {
        ...(item as unknown as ProposalRecord),
        payload: JSON.parse(String(item.payload)) as Record<string, unknown>,
      };
    } catch (error) {
      if (isConditionalFailure(error)) return undefined;
      throw error;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Guard                                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * The repositories a run may act on besides its own and its workspace's
   * (the repository's `related` ones), its Kado org's extra egress hosts,
   * and the origins a QA run's browser may reach.
   */
  public async runGuardInfo(assignment: {
    readonly repository: string;
  }): Promise<RunGuardInfo> {
    const settings = (await this.getRepository(assignment.repository))
      ?.settings;
    const scope = await this.kadoOrgFor({
      githubOwner: assignment.repository.split("/")[0],
    }).catch(() => undefined);
    return {
      related: (settings?.related ?? []).map((r) => r.repository),
      egress: (scope?.egress ?? []).filter((h) => !isAwsEgressName(h)),
      qaOrigins: [
        ...new Set([
          ...(settings?.qa?.origins ?? []),
          ...(settings?.qa?.targets ?? []).flatMap((t) => t.origin ?? []),
        ]),
      ],
    };
  }

  /**
   * The extra egress hosts of the Kado orgs these GitHub owners belong to,
   * on top of the base allowlist, each once.
   */
  public async egressForOwners(
    owners: ReadonlyArray<string>,
  ): Promise<Array<string>> {
    const hosts = new Set<string>();
    for (const owner of new Set(owners.map((o) => o.toLowerCase()))) {
      const scope = await this.kadoOrgFor({ githubOwner: owner }).catch(
        () => undefined,
      );
      // An AWS service name stored before such names were refused never
      // reaches a list: AWS goes through the VPC endpoints.
      for (const host of scope?.egress ?? []) {
        if (!isAwsEgressName(host)) hosts.add(host);
      }
    }
    return [...hosts].sort();
  }

  /** The owners whose work a pool takes, for any size. */
  public async poolOwners(poolId: string): Promise<Array<string>> {
    return (await this.listOwners())
      .filter(
        (o) =>
          o.poolId === poolId || Object.values(o.sizes ?? {}).includes(poolId),
      )
      .map((o) => o.owner);
  }

  /**
   * The extra egress hosts for a worker's own egress proxy (a laptop's
   * sidecar): its pool's owners' Kado orgs, the organizations it answers
   * conversations for, and, for a worker in no pool, the owners of the
   * repositories it says it clones. Those are only owners whose work such
   * a worker can take: ones with no pool. An organization with a pool
   * runs its work there, so a worker outside it never gets its hosts.
   */
  public async workerEgress(
    worker: WorkerRecord,
    owners: ReadonlyArray<string> = [],
  ): Promise<Array<string>> {
    const pool = worker.poolId ?? worker.memberOf;
    let served: Array<string>;
    if (pool) {
      served = await this.poolOwners(pool);
    } else {
      const pooled = new Set(
        (await this.listOwners()).map((o) => o.owner.toLowerCase()),
      );
      served = owners.filter((o) => !pooled.has(o.toLowerCase()));
    }
    return this.egressForOwners([
      ...served,
      ...(worker.conversationsFor ?? []),
    ]);
  }

  /** Keep something the guard held until a person decides, or it expires. */
  public async putHeld(record: HeldRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.held(record.id),
          type: "held",
          ...record,
          send: JSON.stringify(record.send),
          // Kept a day past its expiry, so a late answer hears it was dropped.
          [TABLE_KEYS.ttl]:
            Math.floor(Date.parse(record.expiresAt) / 1000) + 86_400,
        },
      }),
    );
  }

  public async getHeld(id: string): Promise<HeldRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.held(id) }),
    );
    return Item ? heldOf(Item) : undefined;
  }

  /**
   * Take a held action to decide on it, so a second answer does nothing.
   * Undefined when it's gone already.
   */
  public async takeHeld(id: string): Promise<HeldRecord | undefined> {
    try {
      const { Attributes } = await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.held(id),
          ConditionExpression: "attribute_exists(pk)",
          ReturnValues: "ALL_OLD",
        }),
      );
      return Attributes ? heldOf(Attributes) : undefined;
    } catch (error) {
      if (isConditionalFailure(error)) return undefined;
      throw error;
    }
  }

  /**
   * Add to a run's guard counts (comments, issues) and return the new
   * totals, counted atomically so parallel calls can't both slip under.
   */
  public async countGuarded(
    assignmentId: string,
    counts: Record<string, number>,
  ): Promise<Record<string, number>> {
    const names = Object.keys(counts);
    if (!names.length) return {};
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.guardCounts(assignmentId),
        UpdateExpression: `ADD ${names.map((_, i) => `#c${i} :v${i}`).join(", ")} SET #type = :type, #ttl = :ttl`,
        ExpressionAttributeNames: {
          ...Object.fromEntries(names.map((n, i) => [`#c${i}`, n])),
          "#type": "type",
          "#ttl": TABLE_KEYS.ttl,
        },
        ExpressionAttributeValues: {
          ...Object.fromEntries(names.map((n, i) => [`:v${i}`, counts[n]])),
          ":type": "guard_counts",
          ":ttl":
            Math.floor(this.now().getTime() / 1000) +
            EVENT_RETENTION_DAYS * 86_400,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return Object.fromEntries(
      names.map((n) => [n, Number(Attributes?.[n] ?? 0)]),
    );
  }

  /**
   * One of the guard's decisions, in the run's events beside what the
   * worker sends. Never the action's content.
   */
  public async recordGuardEvent(
    assignmentId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const assignment = await this.getAssignment(assignmentId);
    const eventId = newId("evt");
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.event(assignmentId, eventId),
          type: "event",
          attemptId: assignment?.currentAttemptId ?? "coordinator",
          generation: assignment?.generation ?? 0,
          eventId,
          eventType: "guard.decision",
          at: this.now().toISOString(),
          data: { by: "coordinator", ...data },
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) +
            EVENT_RETENTION_DAYS * 86_400,
        },
      }),
    );
  }

  /**
   * The guard refused one of the run's actions: its worker hears it on
   * the next heartbeat and stops the run with needs_permission. The first
   * refusal is the one kept.
   */
  public async denyRun(
    assignmentId: string,
    denial: GuardDenial,
  ): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression: "SET guardDenied = :d",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(guardDenied)",
          ExpressionAttributeValues: { ":d": denial },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
  }

  /**
   * Let a run's held publish through, and deliver its outbox record again:
   * a person allowed what the outbound scan held.
   */
  public async allowOutbound(
    record: OutboxRecord,
    fingerprint: string,
  ): Promise<void> {
    const now = this.now().toISOString();
    await this.client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: key.assignment(record.assignmentId),
              UpdateExpression:
                "SET outboundAllowed = list_append(if_not_exists(outboundAllowed, :none), :f)",
              ExpressionAttributeValues: { ":none": [], ":f": [fingerprint] },
            },
          },
          this.outboxPut({
            taskId: record.taskId,
            assignmentId: record.assignmentId,
            state: record.state,
            ...(record.reason ? { reason: record.reason } : {}),
            ...(record.detail ? { detail: record.detail } : {}),
            source: record.source,
            now,
          }),
        ],
      }),
    );
  }

  public async putModelCatalog(catalog: ModelCatalog) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.modelCatalog(),
          type: "model_catalog",
          catalog,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
    return catalog;
  }

  public async getModelCatalog(): Promise<ModelCatalog | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.modelCatalog() }),
    );
    return Item ? (Item.catalog as ModelCatalog) : undefined;
  }

  /** The Slack channel the Kado team (the admin org) reads. */
  public async putSlackAdmin(team: string, channel: string) {
    const record = { team, channel, updatedAt: this.now().toISOString() };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.slackAdmin(), type: "slack_admin", ...record },
      }),
    );
    return record;
  }

  public async getSlackAdmin(): Promise<
    { team: string; channel: string } | undefined
  > {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.slackAdmin() }),
    );
    return Item
      ? { team: String(Item.team), channel: String(Item.channel) }
      : undefined;
  }

  /**
   * A thread handed to the Kado team: Kado passes what's said there to
   * the team's post instead of answering itself, for a month.
   */
  public async putHandoff(
    conversation: string,
    admin: { team: string; channel: string; ts: string },
  ) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.handoff(conversation),
          type: "handoff",
          ...admin,
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 30 * 86_400,
        },
      }),
    );
  }

  public async getHandoff(
    conversation: string,
  ): Promise<{ team: string; channel: string; ts: string } | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.handoff(conversation),
      }),
    );
    return Item
      ? {
          team: String(Item.team),
          channel: String(Item.channel),
          ts: String(Item.ts),
        }
      : undefined;
  }

  /** Remember which thread an admin post is about, to pass replies back. */
  public async putRelay(
    adminTs: string,
    thread: { team: string; channel: string; threadTs: string },
  ) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.relay(adminTs),
          type: "relay",
          ...thread,
          [TABLE_KEYS.ttl]:
            Math.floor(this.now().getTime() / 1000) + 30 * 86_400,
        },
      }),
    );
  }

  public async getRelay(
    adminTs: string,
  ): Promise<{ team: string; channel: string; threadTs: string } | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.relay(adminTs) }),
    );
    return Item
      ? {
          team: String(Item.team),
          channel: String(Item.channel),
          threadTs: String(Item.threadTs),
        }
      : undefined;
  }

  /** Point a conversation at a task, such as a thread asking about it. */
  public async putConversation(conversation: string, taskId: string) {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.conversation(conversation),
          type: "conversation",
          taskId,
          updatedAt: this.now().toISOString(),
        },
      }),
    );
  }

  /** The open task on a conversation, with its running assignment. */
  public async openTask(
    conversation: string,
  ): Promise<{ task: TaskRecord; active: AssignmentRecord } | undefined> {
    const task = await this.taskForConversation(conversation);
    const active = task ? await this.activeAssignment(task) : undefined;
    return task && active ? { task, active } : undefined;
  }

  /** The assignment on a task that's still going, if any. */
  public async activeAssignment(
    task: TaskRecord,
  ): Promise<AssignmentRecord | undefined> {
    for (const id of [...task.assignmentIds].reverse()) {
      const assignment = await this.getAssignment(id);
      if (assignment && !isTerminal(assignment.state)) return assignment;
    }
    return undefined;
  }

  /**
   * Record that a provider's event was handled, for replies that start no
   * task. Returns false when it already was, such as on a retried delivery.
   */
  public async claimEvent(source: string, deliveryId: string) {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.delivery(source, deliveryId),
            type: "delivery",
            receivedAt: this.now().toISOString(),
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /**
   * Count one more stall of a kind in an organization this month, for the
   * Lead to tell a repeat from a one-off. Returns the count so far.
   */
  public async countLeadStall(owner: string, kind: string): Promise<number> {
    const month = monthOf(this.now());
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.delivery(
          "lead-stall",
          `${owner.toLowerCase()}:${month}:${kind}`,
        ),
        UpdateExpression: "ADD stalls :one SET #type = :type, #ttl = :ttl",
        ExpressionAttributeNames: { "#type": "type", "#ttl": TABLE_KEYS.ttl },
        ExpressionAttributeValues: {
          ":one": 1,
          ":type": "delivery",
          ":ttl": Math.floor(this.now().getTime() / 1000) + 40 * 86_400,
        },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    return Number(Attributes?.stalls ?? 1);
  }

  /** Undo a claim whose work failed, so a retry can do it. */
  public async releaseEvent(source: string, deliveryId: string) {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: key.delivery(source, deliveryId),
      }),
    );
  }

  /**
   * Claim a message for the event that brought it. One message can come as
   * several events; only the first acts on it, and that same event retried
   * still may.
   */
  public async claimMessage(message: string, deliveryId: string) {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.delivery("message", message),
            type: "delivery",
            deliveryId,
            receivedAt: this.now().toISOString(),
            // A week is long past any redelivery.
            expiresAtEpoch:
              Math.floor(this.now().getTime() / 1000) + 7 * 86_400,
          },
          ConditionExpression: "attribute_not_exists(pk) OR deliveryId = :d",
          ExpressionAttributeValues: { ":d": deliveryId },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** Keep the rest of a status reply for surfaces that rewrite it whole. */
  public async setTaskStatusRest(taskId: string, rest: string) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        UpdateExpression: "SET statusRest = :r",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":r": rest },
      }),
    );
  }

  /** Route an owner's new work to a pool. Work already queued stays put. */
  /**
   * Send an organization's work to a pool: every job, or, with a size, jobs
   * of that size. The first pool assigned is also its default.
   */
  public async assignOwner(
    owner: string,
    poolId: string,
    size?: TaskSize,
  ): Promise<OwnerRecord> {
    const pool = await this.getPool(poolId);
    if (!pool || pool.status !== "active") {
      throw new CoordinatorError("not_found", `no pool ${poolId}`);
    }
    const current = await this.getOwner(owner);
    const record: OwnerRecord = {
      owner: owner.toLowerCase(),
      poolId: size ? (current?.poolId ?? poolId) : poolId,
      ...(size || current?.sizes
        ? {
            sizes: {
              ...current?.sizes,
              ...(size ? { [size]: poolId } : {}),
            },
          }
        : {}),
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...key.owner(owner), type: "owner", ...record },
      }),
    );
    return record;
  }

  public async unassignOwner(owner: string, size?: TaskSize): Promise<void> {
    if (size) {
      const current = await this.getOwner(owner);
      if (!current?.sizes?.[size]) {
        throw new CoordinatorError("not_found", `${owner} has no ${size} pool`);
      }
      const { [size]: _gone, ...sizes } = current.sizes;
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...key.owner(owner),
            type: "owner",
            ...current,
            sizes,
            updatedAt: this.now().toISOString(),
          },
        }),
      );
      return;
    }
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.owner(owner),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("not_found", `${owner} has no pool`);
      }
      throw error;
    }
  }

  public async listOwners(): Promise<Array<OwnerRecord>> {
    const items = (await this.scanType(
      "owner",
    )) as unknown as Array<OwnerRecord>;
    return items.sort((a, b) => a.owner.localeCompare(b.owner));
  }

  /**
   * The pool an owner's work runs in. Organizations linked through Slack
   * onboarding have none until a cloud admin assigns one (private beta).
   */
  public async poolForOwner(owner: string): Promise<string | undefined> {
    return (await this.getOwner(owner))?.poolId;
  }

  public async getOwner(owner: string): Promise<OwnerRecord | undefined> {
    if (!owner) return undefined;
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.owner(owner) }),
    );
    return Item?.poolId ? (strip(Item) as unknown as OwnerRecord) : undefined;
  }

  /**
   * How full an organization's working column is: its live issue work
   * against two cards for each of its pools' workers. Undefined when it has
   * no pool, as with laptops, which take what they can.
   */
  public async drinking(owner: string): Promise<Drinking | undefined> {
    const record = await this.getOwner(owner);
    if (!record) return undefined;
    let slots = 0;
    for (const poolId of new Set([
      record.poolId,
      ...Object.values(record.sizes ?? {}),
    ])) {
      const pool = poolId ? await this.getPool(poolId) : undefined;
      if (pool?.status === "active") slots += pool.slots;
    }
    if (!slots) return undefined;
    // With a blocked column, a card waiting on a person goes there and
    // stops holding a place in the working column.
    const blockedMoves = await this.movesBlockedCards(owner);
    const live = new Set<string>();
    for (const item of await this.scanType("assignment")) {
      const a = item as unknown as AssignmentRecord;
      if (blockedMoves && a.state === "waiting_for_input") continue;
      if (!isTerminal(a.state) && issueWork(owner, a.source?.context)) {
        live.add(a.taskId);
      }
    }
    // Paused on a question, it's still in the column (unless it moved to
    // the blocked one); waiting on other work to land, it's back in the
    // ready column.
    for (const item of await this.scanType("task")) {
      const t = item as unknown as TaskRecord;
      if (
        !blockedMoves &&
        t.waiting &&
        !t.waiting.on?.length &&
        issueWork(owner, t.source.context)
      ) {
        live.add(t.taskId);
      }
    }
    return { used: live.size, limit: DRINKING_PER_WORKER * slots };
  }

  /** Whether one of an organization's boards has a blocked column. */
  public async movesBlockedCards(owner: string): Promise<boolean> {
    const org = owner.toLowerCase();
    return (await this.listBoards()).some(
      (b) =>
        b.board.split("/")[0].toLowerCase() === org &&
        Boolean(b.settings.columns.blocked),
    );
  }

  /** The pool, and the size it serves, for a job in this repository. */
  private async poolForRepository(
    repository: string,
    size: TaskSize = "medium",
  ): Promise<{ poolId?: string; size: TaskSize }> {
    const owner = await this.getOwner(repository.split("/")[0]);
    return owner ? poolForSize(owner, size) : { size };
  }

  /**
   * A short exclusive lock, so background passes (the pool provisioner) run
   * one at a time. Waits up to `waitMs`; returns the owner token, or
   * undefined if another holder kept it. An expired lock is taken over.
   */
  public async acquireLock(
    name: string,
    ttlMs: number,
    waitMs = 0,
  ): Promise<string | undefined> {
    const owner = newId("lck");
    const deadline = Date.now() + waitMs;
    for (;;) {
      const now = this.now();
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...key.lock(name),
              type: "lock",
              owner,
              expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
            },
            ConditionExpression: "attribute_not_exists(pk) OR expiresAt < :now",
            ExpressionAttributeValues: { ":now": now.toISOString() },
          }),
        );
        return owner;
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
        if (Date.now() >= deadline) return undefined;
        await new Promise((wake) => setTimeout(wake, 1000));
      }
    }
  }

  public async releaseLock(name: string, owner: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.lock(name),
          ConditionExpression: "#owner = :owner",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": owner },
        }),
      );
    } catch (error) {
      // Someone took it over after it expired; nothing of ours to release.
      if (!isConditionalFailure(error)) throw error;
    }
  }

  /** How many assignments wait in a pool's queue. */
  public async queuedCount(poolId: string, which?: WorkKind): Promise<number> {
    let count = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :q",
          ...kindFilter(which, { ":q": queueFor(poolId) }),
          Select: "COUNT",
          ExclusiveStartKey: start,
        }),
      );
      count += page.Count ?? 0;
      start = page.LastEvaluatedKey;
    } while (start);
    return count;
  }

  /** Assignments a pool's workers hold right now, for scaling decisions. */
  public async leasedCount(poolId: string, which?: WorkKind): Promise<number> {
    let count = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const filter = kindFilter(which, { ":l": INDEX.leased, ":p": poolId });
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :l",
          ...filter,
          // Work a pool member holds isn't on the pool's machines.
          FilterExpression: [
            "poolId = :p",
            "(attribute_not_exists(byMember) OR byMember = :nm)",
            ...(filter.FilterExpression ? [filter.FilterExpression] : []),
          ].join(" AND "),
          ExpressionAttributeValues: {
            ...filter.ExpressionAttributeValues,
            ":nm": false,
          },
          Select: "COUNT",
          ExclusiveStartKey: start,
        }),
      );
      count += page.Count ?? 0;
      start = page.LastEvaluatedKey;
    } while (start);
    return count;
  }

  /* ---------------------------------------------------------------------- */
  /* Tasks                                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * Create a task with one queued assignment. Keyed by the source delivery,
   * so a retried delivery returns the existing task instead of a second one.
   */
  public async createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    const now = this.now().toISOString();
    const taskId = newId("tsk");
    const assignmentId = newId("asg");
    // A picked role's level sizes work that has no tier of its own.
    const { poolId, size } = await this.poolForRepository(
      input.repository,
      taskSize(
        input.kind,
        input.tier ??
          (input.role?.machine ? tierOfSize(input.role.size) : undefined),
      ),
    );
    const workspace =
      input.workspace ??
      ((input.kind ?? "code") === "code"
        ? await this.relatedOf(input.repository)
        : []);
    // An organization at its cap: the work waits off the queue from the
    // start, so no pool scales up for it. Conversations always go.
    const held =
      input.kind === "converse"
        ? undefined
        : await this.budgetReached(orgOf(input.repository));
    // The role it's in, kept with it: what it needs of a worker, and what
    // the agent is told.
    const role = await this.roleOfNew(input.repository, input);
    const config = role
      ? await this.configFor(orgOf(input.repository), role, input.tier, taskId)
      : undefined;

    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.delivery(input.source.kind, input.source.deliveryId),
                  type: "delivery",
                  taskId,
                  assignmentId,
                  receivedAt: now,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.task(taskId),
                  type: "task",
                  taskId,
                  title: input.title,
                  source: input.source,
                  assignmentIds: [assignmentId],
                  createdAt: now,
                  ...(input.workflow ? { workflow: input.workflow } : {}),
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.assignment(assignmentId),
                  type: "assignment",
                  assignmentId,
                  taskId,
                  title: input.title,
                  instructions: input.instructions,
                  repository: input.repository,
                  baseRef: input.baseRef ?? "HEAD",
                  ...(workspace.length ? { workspace } : {}),
                  requiredCapabilities: [...(input.requiredCapabilities ?? [])],
                  agentProfile: input.agentProfile,
                  ...(input.tier ? { tier: input.tier } : {}),
                  ...(input.model ? { model: input.model } : {}),
                  ...(input.kind && input.kind !== "code"
                    ? { kind: input.kind }
                    : {}),
                  ...(input.attachments?.length
                    ? { attachments: input.attachments }
                    : {}),
                  ...(input.qaPlan &&
                  (input.qaPlan.steps.length || input.qaPlan.notes)
                    ? { qaPlan: input.qaPlan }
                    : {}),
                  ...(input.memorySources?.length
                    ? { memorySources: input.memorySources }
                    : {}),
                  ...(role ? { role } : {}),
                  ...config,
                  poolId,
                  size,
                  state: "queued",
                  generation: 0,
                  source: input.source,
                  createdAt: now,
                  updatedAt: now,
                  ...this.queuePlace(poolId, assignmentId, now, held),
                },
              },
            },
            this.outboxPut({
              taskId,
              assignmentId,
              state: "queued",
              source: input.source,
              now,
              ...this.holdNotice(input.source, input.kind, held),
            }),
            ...conversationsOf(input.source).map((conversation) => ({
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.conversation(conversation),
                  type: "conversation",
                  taskId,
                  updatedAt: now,
                },
                ...(input.expectConversation?.name === conversation
                  ? input.expectConversation.taskId
                    ? {
                        ConditionExpression: "taskId = :expected",
                        ExpressionAttributeValues: {
                          ":expected": input.expectConversation.taskId,
                        },
                      }
                    : { ConditionExpression: "attribute_not_exists(pk)" }
                  : {}),
              },
            })),
          ],
        }),
      );
    } catch (error) {
      // Another delivery started this conversation first: its task stands.
      if (input.expectConversation && !cancelledIndexes(error).includes(0)) {
        const lost = cancelledIndexes(error).some((i) => i >= 4);
        const first = lost
          ? await this.taskForConversation(input.expectConversation.name)
          : undefined;
        if (first) {
          return {
            taskId: first.taskId,
            assignmentId: first.assignmentIds[0] ?? "",
            duplicate: true,
          };
        }
      }
      if (cancelledIndexes(error).includes(0)) {
        const { Item } = await this.client.send(
          new GetCommand({
            TableName: this.tableName,
            Key: key.delivery(input.source.kind, input.source.deliveryId),
          }),
        );
        return {
          taskId: Item!.taskId as string,
          assignmentId: Item!.assignmentId as string,
          duplicate: true,
        };
      }
      throw error;
    }

    return { taskId, assignmentId, duplicate: false };
  }

  /** Where new queued work sits: its pool's queue, or held for the cap. */
  private queuePlace(
    poolId: string | undefined,
    assignmentId: string,
    now: string,
    held: OrgSpend | undefined,
  ) {
    return held
      ? {
          gsi1pk: INDEX.held,
          gsi1sk: `${held.org}#${now}#${assignmentId}`,
          heldAt: now,
        }
      : { gsi1pk: queueFor(poolId), gsi1sk: `${now}#${assignmentId}` };
  }

  /** The hold line for new work held for the cap, on a GitHub issue. */
  private holdNotice(
    source: SourceRef,
    kind: AssignmentKind | undefined,
    held: OrgSpend | undefined,
  ) {
    return held && this.holdsIssue(source, kind, held.org)
      ? { reason: BUDGET_HOLD, detail: { hold: holdLine(held) } }
      : {};
  }

  /** A repository's related repositories, as a run's workspace. */
  private async relatedOf(
    repository: string,
  ): Promise<Array<WorkspaceRepository>> {
    const related = (await this.getRepository(repository))?.settings.related;
    const out: Array<WorkspaceRepository> = [];
    for (const r of related ?? []) {
      if (r.repository.toLowerCase() === repository.toLowerCase()) continue;
      const base = (await this.getRepository(r.repository))?.settings.base;
      out.push({
        repository: r.repository,
        baseRef: base ?? "HEAD",
        note: r.note,
      });
    }
    return out;
  }

  /**
   * Every run branches from, and opens its PR against, the base the
   * repository's settings name when the run is queued, like its related
   * repositories. A run that starts from a commit (saved work, a PR head)
   * keeps that commit.
   */
  private async currentBase(
    repository: string,
    input: AddAssignmentInput,
  ): Promise<{ baseRef: string; source: SourceRef }> {
    const saved = input.source.context?.defaultBranch;
    const base = (await this.getRepository(repository))?.settings.base;
    if (
      !base ||
      typeof saved !== "string" ||
      saved === base ||
      input.baseRef !== saved ||
      input.source.context?.ontoRef
    ) {
      return { baseRef: input.baseRef, source: input.source };
    }
    return {
      baseRef: base,
      source: {
        ...input.source,
        context: { ...input.source.context, defaultBranch: base },
      },
    };
  }

  /**
   * Queue another assignment on an existing task, such as a run to fix its
   * PR's failed checks. Keyed by the source delivery like `createTask`, so
   * the same request twice queues one.
   */
  public async addAssignment(
    taskId: string,
    input: AddAssignmentInput,
  ): Promise<{ assignmentId: string; duplicate: boolean }> {
    const task = await this.getTask(taskId);
    if (!task) throw new CoordinatorError("not_found", "no such task");
    const first = await this.getAssignment(task.assignmentIds[0]);
    if (!first) {
      throw new CoordinatorError("not_found", "task has no assignment");
    }
    const now = this.now().toISOString();
    const assignmentId = newId("asg");
    const repository = input.repository ?? first.repository;
    const { baseRef, source } = await this.currentBase(repository, input);
    // Plus the repository's related repositories as its settings say now,
    // so fix runs and tasks that started before one was added get them too.
    const named =
      input.workspace ??
      (repository === first.repository ? first.workspace : undefined) ??
      [];
    const workspace = [
      ...named,
      ...(await this.relatedOf(repository)).filter(
        (r) =>
          !named.some(
            (n) => n.repository.toLowerCase() === r.repository.toLowerCase(),
          ),
      ),
    ];
    // Runs on a task's work (fixes, follow-ups, answers) are its size.
    const { poolId, size } = await this.poolForRepository(
      repository,
      first.size ?? taskSize(first.kind, first.tier),
    );
    const held = await this.budgetReached(orgOf(repository));
    // Its role: the one given; a Sr Engineer's when one takes over; the
    // task's own for more code; else its default.
    const role = input.seniorOnly
      ? await this.roleFor(orgOf(repository), SR_ENGINEER)
      : input.role?.machine
        ? input.role
        : (first.kind ?? "code") === "code" && first.role?.machine
          ? first.role
          : await this.roleOfNew(repository, { size });
    const config = role
      ? await this.configFor(orgOf(repository), role, first.tier, first.taskId)
      : undefined;
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.delivery(input.source.kind, input.source.deliveryId),
                  type: "delivery",
                  taskId,
                  assignmentId,
                  receivedAt: now,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: key.task(taskId),
                UpdateExpression:
                  "SET assignmentIds = list_append(assignmentIds, :a)",
                ExpressionAttributeValues: { ":a": [assignmentId] },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...key.assignment(assignmentId),
                  type: "assignment",
                  assignmentId,
                  taskId,
                  title: input.title,
                  instructions: input.instructions,
                  repository,
                  baseRef,
                  ...(workspace?.length ? { workspace } : {}),
                  requiredCapabilities: [...first.requiredCapabilities],
                  agentProfile: input.agentProfile ?? first.agentProfile,
                  ...(input.resume ? { resume: input.resume } : {}),
                  ...(input.attachments?.length
                    ? { attachments: input.attachments }
                    : {}),
                  ...(input.seniorOnly ? { seniorOnly: true } : {}),
                  ...(input.takeover ? { takeover: input.takeover } : {}),
                  ...(role ? { role } : {}),
                  ...config,
                  poolId,
                  size,
                  state: "queued",
                  generation: 0,
                  source,
                  createdAt: now,
                  updatedAt: now,
                  ...this.queuePlace(poolId, assignmentId, now, held),
                },
              },
            },
            this.outboxPut({
              taskId,
              assignmentId,
              state: "queued",
              source: input.source,
              now,
              ...this.holdNotice(input.source, first.kind, held),
            }),
          ],
        }),
      );
    } catch (error) {
      if (cancelledIndexes(error).includes(0)) {
        const { Item } = await this.client.send(
          new GetCommand({
            TableName: this.tableName,
            Key: key.delivery(input.source.kind, input.source.deliveryId),
          }),
        );
        return { assignmentId: Item!.assignmentId as string, duplicate: true };
      }
      throw error;
    }
    return { assignmentId, duplicate: false };
  }

  public async getAssignment(
    assignmentId: string,
  ): Promise<AssignmentRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.assignment(assignmentId),
        ConsistentRead: true,
      }),
    );
    return Item ? (strip(Item) as unknown as AssignmentRecord) : undefined;
  }

  public async getAttempt(
    assignmentId: string,
    attemptId: string,
  ): Promise<AttemptRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.attempt(assignmentId, attemptId),
        ConsistentRead: true,
      }),
    );
    return Item ? (strip(Item) as unknown as AttemptRecord) : undefined;
  }

  public async getTask(taskId: string): Promise<TaskRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        ConsistentRead: true,
      }),
    );
    return Item ? (strip(Item) as unknown as TaskRecord) : undefined;
  }

  /**
   * Remember where Kado replied for a task. Set once: returns false when
   * another delivery already recorded a value, so the caller can use that.
   */
  public async setTaskReply(
    taskId: string,
    field: "statusCommentId" | "pullRequestUrl" | "checkinTs",
    value: string,
    extra: Record<string, string | number> = {},
  ): Promise<boolean> {
    const names: Record<string, string> = { "#f": field };
    const values: Record<string, unknown> = { ":v": value };
    let set = "#f = :v";
    Object.entries(extra).forEach(([k, v], i) => {
      names[`#e${i}`] = k;
      values[`:e${i}`] = v;
      set += `, #e${i} = :e${i}`;
    });
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.task(taskId),
          UpdateExpression: `SET ${set}`,
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(#f)",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /**
   * Remember the PRs a task opened in the workspace's other repositories,
   * so people and the assistant can find them from the task.
   */
  public async addWorkspacePullRequests(
    taskId: string,
    urls: ReadonlyArray<string>,
  ): Promise<void> {
    if (!urls.length) return;
    const task = await this.getTask(taskId);
    if (!task) return;
    const all = [...new Set([...(task.workspacePullRequests ?? []), ...urls])];
    if (all.length === (task.workspacePullRequests ?? []).length) return;
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        UpdateExpression: "SET workspacePullRequests = :v",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":v": all },
      }),
    );
  }

  public async describeAssignment(assignmentId: string) {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND sk > :sk",
        ExpressionAttributeValues: {
          ":pk": key.assignment(assignmentId).pk,
          ":sk": "ATT#",
        },
        ConsistentRead: true,
      }),
    );
    return {
      assignment,
      attempts: Items.filter((i) => i.type === "attempt").map(strip),
      events: Items.filter((i) => i.type === "event").map(strip),
    };
  }

  public async listAssignments(
    state?: AssignmentState,
  ): Promise<Array<AssignmentRecord>> {
    const items = (await this.scanType("assignment")).map(
      (item) => item as unknown as AssignmentRecord,
    );
    return items
      .filter((item) => !state || item.state === state)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /* ---------------------------------------------------------------------- */
  /* Claims and leases                                                      */
  /* ---------------------------------------------------------------------- */

  public async claim(
    worker: WorkerRecord,
    request: ClaimRequest,
  ): Promise<ClaimResponse> {
    await this.notePoll(worker, request);
    // A pool member takes its pool's work for any of its owners'
    // repositories, cloning from checkouts like a container. Never a
    // container's pool id, so QA logins stay with Kado's own machines.
    const member = worker.poolId ? undefined : worker.memberOf;
    const poolId = worker.poolId ?? member;
    const membership = member
      ? {
          member: {
            pool: member,
            levels: [
              ...(worker.levels?.length ? worker.levels : ["small" as const]),
            ],
            local: worker.local !== false,
          },
        }
      : {};
    // Paused for other work: nothing is handed out.
    if (request.paused) {
      return {
        assignment: null,
        lease: null,
        retryAfterMs: this.idlePollMs,
        ...membership,
      };
    }
    const pool = poolId ? await this.getPool(poolId) : undefined;
    // What this worker can run now: its levels, agents (with its local
    // model as it just said), tooling and image.
    const able = capabilitiesOf(worker, request, pool);
    const asked: ClaimRequest = member
      ? { ...request, anyRepository: true }
      : request;
    const stopped = new Map<string, Promise<boolean>>();
    const localStopped = (repository: string) => {
      const name = repository.toLowerCase();
      if (!stopped.has(name)) {
        stopped.set(
          name,
          this.getLocalRuns(repository).then((r) => Boolean(r?.stoppedAt)),
        );
      }
      return stopped.get(name)!;
    };
    const waiting = new Map<ModelSize, Promise<boolean>>();
    const localWaiting = (needed: ModelSize) => {
      if (!waiting.has(needed)) {
        waiting.set(
          needed,
          poolId
            ? this.localAvailableIn(poolId, needed)
            : Promise.resolve(false),
        );
      }
      return waiting.get(needed)!;
    };
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :q",
        ExpressionAttributeValues: { ":q": queueFor(poolId) },
        Limit: CLAIM_SCAN_LIMIT,
      }),
    );

    const budgets = new Map<string, OrgSpend>();
    // A pool keeps slots for conversations: other work holds the rest at
    // most. Looked up once a claim needs it.
    let room: Promise<boolean> | undefined;
    const roomForOther = () => (room ??= this.roomForOther(worker.poolId));
    // A full page of other work the pool has no room for may hide a
    // conversation behind it: look for conversations past it, once.
    const scan = [...Items];
    let lookedPast = false;
    const conversationsPast = async () => {
      if (lookedPast || !room || Items.length < CLAIM_SCAN_LIMIT) return false;
      lookedPast = true;
      if (await room) return false;
      const seen = new Set(scan.map((i) => String(i.assignmentId)));
      const more = (
        await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :q",
            ...kindFilter("conversations", { ":q": queueFor(poolId) }),
          }),
        )
      ).Items?.filter((i) => !seen.has(String(i.assignmentId)));
      scan.push(...(more ?? []));
      return Boolean(more?.length);
    };
    for (let i = 0; i < scan.length || (await conversationsPast()); i++) {
      const candidate = strip(scan[i]) as unknown as AssignmentRecord;
      // An organization at its monthly cap: conversations still go, on the
      // smallest tier; anything else is held off the queue until the cap
      // is raised or the month turns.
      const reached = await this.budgetReached(
        orgOf(candidate.repository),
        budgets,
      );
      if (reached && candidate.kind !== "converse") {
        await this.holdForBudget(candidate, reached);
        continue;
      }
      const tier: ModelTier | undefined = reached ? "small" : candidate.tier;
      const model = reached ? undefined : candidate.model;
      if (!this.matches(candidate, asked, Boolean(member))) continue;
      // Its role, and how this worker would run it (agent and model), if
      // it can.
      const role = roleOfWork(candidate);
      const models = modelsOfWork(candidate);
      const free = prefersFree(role, models);
      const localAllowed = !(await localStopped(candidate.repository));
      const picked = pickRun(role, candidate, models, able, {
        localAllowed,
        image: imageForRole(pool, role, candidate.roleImage),
      });
      if (!picked) continue;
      const agent = picked.agent;
      // Work that prefers free models waits a little for a free member of
      // the pool that has one before a container runs it on a paid one.
      if (
        free &&
        localAllowed &&
        picked.model?.cost !== "free" &&
        worker.poolId &&
        pool &&
        this.now().getTime() - queuedAt(scan[i]) <
          headStartOf(pool, candidate) &&
        (await localWaiting(sizeNeeded(role, candidate.tier)))
      ) {
        continue;
      }
      const localModel =
        agent === LOCAL_AGENT ? request.localModel?.model : undefined;
      // The model id it runs: a local server's, else the organization's.
      const runModel = localModel ?? picked.model?.model;
      // Members aren't the pool's slots: what they take never crowds them.
      if (!member && candidate.kind !== "converse" && !(await roomForOther())) {
        continue;
      }

      const attemptId = newId("att");
      const notesSecret = newSecret();
      const now = this.now();
      const expiresAt = new Date(now.getTime() + this.leaseMs).toISOString();
      const generation = candidate.generation + 1;

      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: key.assignment(candidate.assignmentId),
                  UpdateExpression:
                    "SET #state = :claimed, generation = :next, leaseOwner = :w, leaseExpiresAt = :exp, currentAttemptId = :att, updatedAt = :now, gsi1pk = :leased, gsi1sk = :lsk, leaseRole = :role, leaseAgent = :agent, leaseModel = :model, byMember = :member",
                  ConditionExpression: "#state = :queued AND generation = :gen",
                  ExpressionAttributeNames: { "#state": "state" },
                  ExpressionAttributeValues: {
                    ":claimed": "claimed",
                    ":queued": "queued",
                    ":gen": candidate.generation,
                    ":next": generation,
                    ":w": worker.workerId,
                    ":exp": expiresAt,
                    ":att": attemptId,
                    ":now": now.toISOString(),
                    ":leased": INDEX.leased,
                    ":lsk": `${expiresAt}#${candidate.assignmentId}`,
                    ":role": role.name,
                    ":agent": agent,
                    ":model": runModel ?? null,
                    ":member": Boolean(member),
                  },
                },
              },
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    ...key.attempt(candidate.assignmentId, attemptId),
                    type: "attempt",
                    assignmentId: candidate.assignmentId,
                    attemptId,
                    workerId: worker.workerId,
                    generation,
                    claimedAt: now.toISOString(),
                    notesTokenHash: sha256(notesSecret),
                    role: role.name,
                    roleName: role.displayName,
                    agent,
                    ...(picked.model ? { modelName: picked.model.name } : {}),
                    ...(runModel ? { model: runModel } : {}),
                  },
                },
              },
            ],
          }),
        );
      } catch (error) {
        // Another worker won this one; try the next candidate.
        if (isConditionalFailure(error)) continue;
        throw error;
      }

      // What the worker's guard checks the run against, besides its own
      // repositories. Without it the guard keeps to its base list.
      const guard = await this.runGuardInfo(candidate).catch(() => undefined);
      const browser = await this.buildGetsBrowser(candidate).catch(() => false);
      const approach =
        (candidate.kind ?? "code") === "code"
          ? await this.approachFor(
              orgOf(candidate.repository),
              candidate.instructions,
            ).catch(() => undefined)
          : undefined;
      const assignment: AssignmentSpec = {
        assignmentId: candidate.assignmentId,
        taskId: candidate.taskId,
        title: candidate.title,
        instructions: candidate.instructions,
        repository: candidate.repository,
        baseRef: candidate.baseRef,
        requiredCapabilities: candidate.requiredCapabilities,
        agentProfile: candidate.agentProfile,
        kind: candidate.kind ?? "code",
        ...(candidate.workspace?.length
          ? { workspace: [...candidate.workspace] }
          : {}),
        ...(candidate.continueFrom?.length
          ? {
              continueFrom: candidate.continueFrom.map((c) => ({
                repository: c.repository,
                headSha: c.headSha,
                baseSha: c.baseSha,
              })),
            }
          : {}),
        ...(tier ? { tier } : {}),
        // A model asked for by name, else the organization's for this run.
        ...(model
          ? { model }
          : runModel && agent !== LOCAL_AGENT && !reached
            ? { model: runModel }
            : {}),
        // The role, the agent picked for it here, and what it says.
        role: {
          name: role.name,
          displayName: role.displayName,
          agent,
          ...(picked.model ? { modelName: picked.model.name } : {}),
          ...(runModel && agent !== LOCAL_AGENT ? { model: runModel } : {}),
          // A member runs the task in the role's image, or its default.
          ...(member && localImageForRole(pool, role, candidate.roleImage)
            ? { image: localImageForRole(pool, role, candidate.roleImage) }
            : {}),
          ...(role.instructions ? { instructions: role.instructions } : {}),
        },
        ...(candidate.attachments?.length
          ? {
              attachments: candidate.attachments.map(
                ({ name, mimeType, size, from }) => ({
                  name,
                  mimeType,
                  size,
                  from,
                }),
              ),
            }
          : {}),
        ...(candidate.qaPlan
          ? {
              qaPlan: {
                steps: [...candidate.qaPlan.steps],
                ...(candidate.qaPlan.notes
                  ? { notes: candidate.qaPlan.notes }
                  : {}),
              },
            }
          : {}),
        ...(guard ? { guard } : {}),
        ...(browser ? { browser } : {}),
        ...(approach ? { approach } : {}),
        ...(candidate.source.context?.mergeBase
          ? { mergeBase: String(candidate.source.context.mergeBase) }
          : {}),
        ...(candidate.resume
          ? {
              resume: {
                question: candidate.resume.question,
                answer: candidate.resume.answer,
                diffBase: candidate.resume.diffBase,
                agent: candidate.resume.agent,
                sessionId: candidate.resume.sessionId,
                hasSession: candidate.resume.hasSession,
              },
            }
          : {}),
      };
      return {
        assignment,
        lease: { attemptId, generation, expiresAt },
        notesToken: formatNotesToken(
          candidate.assignmentId,
          attemptId,
          notesSecret,
        ),
        retryAfterMs: 0,
        ...membership,
      };
    }

    // Pool workers answer conversations, so they look again sooner.
    return {
      assignment: null,
      lease: null,
      retryAfterMs: worker.poolId
        ? Math.min(this.idlePollMs, 3_000)
        : this.idlePollMs,
      ...membership,
    };
  }

  /**
   * Whether a pool's machine may take work other than a conversation: not
   * while that work already holds every slot the pool doesn't keep for
   * conversations. Laptops, outside any pool, always may.
   */
  private async roomForOther(poolId: string | undefined): Promise<boolean> {
    if (!poolId) return true;
    const pool = await this.getPool(poolId);
    if (!pool) return true;
    const kept = conversationSlotsOf(pool);
    if (kept === 0) return true;
    return (await this.leasedCount(poolId, "other")) < pool.slots - kept;
  }

  private matches(
    candidate: AssignmentRecord,
    request: ClaimRequest,
    member = false,
  ): boolean {
    // Compaction has no checkout and runs on Kado's own machines; laptops
    // only run work in their own clones.
    if (candidate.kind === "compact" && (!request.anyRepository || member)) {
      return false;
    }
    // A conversation turn: any worker of the pool it was routed to, or a
    // laptop that answers that organization's conversations.
    if (candidate.kind === "converse") {
      const owner = candidate.repository.split("/")[0].toLowerCase();
      if (
        !request.anyRepository &&
        !(request.conversationsFor ?? []).some((o) => o.toLowerCase() === owner)
      ) {
        return false;
      }
      return this.profileMatches(candidate, request);
    }
    if (
      !request.anyRepository &&
      !request.repositories.includes(candidate.repository)
    ) {
      return false;
    }
    return this.profileMatches(candidate, request);
  }

  /** Whether the worker has the agent and capabilities the work asks for. */
  private profileMatches(
    candidate: AssignmentRecord,
    request: ClaimRequest,
  ): boolean {
    const profiles = candidate.agentProfile
      ? request.profiles.filter(
          (p) =>
            p.id === candidate.agentProfile ||
            p.agent === candidate.agentProfile,
        )
      : request.profiles;
    if (candidate.agentProfile && profiles.length === 0) return false;

    const available = new Set([
      ...request.capabilities,
      ...profiles.flatMap((p) => p.capabilities),
    ]);
    return candidate.requiredCapabilities.every((c) => available.has(c));
  }

  /**
   * Remember which organizations a laptop answers conversations for, and
   * that it's around, at most once a minute.
   */
  private async notePoll(worker: WorkerRecord, request: ClaimRequest) {
    // Older workers don't send it.
    const wanted = (request.conversationsFor ?? [])
      .map((o) => o.toLowerCase())
      .sort();
    const had = [...(worker.conversationsFor ?? [])].sort();
    const fresh =
      worker.polledAt &&
      this.now().getTime() - Date.parse(worker.polledAt) < 60_000;
    // Pause and local model: a member's always, anyone else's once it
    // says something. A change is written at once, so a paused member
    // stops counting for the head start straight away.
    const paused = Boolean(request.paused);
    const pausedReason = paused ? (request.pausedReason ?? "") : "";
    const local = request.localModel;
    const container = request.container;
    const reports =
      Boolean(worker.memberOf) ||
      paused ||
      Boolean(local) ||
      Boolean(container);
    const same =
      wanted.join() === had.join() &&
      Boolean(worker.paused) === paused &&
      (worker.pausedReason ?? "") === pausedReason &&
      JSON.stringify(worker.localModel ?? null) ===
        JSON.stringify(local ?? null) &&
      JSON.stringify(worker.container ?? null) ===
        JSON.stringify(container ?? null);
    if (wanted.length === 0 && had.length === 0 && !reports && !worker.paused) {
      return;
    }
    if (fresh && same) return;
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.worker(worker.workerId),
        UpdateExpression:
          "SET conversationsFor = :c, polledAt = :now, paused = :p, pausedReason = :pr, localModel = :l, container = :ct",
        ExpressionAttributeValues: {
          ":c": wanted,
          ":now": this.now().toISOString(),
          ":p": paused,
          ":pr": pausedReason,
          ":l": local ?? null,
          ":ct": container ?? null,
        },
      }),
    );
  }

  /**
   * What would answer a workspace's conversations: a pool for one of its
   * organizations, a laptop that answers for one of them and asked for work
   * in the last few minutes, or nothing yet.
   */
  public async runtimeFor(
    owners: ReadonlyArray<string>,
  ): Promise<{ kind: "pool" | "laptop"; owner: string } | undefined> {
    for (const owner of owners) {
      if (await this.poolForOwner(owner)) return { kind: "pool", owner };
    }
    const since = this.now().getTime() - 5 * 60_000;
    const laptops = (await this.scanType(
      "worker",
    )) as unknown as Array<WorkerRecord>;
    for (const laptop of laptops) {
      if (laptop.revokedAt || !laptop.polledAt) continue;
      if (Date.parse(laptop.polledAt) < since) continue;
      const owner = owners.find((o) =>
        (laptop.conversationsFor ?? []).includes(o.toLowerCase()),
      );
      if (owner) return { kind: "laptop", owner };
    }
    return undefined;
  }

  /**
   * Conditions that prove the caller still owns the assignment.
   */
  private fence(worker: WorkerRecord, lease: LeaseRef) {
    return {
      condition:
        "generation = :gen AND leaseOwner = :w AND currentAttemptId = :att AND #state IN (:s0, :s1, :s2)",
      names: { "#state": "state" },
      values: {
        ":gen": lease.generation,
        ":w": worker.workerId,
        ":att": lease.attemptId,
        ":s0": ACTIVE_STATES[0],
        ":s1": ACTIVE_STATES[1],
        ":s2": ACTIVE_STATES[2],
      },
    };
  }

  private async staleOwner(assignmentId: string): Promise<CoordinatorError> {
    const current = await this.getAssignment(assignmentId);
    if (!current) {
      return new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    return new CoordinatorError(
      "stale_owner",
      "this worker no longer owns the assignment; reconcile before continuing",
      current.state,
    );
  }

  private leaseValues() {
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.leaseMs).toISOString();
    return { now: now.toISOString(), expiresAt };
  }

  public async start(
    worker: WorkerRecord,
    assignmentId: string,
    lease: StartRequest,
  ): Promise<HeartbeatResponse> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    const fence = this.fence(worker, lease);
    const { now, expiresAt } = this.leaseValues();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignmentId),
                UpdateExpression:
                  "SET #state = :running, leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk, steerable = :steer",
                ConditionExpression: `${fence.condition} AND #state = :claimed`,
                ExpressionAttributeNames: fence.names,
                ExpressionAttributeValues: {
                  ...fence.values,
                  ":steer": lease.steering === true,
                  ":running": "running",
                  ":claimed": "claimed",
                  ":exp": expiresAt,
                  ":now": now,
                  ":lsk": `${expiresAt}#${assignmentId}`,
                },
              },
            },
            this.outboxPut({
              taskId: assignment.taskId,
              assignmentId,
              state: "running",
              detail: { machineName: worker.machineName },
              source: assignment.source,
              now,
            }),
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw await this.staleOwner(assignmentId);
      }
      throw error;
    }
    const current = await this.getAssignment(assignmentId);
    return { expiresAt, cancelRequested: Boolean(current?.cancelRequested) };
  }

  public async heartbeat(
    worker: WorkerRecord,
    assignmentId: string,
    lease: LeaseRef,
  ): Promise<HeartbeatResponse> {
    const fence = this.fence(worker, lease);
    const { now, expiresAt } = this.leaseValues();
    try {
      const { Attributes } = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression:
            "SET leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk",
          ConditionExpression: fence.condition,
          ExpressionAttributeNames: fence.names,
          ExpressionAttributeValues: {
            ...fence.values,
            ":exp": expiresAt,
            ":now": now,
            ":lsk": `${expiresAt}#${assignmentId}`,
          },
          ReturnValues: "ALL_NEW",
        }),
      );
      return {
        expiresAt,
        cancelRequested: Boolean(Attributes?.cancelRequested),
        ...(Attributes?.state === "waiting_for_input" && Attributes.answer
          ? { answer: String(Attributes.answer) }
          : {}),
        ...(Attributes?.guardDenied
          ? { denied: Attributes.guardDenied as GuardDenial }
          : {}),
        ...(Attributes?.steering
          ? {
              steering: (Attributes.steering as Array<SteeringRecord>)
                .filter((m) => !m.queued)
                .map(({ id, author, body, at }) => ({ id, author, body, at })),
            }
          : {}),
      };
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw await this.staleOwner(assignmentId);
      }
      throw error;
    }
  }

  /**
   * The agent asked a question: the worker keeps the lease and waits, and
   * the surface asks the person who started the work.
   */
  public async wait(
    worker: WorkerRecord,
    assignmentId: string,
    request: WaitRequest,
  ): Promise<void> {
    await this.moveWaiting(worker, assignmentId, request, {
      from: "running",
      to: "waiting_for_input",
      set: "question = :q",
      remove: "answer",
      values: { ":q": request.question },
      detail: { question: request.question },
    });
  }

  /** The worker has the answer and the agent is working again. */
  public async answered(
    worker: WorkerRecord,
    assignmentId: string,
    lease: LeaseRef,
  ): Promise<void> {
    await this.moveWaiting(worker, assignmentId, lease, {
      from: "waiting_for_input",
      to: "running",
      remove: "answer, question",
      detail: { machineName: worker.machineName },
    });
  }

  private async moveWaiting(
    worker: WorkerRecord,
    assignmentId: string,
    lease: LeaseRef,
    move: {
      from: AssignmentState;
      to: AssignmentState;
      set?: string;
      remove: string;
      values?: Record<string, unknown>;
      detail: Record<string, string>;
    },
  ) {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    const fence = this.fence(worker, lease);
    const { now, expiresAt } = this.leaseValues();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignmentId),
                UpdateExpression: `SET #state = :to, leaseExpiresAt = :exp, updatedAt = :now, gsi1sk = :lsk${move.set ? `, ${move.set}` : ""} REMOVE ${move.remove}`,
                ConditionExpression: `${fence.condition} AND #state = :from`,
                ExpressionAttributeNames: fence.names,
                ExpressionAttributeValues: {
                  ...fence.values,
                  ...move.values,
                  ":to": move.to,
                  ":from": move.from,
                  ":exp": expiresAt,
                  ":now": now,
                  ":lsk": `${expiresAt}#${assignmentId}`,
                },
              },
            },
            this.outboxPut({
              taskId: assignment.taskId,
              assignmentId,
              state: move.to,
              detail: move.detail,
              source: assignment.source,
              now,
            }),
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
        throw await this.staleOwner(assignmentId);
      }
      throw error;
    }
  }

  /** Keep the agent's session from a run that stopped to ask a question. */
  public async putSession(
    worker: WorkerRecord,
    assignmentId: string,
    upload: SessionUpload,
  ): Promise<void> {
    const fence = this.fence(worker, upload);
    const ref = await this.artifacts.put(
      `sessions/${assignmentId}.json`,
      Buffer.from(
        JSON.stringify({
          agent: upload.agent,
          sessionId: upload.sessionId,
          files: upload.files,
        } satisfies SessionDownload),
      ),
    );
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression: "SET sessionRef = :ref",
          ConditionExpression: fence.condition,
          ExpressionAttributeNames: fence.names,
          ExpressionAttributeValues: { ...fence.values, ":ref": ref },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw await this.staleOwner(assignmentId);
      }
      throw error;
    }
  }

  /** The saved session a resumed assignment continues, for its worker. */
  public async getSession(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<SessionDownload> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment || assignment.leaseOwner !== worker.workerId) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
    const from = assignment.resume?.sessionFrom
      ? await this.getAssignment(assignment.resume.sessionFrom)
      : undefined;
    if (!from?.sessionRef) {
      throw new CoordinatorError("not_found", "no saved session");
    }
    return JSON.parse(
      (await this.artifacts.get(from.sessionRef)).toString("utf8"),
    ) as SessionDownload;
  }

  /**
   * An earlier attempt's work in progress in one repository, for the worker
   * now holding the assignment.
   */
  public async getPartial(
    worker: WorkerRecord,
    assignmentId: string,
    repository: string,
  ): Promise<PartialDownload> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment || assignment.leaseOwner !== worker.workerId) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
    const saved = assignment.continueFrom?.find(
      (c) => c.repository === repository,
    );
    if (!saved) throw new CoordinatorError("not_found", "no saved work");
    return {
      repository,
      headSha: saved.headSha,
      baseSha: saved.baseSha,
      bundleBase64: (await this.artifacts.get(saved.commitsRef)).toString(
        "base64",
      ),
    };
  }

  /**
   * Download images found where work was asked for and keep them for its
   * runs. Ones that fail are left out.
   */
  /** A saved image's bytes, to show a model. */
  public async attachmentBytes(attachment: StoredAttachment): Promise<Buffer> {
    return this.artifacts.get(attachment.ref);
  }

  public async keepImages(
    found: ReadonlyArray<FoundImage>,
    log?: (entry: Record<string, unknown>) => void,
    skipped?: Array<SkippedFile>,
  ): Promise<Array<StoredAttachment>> {
    if (!found.length) return [];
    return saveImages(this.artifacts, newId("img"), found, log, skipped);
  }

  /**
   * Somewhere for the worker running an assignment to put a request body
   * too big to send through the API, such as a large run's commits.
   */
  public async uploadSlot(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<UploadSlot> {
    await this.leasedTo(worker, assignmentId);
    if (!this.artifacts.presign) {
      throw new CoordinatorError("not_found", "send it inline here");
    }
    return this.artifacts.presign(
      `uploads/${assignmentId}/${newId("up")}.json`,
      "PUT",
      15 * 60,
    );
  }

  /** A request body the worker put in its upload slot. */
  public async readUpload(assignmentId: string, ref: string): Promise<string> {
    if (!ref.includes(`/uploads/${assignmentId}/`)) {
      throw new CoordinatorError(
        "bad_request",
        "that upload isn't this assignment's",
      );
    }
    return (await this.artifacts.get(ref)).toString("utf8");
  }

  /**
   * A response too big to send through the API, kept for a few minutes
   * where the worker can fetch it; smaller ones go as they are.
   */
  public async stageDownload(
    assignmentId: string,
    body: unknown,
  ): Promise<unknown> {
    const text = JSON.stringify(body ?? {});
    if (text.length <= MAX_DIRECT_BYTES || !this.artifacts.presign) {
      return body;
    }
    const staged = `downloads/${assignmentId}/${newId("dl")}.json`;
    await this.artifacts.put(staged, Buffer.from(text));
    const { url } = await this.artifacts.presign(staged, "GET", 15 * 60);
    return { $download: url };
  }

  /**
   * The worker holds the assignment, or ran an attempt of it: a worker that
   * restarted or lost its lease still reports what it did.
   */
  private async leasedTo(worker: WorkerRecord, assignmentId: string) {
    const assignment = await this.getAssignment(assignmentId);
    if (assignment?.leaseOwner === worker.workerId) return;
    const attempts = assignment
      ? (await this.describeAssignment(assignmentId)).attempts
      : [];
    if (!attempts.some((a) => a.workerId === worker.workerId)) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
  }

  /**
   * Where the next size up from this assignment's runs, when that isn't
   * where it runs now.
   */
  private async biggerPool(
    assignment: AssignmentRecord,
  ): Promise<{ poolId: string; size: TaskSize } | undefined> {
    const size = assignment.size ?? taskSize(assignment.kind, assignment.tier);
    const next = TASK_SIZES[TASK_SIZES.indexOf(size) + 1];
    if (!next) return undefined;
    const owner = await this.getOwner(assignment.repository.split("/")[0]);
    if (!owner) return undefined;
    // Wherever the next size runs, its own pool or the default one, as long
    // as that isn't where it ran.
    const target = poolForSize(owner, next);
    return target.poolId !== assignment.poolId ? target : undefined;
  }

  /**
   * The QA assignment a worker holds the lease on, for handing it the
   * organization's logins. Nothing else gets them: not another kind of
   * work, and not a worker that ran an earlier attempt.
   */
  /** An assignment this worker holds the lease on, still running. */
  public async leased(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<AssignmentRecord> {
    const assignment = await this.getAssignment(assignmentId);
    if (
      !assignment ||
      assignment.leaseOwner !== worker.workerId ||
      isTerminal(assignment.state)
    ) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
    return assignment;
  }

  /**
   * Whether a build run gets the browser and the QA login: its card carries
   * the `browser` label, or the repository's QA settings say every build
   * does, and the repository has `qa.origins`. Never read from the card's text, which others can write.
   */
  /**
   * The card's labels as they are now, read from where the card lives, or
   * the ones captured when the task began if that can't be reached.
   */
  public async currentLabels(source: {
    readonly context?: Record<string, unknown>;
  }): Promise<string> {
    const captured = String(source.context?.issueLabels ?? "");
    if (!this.labelReader || !source.context) return captured;
    try {
      const labels = await this.labelReader(source.context);
      return labels ? labels.join(", ") : captured;
    } catch {
      return captured;
    }
  }

  /** How to read a card's current labels; set where GitHub is reachable. */
  public withLabelReader(
    reader:
      | ((
          context: Record<string, unknown>,
        ) => Promise<ReadonlyArray<string> | undefined>)
      | undefined,
  ): this {
    this.labelReader = reader;
    return this;
  }

  public async buildGetsBrowser(assignment: {
    readonly kind?: string;
    readonly repository: string;
    readonly source: { readonly context?: Record<string, unknown> };
  }): Promise<boolean> {
    if ((assignment.kind ?? "code") !== "code") return false;
    const settings = (await this.getRepository(assignment.repository))
      ?.settings;
    // Without origins there's no app for the browser to be let into.
    if (!settings?.qa?.origins?.length) return false;
    return (
      labelsAskForBrowser(await this.currentLabels(assignment.source)) ||
      Boolean(settings.qa.browserForBuilds)
    );
  }

  public async leasedQa(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<AssignmentRecord> {
    const assignment = await this.getAssignment(assignmentId);
    if (
      !assignment ||
      assignment.leaseOwner !== worker.workerId ||
      isTerminal(assignment.state)
    ) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
    if (
      assignment.kind !== "qa" &&
      !(await this.buildGetsBrowser(assignment))
    ) {
      throw new CoordinatorError(
        "forbidden",
        "only QA runs and builds that ask for the browser get logins",
      );
    }
    // Logins go only to Kado's own pool machines, never to someone's
    // laptop. A worker's kind is what it said when it enrolled; a pool is
    // set by the provisioner alone.
    if (!worker.poolId) {
      throw new CoordinatorError(
        "forbidden",
        "only Kado's cloud workers get logins",
      );
    }
    return assignment;
  }

  /** One of an assignment's images, for the worker running it. */
  public async getAttachment(
    worker: WorkerRecord,
    assignmentId: string,
    index: number,
  ): Promise<AttachmentDownload> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment || assignment.leaseOwner !== worker.workerId) {
      throw new CoordinatorError(
        "not_found",
        "no such assignment for this worker",
      );
    }
    const found = assignment.attachments?.[index];
    if (!found) throw new CoordinatorError("not_found", "no such attachment");
    return {
      name: found.name,
      mimeType: found.mimeType,
      dataBase64: (await this.artifacts.get(found.ref)).toString("base64"),
    };
  }

  /** Which saved session an assignment kept, if any. */
  public async sessionOf(
    assignment: AssignmentRecord,
  ): Promise<SessionDownload | undefined> {
    if (!assignment.sessionRef) return undefined;
    return JSON.parse(
      (await this.artifacts.get(assignment.sessionRef)).toString("utf8"),
    ) as SessionDownload;
  }

  /**
   * Note the rule (and assignment) the guard stopped a task's run under, or
   * clear it with undefined. Returns what it stopped under before this.
   */
  public async noteGuardStop(
    taskId: string,
    stop: { rule: string; assignmentId: string } | undefined,
  ): Promise<{ rule: string; assignmentId?: string } | undefined> {
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        UpdateExpression: stop
          ? "SET guardStopRule = :r, guardStopAssignmentId = :a"
          : "REMOVE guardStopRule, guardStopAssignmentId",
        ConditionExpression: "attribute_exists(pk)",
        ReturnValues: "UPDATED_OLD",
        ...(stop
          ? {
              ExpressionAttributeValues: {
                ":r": stop.rule,
                ":a": stop.assignmentId,
              },
            }
          : {}),
      }),
    );
    return Attributes?.guardStopRule
      ? {
          rule: Attributes.guardStopRule as string,
          assignmentId: Attributes.guardStopAssignmentId as string | undefined,
        }
      : undefined;
  }

  /** Note that a task is waiting on an answer, or that it no longer is. */
  public async setTaskWaiting(taskId: string, waiting: WaitingRecord | null) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        UpdateExpression: waiting ? "SET waiting = :w" : "REMOVE waiting",
        ConditionExpression: "attribute_exists(pk)",
        ...(waiting ? { ExpressionAttributeValues: { ":w": waiting } } : {}),
      }),
    );
  }

  /** Note that a task is an urgent check-in item, or that it no longer is. */
  public async noteUrgent(taskId: string, urgent: UrgentRecord | undefined) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.task(taskId),
        UpdateExpression: urgent ? "SET urgent = :u" : "REMOVE urgent",
        ConditionExpression: "attribute_exists(pk)",
        ...(urgent ? { ExpressionAttributeValues: { ":u": urgent } } : {}),
      }),
    );
  }

  /** Tasks that wait on an answer or are urgent: what a sweep looks at. */
  public async listStalledTasks(): Promise<Array<TaskRecord>> {
    return (
      (await this.scanType("task")) as unknown as Array<TaskRecord>
    ).filter((t) => t.waiting || t.urgent);
  }

  /** What a task waits on has all landed; it only needs room now. */
  public async markWaitLanded(taskId: string, assignmentId: string) {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.task(taskId),
          UpdateExpression: "SET waiting.landed = :t",
          ConditionExpression: "waiting.assignmentId = :a",
          ExpressionAttributeValues: { ":t": true, ":a": assignmentId },
        }),
      );
    } catch (error) {
      // Answered or resumed meanwhile: nothing left to mark.
      if (!isConditionalFailure(error)) throw error;
    }
  }

  /**
   * A person answered the question a task is waiting on. A worker still
   * holding the run gets it on its next heartbeat; otherwise the saved work
   * continues as a new assignment. Returns which, or undefined when the task
   * isn't waiting.
   */
  public async answer(
    taskId: string,
    text: string,
    /** Who answered, so the finished run can reply to them. */
    by?: string,
  ): Promise<"live" | "resumed" | undefined> {
    // A resume that stopped partway is finished first, so this answer is
    // handled against where things really are (it may be for the resumed
    // run's own question).
    await this.settlePartialResume(taskId);
    const task = await this.getTask(taskId);
    if (!task) return undefined;
    const active = await this.activeAssignment(task);
    if (active?.state === "waiting_for_input") {
      // Waiting for a plan's approval: "approved" builds it, anything else
      // is feedback to revise it.
      const decision = planPending(active)
        ? planDecision(active, text)
        : undefined;
      const approving = decision?.approved === true;
      const told = !decision
        ? text
        : decision.approved
          ? decision.told
          : planFeedbackPrompt(text);
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key.assignment(active.assignmentId),
            UpdateExpression: `SET answer = :a${by ? ", answeredBy = :by" : ""}${approving ? ", planApproved = :ok" : ""}`,
            ConditionExpression:
              "#state = :waiting AND attribute_not_exists(answer)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: {
              ":a": told,
              ":waiting": "waiting_for_input",
              ...(by ? { ":by": by } : {}),
              ...(approving ? { ":ok": true } : {}),
            },
          }),
        );
        return "live";
      } catch (error) {
        if (isConditionalFailure(error)) return undefined;
        throw error;
      }
    }
    const waiting = task.waiting;
    if (!waiting) return undefined;
    if (active) return undefined;
    const from = await this.getAssignment(waiting.assignmentId);
    if (!from) return undefined;
    const awaitingPlan = planPending(from);
    const decision = awaitingPlan ? planDecision(from, text) : undefined;
    const approving = decision?.approved === true;
    // The resumed run is keyed by the run it answers, so a second answer
    // queues nothing (it's taken as feedback instead). The wait itself is
    // cleared only once the PR points at the new run: until then it still
    // names the run that asked, which keeps the PR held for it.
    const resumed = await this.addAssignment(taskId, {
      source: {
        ...from.source,
        deliveryId: `answer:${waiting.assignmentId}`,
        ...(by ? { context: { ...from.source.context, answeredBy: by } } : {}),
      },
      title: from.title,
      instructions: approving
        ? from.instructions.replace(PLAN_MARKER, "## Plan approved")
        : from.instructions,
      baseRef: waiting.fromSha ?? from.baseRef,
      repository: from.repository,
      // Each other repository picks up its own saved work, too.
      ...(from.workspace
        ? {
            workspace: from.workspace.map((w) => {
              const kept = waiting.workspace?.find(
                (k) => k.repository === w.repository,
              );
              return kept
                ? { ...w, baseRef: kept.fromSha, diffBase: kept.diffBase }
                : w;
            }),
          }
        : {}),
      agentProfile: waiting.agent ?? from.agentProfile,
      ...(from.attachments?.length ? { attachments: from.attachments } : {}),
      resume: {
        question: waiting.question,
        answer: !awaitingPlan
          ? text
          : decision?.approved
            ? decision.told
            : planFeedbackPrompt(text),
        ...(waiting.fromSha ? { diffBase: waiting.diffBase } : {}),
        agent: waiting.agent,
        sessionId: waiting.sessionId,
        hasSession: waiting.hasSession,
        sessionFrom: waiting.hasSession ? waiting.assignmentId : undefined,
      },
    });
    await this.settleResume(taskId, waiting, from, resumed.assignmentId);
    // A second answer finished what the first started, if it stopped
    // partway, but queued no run of its own: its text is feedback instead.
    return resumed.duplicate ? undefined : "resumed";
  }

  /**
   * A resume that stopped partway (the resumed run is queued, but the PR
   * still points at the run that asked, or the wait is still set) is
   * finished here. Called before handling an answer and by the stale-run
   * backstop, so it heals with or without another reply. Returns whether
   * it found one to finish.
   */
  public async settlePartialResume(taskId: string): Promise<boolean> {
    const task = await this.getTask(taskId);
    const waiting = task?.waiting;
    if (!task || !waiting) return false;
    const delivery = `answer:${waiting.assignmentId}`;
    // The resume is added after the run that asked, so look newest first.
    for (const id of [...task.assignmentIds].reverse()) {
      if (id === waiting.assignmentId) break;
      const run = await this.getAssignment(id);
      if (run?.source.deliveryId !== delivery) continue;
      const asked = await this.getAssignment(waiting.assignmentId);
      if (!asked) return false;
      await this.settleResume(taskId, waiting, asked, id);
      return true;
    }
    return false;
  }

  /**
   * Finish resuming a wait: the PR that waited on the run which asked now
   * waits on the resumed run, and only then is the task's wait cleared, so
   * the stale-run backstop never sees neither. Safe to repeat.
   */
  private async settleResume(
    taskId: string,
    waiting: WaitingRecord,
    from: AssignmentRecord,
    resumedId: string,
  ) {
    // A follow-up or fix run on a PR that stopped to ask: the PR waits on
    // the continued run now, so its result lands.
    const c = from.source.context ?? {};
    if ((c.followUp || c.fixRun) && c.pullNumber) {
      const repository = `${String(c.owner)}/${String(c.repo)}`;
      const pr = await this.getPullRequest(repository, Number(c.pullNumber));
      await this.changeFollowUp(repository, Number(c.pullNumber), (f) =>
        f?.assignmentId === waiting.assignmentId
          ? { ...f, assignmentId: resumedId, waiting: false }
          : undefined,
      );
      if (pr?.fix?.assignmentId === waiting.assignmentId) {
        await this.updatePullRequest(repository, Number(c.pullNumber), {
          fix: { ...pr.fix, assignmentId: resumedId },
        });
      }
    }
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.task(taskId),
          UpdateExpression: "REMOVE waiting",
          ConditionExpression: "waiting.assignmentId = :a",
          ExpressionAttributeValues: { ":a": waiting.assignmentId },
        }),
      );
    } catch (error) {
      // Already cleared (another path resumed it): the run is queued either way.
      if (!isConditionalFailure(error)) throw error;
    }
  }

  public async appendEvents(
    worker: WorkerRecord,
    assignmentId: string,
    request: EventsRequest,
  ): Promise<EventsResponse> {
    const fence = this.fence(worker, request);
    let accepted = 0;
    let duplicates = 0;

    for (const event of request.events) {
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: this.tableName,
                  Key: key.assignment(assignmentId),
                  ConditionExpression: fence.condition,
                  ExpressionAttributeNames: fence.names,
                  ExpressionAttributeValues: fence.values,
                },
              },
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    ...key.event(assignmentId, event.eventId),
                    type: "event",
                    attemptId: request.attemptId,
                    generation: request.generation,
                    eventId: event.eventId,
                    eventType: event.type,
                    at: event.at,
                    data: event.data,
                    [TABLE_KEYS.ttl]:
                      Math.floor(this.now().getTime() / 1000) +
                      EVENT_RETENTION_DAYS * 86_400,
                  },
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
            ],
          }),
        );
        accepted++;
      } catch (error) {
        const failed = cancelledIndexes(error);
        if (failed.includes(0)) throw await this.staleOwner(assignmentId);
        if (failed.includes(1)) {
          duplicates++;
          continue;
        }
        throw error;
      }
    }

    return { accepted, duplicates };
  }

  /* ---------------------------------------------------------------------- */
  /* Results and reconciliation                                             */
  /* ---------------------------------------------------------------------- */

  public async reportResult(
    worker: WorkerRecord,
    assignmentId: string,
    request: ResultRequest,
  ): Promise<ResultResponse> {
    const prior = await this.getAttempt(assignmentId, request.attemptId);
    if (!prior || prior.workerId !== worker.workerId) {
      throw new CoordinatorError(
        "not_found",
        "no such attempt for this worker",
      );
    }
    if (prior.finishedAt) {
      const current = await this.getAssignment(assignmentId);
      return { state: current!.state, duplicate: true };
    }

    const fence = this.fence(worker, request);
    const usage = await this.priced(request.usage, prior.model);
    return this.finishAttempt({
      worker,
      assignmentId,
      result: usage ? { ...request, usage } : request,
      condition: fence.condition,
      names: fence.names,
      values: fence.values,
      onConflict: async () => {
        // A retried upload after the first one landed is not an error.
        const attempt = await this.getAttempt(assignmentId, request.attemptId);
        if (attempt?.finishedAt) {
          const current = await this.getAssignment(assignmentId);
          return { state: current!.state, duplicate: true };
        }
        throw await this.staleOwner(assignmentId);
      },
    });
  }

  private async finishAttempt(args: {
    worker: WorkerRecord;
    assignmentId: string;
    result: Omit<ResultRequest, "generation">;
    condition: string;
    names: Record<string, string>;
    values: Record<string, unknown>;
    onConflict: () => Promise<ResultResponse>;
  }): Promise<ResultResponse> {
    const { assignmentId, result } = args;
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }

    let commitsRef: string | undefined;
    let changesRef: string | undefined;
    if (result.commits) {
      const { bundleBase64, ...changes } = result.commits;
      commitsRef = await this.artifacts.put(
        `bundles/${assignmentId}/${result.attemptId}.bundle`,
        Buffer.from(bundleBase64, "base64"),
      );
      changesRef = await this.artifacts.put(
        `changes/${assignmentId}/${result.attemptId}.json`,
        Buffer.from(JSON.stringify(changes)),
      );
    }

    // The workspace's other repositories, kept per repository.
    const workspaceChanges: Array<WorkspaceChanges> = [];
    for (const upload of result.workspaceCommits ?? []) {
      const { bundleBase64, repository, ...changes } = upload;
      const slug = repository.replace(/[^\w.-]/g, "_");
      workspaceChanges.push({
        repository,
        commitsRef: await this.artifacts.put(
          `bundles/${assignmentId}/${result.attemptId}/${slug}.bundle`,
          Buffer.from(bundleBase64, "base64"),
        ),
        changesRef: await this.artifacts.put(
          `changes/${assignmentId}/${result.attemptId}/${slug}.json`,
          Buffer.from(JSON.stringify(changes)),
        ),
        baseSha: changes.baseSha,
        headSha: changes.headSha,
        branch: changes.branch,
      });
    }

    const classification = classifyOutcome(result.outcome);
    const now = this.now().toISOString();
    // Only a QA run, or a build with the browser, posts screenshots, and
    // only from its own uploads.
    const screenshots =
      assignment.kind === "qa" || (await this.buildGetsBrowser(assignment))
        ? (result.screenshots ?? []).filter((s) =>
            s.ref.includes(`/uploads/${assignmentId}/`),
          )
        : [];

    // A Jr Engineer that failed: the same task goes back to the queue for a
    // Sr Engineer, saying why; for a local run, the repository remembers it.
    const takeover = juniorFailure(assignment, result.outcome);
    const senior = takeover
      ? await this.roleFor(orgOf(assignment.repository), SR_ENGINEER)
      : undefined;
    const queued = takeover
      ? {
          Update: {
            TableName: this.tableName,
            Key: key.assignment(assignmentId),
            UpdateExpression:
              "SET #state = :queued, generation = :next, reason = :reason, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, seniorOnly = :t, takeover = :why, instructions = :instructions, #role = :role REMOVE leaseOwner, leaseExpiresAt, currentAttemptId, models ADD costUsd :cost",
            ConditionExpression: args.condition,
            ExpressionAttributeNames: {
              ...args.names,
              "#state": "state",
              "#role": "role",
            },
            ExpressionAttributeValues: {
              ...args.values,
              ":queued": "queued",
              ":next": assignment.generation + 1,
              ":role": senior!,
              ":reason": `a Sr Engineer is taking over: ${takeover}`,
              ":now": now,
              ":q": queueFor(assignment.poolId),
              ":qsk": `${now}#${assignmentId}`,
              ":t": true,
              ":why": takeover,
              ":instructions": takeoverInstructions(
                assignment.instructions,
                takeover,
              ),
              ":cost": result.usage?.costUsd ?? 0,
            },
          },
        }
      : undefined;

    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            queued ?? {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignmentId),
                UpdateExpression:
                  "SET #state = :final, reason = :reason, updatedAt = :now REMOVE leaseOwner, leaseExpiresAt, gsi1pk, gsi1sk ADD costUsd :cost",
                ConditionExpression: args.condition,
                ExpressionAttributeNames: { ...args.names, "#state": "state" },
                ExpressionAttributeValues: {
                  ...args.values,
                  ":final": classification.state,
                  ":reason": classification.reason,
                  ":now": now,
                  ":cost": result.usage?.costUsd ?? 0,
                },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: key.attempt(assignmentId, result.attemptId),
                UpdateExpression:
                  "SET #result = :outcome, provenance = :prov, finishedAt = :now, commitsRef = :ref, changesRef = :changes, baseSha = :base, headSha = :head, branch = :branch, workspaceChanges = :workspace, screenshots = :screenshots, #usage = :usage, images = :images, steeringDelivered = :steered, countedAt = :now",
                // Counted once: a retried result finds it finished.
                ConditionExpression:
                  "attribute_not_exists(finishedAt) AND attribute_not_exists(countedAt)",
                ExpressionAttributeNames: {
                  "#result": "result",
                  "#usage": "usage",
                },
                ExpressionAttributeValues: {
                  ":outcome": result.outcome,
                  ":prov": result.provenance,
                  ":now": now,
                  ":ref": commitsRef ?? null,
                  ":changes": changesRef ?? null,
                  ":base": result.commits?.baseSha ?? null,
                  ":head": result.commits?.headSha ?? null,
                  ":branch": result.commits?.branch ?? null,
                  ":workspace": workspaceChanges,
                  ":screenshots": screenshots,
                  ":usage": result.usage ?? null,
                  ":steered": result.steeringDelivered ?? [],
                  ":images": assignment.imageCount
                    ? {
                        count: assignment.imageCount,
                        costUsd: assignment.imageCostUsd ?? 0,
                      }
                    : null,
                },
              },
            },
            this.spendAdd(assignment.repository, result.usage, now),
            this.outboxPut({
              taskId: assignment.taskId,
              assignmentId,
              state: takeover ? "queued" : classification.state,
              reason: takeover ? SENIOR_TAKEOVER : classification.reason,
              ...(takeover ? { detail: { takeover } } : {}),
              source: assignment.source,
              now,
            }),
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) return args.onConflict();
      throw error;
    }

    if (assignment.leaseAgent === LOCAL_AGENT) {
      const c = assignment.source.context ?? {};
      // A local run on its own PR (a fix, a follow-up) that changed
      // something went well; an issue's first run waits for its review.
      const outcome = takeover
        ? { ok: false, reason: takeover }
        : result.outcome.kind === "changes" && c.pullNumber
          ? { ok: true, reason: "a run on its PR" }
          : undefined;
      if (outcome) {
        await this.recordLocalOutcome(assignment.repository, {
          ...outcome,
          ref: assignmentId,
        }).catch(() => undefined);
      }
    }

    return {
      state: takeover ? "queued" : classification.state,
      duplicate: false,
    };
  }

  /**
   * Called by a worker that lost its lease or restarted with an unfinished
   * attempt in its journal. Workers never push, so an attempt that did not
   * finish has no external side effects and its assignment can be requeued.
   */
  public async reconcile(
    worker: WorkerRecord,
    assignmentId: string,
    request: ReconcileRequest,
  ): Promise<ReconcileResponse> {
    const attempt = await this.getAttempt(assignmentId, request.attemptId);
    if (!attempt || attempt.workerId !== worker.workerId) {
      throw new CoordinatorError(
        "not_found",
        "no such attempt for this worker",
      );
    }
    const assignment = (await this.getAssignment(assignmentId))!;

    // What the run used, finished or not; counted once whatever happens.
    const usage = await this.priced(
      request.result?.usage ?? request.usage,
      attempt.model,
    );
    if (attempt.finishedAt) {
      return { decision: "already_final", state: assignment.state };
    }
    if (isTerminal(assignment.state)) {
      await this.countLateUsage(assignment, request.attemptId, usage);
      return { decision: "already_final", state: assignment.state };
    }
    if (assignment.currentAttemptId !== request.attemptId) {
      await this.markAbandoned(assignmentId, request.attemptId);
      await this.countLateUsage(assignment, request.attemptId, usage);
      return { decision: "superseded", state: assignment.state };
    }

    const condition =
      "generation = :gen AND currentAttemptId = :att AND #state IN (:r, :s0, :s1, :s2)";
    const names = { "#state": "state" };
    const values = {
      ":gen": assignment.generation,
      ":att": request.attemptId,
      ":r": "reconciliation_required",
      ":s0": ACTIVE_STATES[0],
      ":s1": ACTIVE_STATES[1],
      ":s2": ACTIVE_STATES[2],
    };

    if (request.result) {
      const finished = await this.finishAttempt({
        worker,
        assignmentId,
        result: {
          ...request.result,
          ...(usage ? { usage } : {}),
          attemptId: request.attemptId,
        },
        condition,
        names,
        values,
        onConflict: async () => {
          throw new CoordinatorError(
            "conflict",
            "the assignment changed while reconciling; retry",
          );
        },
      });
      return { decision: "accepted", state: finished.state };
    }

    // A run that keeps reaching its time limit isn't converging: after a
    // few continuations it stops, and a person decides what's next.
    const timeLimits =
      (assignment.timeLimitHandbacks ?? 0) +
      (request.handback === "time_limit" ? 1 : 0);
    // A run lost without a handback (its machine crashed or vanished) is
    // retried, but not forever: the same task tends to kill the next machine
    // the same way, and every retry is a whole agent run.
    const lost = request.handback
      ? (assignment.lostAttempts ?? 0)
      : (assignment.lostAttempts ?? 0) + 1;
    const stopFor =
      request.handback === "time_limit" &&
      timeLimits >= MAX_TIME_LIMIT_HANDBACKS
        ? `It ran past its time limit ${timeLimits} times without finishing, so I stopped${request.partial ? "; the draft PR has what it got done" : ""}. The task may be too big for one run: split it, or say what to focus on and I'll try again.`
        : !request.handback && lost >= MAX_LOST_ATTEMPTS
          ? `The machine running this stopped before it finished ${lost} times in a row, so I stopped retrying${request.partial ? "; the draft PR has what it got done" : ""}. Something in the task may be taking the machine down (a build or test that runs out of memory, for example). Say what to avoid or focus on and I'll try again.`
          : undefined;
    if (stopFor) {
      const finished = await this.finishAttempt({
        worker,
        assignmentId,
        result: {
          attemptId: request.attemptId,
          outcome: {
            kind: "agent_failed",
            summary: stopFor,
          },
          // The work so far is kept as the run's changes, so it's published
          // as a draft rather than lost with the worker's copy.
          ...(request.partial ? { commits: request.partial } : {}),
          ...(request.workspacePartials?.length
            ? { workspaceCommits: request.workspacePartials }
            : {}),
          provenance: {
            agent: assignment.agentProfile ?? "agent",
            workerId: worker.workerId,
            workerVersion: worker.versions.worker,
          },
          ...(usage ? { usage } : {}),
        },
        condition,
        names,
        values,
        onConflict: async () => {
          throw new CoordinatorError(
            "conflict",
            "the assignment changed while reconciling; retry",
          );
        },
      });
      return { decision: "accepted", state: finished.state };
    }

    // Keep any work in progress the worker saved, for whoever picks it up.
    let partial:
      | {
          commitsRef: string;
          changesRef: string;
          headSha: string;
          baseSha: string;
        }
      | undefined;
    if (request.partial) {
      const { bundleBase64, ...changes } = request.partial;
      partial = {
        commitsRef: await this.artifacts.put(
          `partial/${assignmentId}/${request.attemptId}.bundle`,
          Buffer.from(bundleBase64, "base64"),
        ),
        changesRef: await this.artifacts.put(
          `partial/${assignmentId}/${request.attemptId}.json`,
          Buffer.from(JSON.stringify(changes)),
        ),
        headSha: request.partial.headSha,
        baseSha: request.partial.baseSha,
      };
    }
    // The workspace's other repositories' work in progress, kept the same way.
    const partialWorkspace: Array<WorkspaceChanges> = [];
    for (const upload of request.workspacePartials ?? []) {
      const { bundleBase64, repository, ...changes } = upload;
      const slug = repository.replace(/[^\w.-]/g, "_");
      partialWorkspace.push({
        repository,
        commitsRef: await this.artifacts.put(
          `partial/${assignmentId}/${request.attemptId}/${slug}.bundle`,
          Buffer.from(bundleBase64, "base64"),
        ),
        changesRef: await this.artifacts.put(
          `partial/${assignmentId}/${request.attemptId}/${slug}.json`,
          Buffer.from(JSON.stringify(changes)),
        ),
        baseSha: changes.baseSha,
        headSha: changes.headSha,
        branch: changes.branch,
      });
    }

    // Where the next attempt starts: this attempt's work in progress in each
    // repository it saved some in.
    const fresh = [
      ...(partial
        ? [
            {
              repository: assignment.repository,
              headSha: partial.headSha,
              baseSha: partial.baseSha,
              commitsRef: partial.commitsRef,
            },
          ]
        : []),
      ...partialWorkspace.map((w) => ({
        repository: w.repository,
        headSha: w.headSha,
        baseSha: w.baseSha,
        commitsRef: w.commitsRef,
      })),
    ];
    const continueFrom = carryOver(fresh, assignment.continueFrom);
    // A run that outgrew its size carries on in the next size's pool, when
    // the organization has one.
    const bigger =
      request.handback === "time_limit"
        ? await this.biggerPool(assignment)
        : undefined;
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.tableName,
                Key: key.assignment(assignmentId),
                // The next attempt starts from the work in progress, when
                // there is some; otherwise from wherever the last one did.
                UpdateExpression: [
                  "SET #state = :queued, generation = :next, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason",
                  ...(continueFrom.length ? [", continueFrom = :cf"] : []),
                  ...(bigger ? [", poolId = :pool, size = :size"] : []),
                  ...(request.handback === "time_limit"
                    ? [", timeLimitHandbacks = :tl"]
                    : []),
                  ...(request.handback ? [] : [", lostAttempts = :lost"]),
                  " REMOVE leaseOwner, leaseExpiresAt, currentAttemptId",
                  " ADD costUsd :cost",
                ].join(""),
                ConditionExpression: condition,
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: {
                  ...values,
                  ":queued": "queued",
                  ":next": assignment.generation + 1,
                  ":now": now,
                  ":q": queueFor(bigger?.poolId ?? assignment.poolId),
                  ":qsk": `${now}#${assignmentId}`,
                  ":reason":
                    request.handback === "time_limit"
                      ? bigger
                        ? `previous run reached its time limit; continuing from its work on a ${bigger.size} machine`
                        : "previous run reached its time limit; continuing from its work"
                      : `previous attempt did not finish (${lost} of ${MAX_LOST_ATTEMPTS} tries)`,
                  ...(bigger
                    ? { ":pool": bigger.poolId, ":size": bigger.size }
                    : {}),
                  ...(continueFrom.length ? { ":cf": continueFrom } : {}),
                  ...(request.handback === "time_limit"
                    ? { ":tl": timeLimits }
                    : {}),
                  ...(request.handback ? {} : { ":lost": lost }),
                  ":cost": usage?.costUsd ?? 0,
                },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: key.attempt(assignmentId, request.attemptId),
                // Counted once: the run's cost so far, and one run.
                ConditionExpression: "attribute_not_exists(countedAt)",
                ExpressionAttributeNames: { "#usage": "usage" },
                UpdateExpression: [
                  "SET abandonedAt = :now, countedAt = :now, #usage = :usage",
                  ...(partial
                    ? [
                        "partialCommitsRef = :pc, partialChangesRef = :pch, partialHeadSha = :ph",
                      ]
                    : []),
                  ...(partialWorkspace.length
                    ? ["partialWorkspace = :pw"]
                    : []),
                ].join(", "),
                ExpressionAttributeValues: {
                  ":now": now,
                  ":usage": usage ?? null,
                  ...(partial
                    ? {
                        ":pc": partial.commitsRef,
                        ":pch": partial.changesRef,
                        ":ph": partial.headSha,
                      }
                    : {}),
                  ...(partialWorkspace.length
                    ? { ":pw": partialWorkspace }
                    : {}),
                },
              },
            },
            this.spendAdd(assignment.repository, usage, now),
          ],
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError(
          "conflict",
          "the assignment changed while reconciling; retry",
        );
      }
      throw error;
    }
    return { decision: "requeued", state: "queued" };
  }

  private async markAbandoned(assignmentId: string, attemptId: string) {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.attempt(assignmentId, attemptId),
        UpdateExpression: "SET abandonedAt = if_not_exists(abandonedAt, :now)",
        ExpressionAttributeValues: { ":now": this.now().toISOString() },
      }),
    );
  }

  /**
   * Expired leases: a claim that never started goes back to the queue; work
   * that may have started needs reconciliation. Bumping the generation fences
   * the old owner either way.
   */
  public async expireLeases(): Promise<number> {
    const now = this.now().toISOString();
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :l AND gsi1sk < :now",
        ExpressionAttributeValues: { ":l": INDEX.leased, ":now": now },
      }),
    );

    let changed = 0;
    for (const item of Items) {
      const assignment = strip(item) as unknown as AssignmentRecord;
      const next = stateAfterLeaseExpiry(assignment.state);
      if (!next) continue;
      const requeue = next === "queued";
      try {
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.tableName,
                  Key: key.assignment(assignment.assignmentId),
                  UpdateExpression: requeue
                    ? "SET #state = :next, generation = :bump, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason REMOVE leaseOwner, leaseExpiresAt, currentAttemptId"
                    : "SET #state = :next, generation = :bump, updatedAt = :now, reason = :reason REMOVE leaseOwner, leaseExpiresAt, gsi1pk, gsi1sk",
                  ConditionExpression:
                    "generation = :gen AND #state = :state AND leaseExpiresAt < :now",
                  ExpressionAttributeNames: { "#state": "state" },
                  ExpressionAttributeValues: {
                    ":next": next,
                    ":bump": assignment.generation + 1,
                    ":gen": assignment.generation,
                    ":state": assignment.state,
                    ":now": now,
                    ":reason": requeue
                      ? "claim expired before work started"
                      : "worker unreachable; waiting for it to return or be reassigned",
                    ...(requeue
                      ? {
                          ":q": queueFor(assignment.poolId),
                          ":qsk": `${now}#${assignment.assignmentId}`,
                        }
                      : {}),
                  },
                },
              },
              ...(requeue
                ? []
                : [
                    this.outboxPut({
                      taskId: assignment.taskId,
                      assignmentId: assignment.assignmentId,
                      state: next,
                      reason: "worker unreachable",
                      source: assignment.source,
                      now,
                    }),
                  ]),
            ],
          }),
        );
        changed++;
      } catch (error) {
        // A heartbeat or result landed first.
        if (isConditionalFailure(error)) continue;
        throw error;
      }
    }
    return changed;
  }

  /**
   * Pass a member's message to a run that's going. An agent that takes
   * messages mid-run gets it at its next tool call ("live"); any other
   * keeps it as feedback for the PR the run opens ("queued"), as does any
   * message past the run's limit. A run still in the queue takes it too:
   * the worker's first heartbeat hands it over. Undefined only when the run
   * is over. The caller checked who sent it.
   */
  public async steer(
    assignmentId: string,
    message: {
      readonly id: string;
      readonly author: string;
      readonly body: string;
    },
  ): Promise<"live" | "queued" | undefined> {
    const assignment = await this.getAssignment(assignmentId);
    if (
      !assignment ||
      ![
        "queued",
        "claimed",
        "running",
        "waiting_for_input",
        "reconciliation_required",
      ].includes(assignment.state)
    ) {
      return undefined;
    }
    // Not running, the worker hasn't said yet: Claude Code's takes messages,
    // and one it never hands over becomes feedback when the run ends. A
    // queued run has no agent yet, so its messages wait for whichever takes
    // it. One waiting on an answer isn't taking messages.
    const stored = assignment.steering ?? [];
    const taken = stored.length;
    const live =
      taken < MAX_STEERING_MESSAGES &&
      (assignment.state === "running"
        ? assignment.steerable === true
        : assignment.state === "queued" ||
          (assignment.state === "claimed" &&
            assignment.leaseAgent === "claude"));
    const record: SteeringRecord = {
      id: message.id,
      author: message.author,
      body: message.body.slice(0, MAX_STEERING_CHARS),
      at: this.now().toISOString(),
      ...(live ? {} : { queued: true }),
    };
    const existing = stored.find((m) => m.id === record.id);
    if (existing) return existing.queued ? "queued" : "live";
    if (taken >= MAX_STEERING_RECORDS) {
      // Fold it into the last record, so the item stays bounded.
      const last = stored[taken - 1];
      const folded = last.id === STEERING_OVERFLOW_ID;
      // A redelivery of one already folded in isn't folded twice.
      if (folded && last.folded?.includes(message.id)) return "queued";
      const foldedIds = [
        ...(folded ? (last.folded ?? []) : []),
        message.id,
      ].slice(-MAX_STEERING_FOLDED_IDS);
      const body = `${folded ? `${last.body}\n\n` : ""}${message.author}: ${record.body}`;
      try {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key.assignment(assignmentId),
            UpdateExpression: folded
              ? "SET steering[" +
                (taken - 1) +
                "].body = :body, steering[" +
                (taken - 1) +
                "].folded = :folded, updatedAt = :now"
              : "SET steering = list_append(steering, :message), updatedAt = :now",
            ConditionExpression: "#state = :state AND size(steering) = :size",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: {
              ...(folded
                ? {
                    ":body": body.slice(0, MAX_STEERING_OVERFLOW_CHARS),
                    ":folded": foldedIds,
                  }
                : {
                    ":message": [
                      {
                        id: STEERING_OVERFLOW_ID,
                        author: STEERING_OVERFLOW_AUTHOR,
                        body: body.slice(0, MAX_STEERING_OVERFLOW_CHARS),
                        folded: foldedIds,
                        at: record.at,
                        queued: true,
                      },
                    ],
                  }),
              ":now": record.at,
              ":state": assignment.state,
              ":size": taken,
            },
          }),
        );
      } catch (error) {
        if (isConditionalFailure(error)) {
          return this.steer(assignmentId, message);
        }
        throw error;
      }
      return "queued";
    }
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression:
            "SET steering = list_append(if_not_exists(steering, :none), :message), updatedAt = :now",
          ConditionExpression:
            "#state = :state AND (attribute_not_exists(steering) OR size(steering) = :size)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: {
            ":none": [],
            ":message": [record],
            ":now": record.at,
            ":state": assignment.state,
            ":size": (assignment.steering ?? []).length,
          },
        }),
      );
    } catch (error) {
      // Another message or the run's end landed first: look again.
      if (isConditionalFailure(error)) return this.steer(assignmentId, message);
      throw error;
    }
    return live ? "live" : "queued";
  }

  /* ---------------------------------------------------------------------- */
  /* Operator actions                                                       */
  /* ---------------------------------------------------------------------- */

  /**
   * Queued work is canceled at once; active work is asked to stop and reports
   * cancellation through its result.
   */
  public async requestCancel(assignmentId: string): Promise<AssignmentState> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    if (isTerminal(assignment.state)) return assignment.state;

    const now = this.now().toISOString();
    const immediate =
      assignment.state === "queued" ||
      assignment.state === "reconciliation_required";
    const update = {
      TableName: this.tableName,
      Key: key.assignment(assignmentId),
      UpdateExpression: immediate
        ? "SET #state = :canceled, generation = :bump, updatedAt = :now, reason = :reason REMOVE gsi1pk, gsi1sk, leaseOwner, leaseExpiresAt"
        : "SET cancelRequested = :true, updatedAt = :now",
      ConditionExpression: "generation = :gen AND #state = :state",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: immediate
        ? {
            ":canceled": "canceled",
            ":bump": assignment.generation + 1,
            ":now": now,
            ":reason": "canceled",
            ":gen": assignment.generation,
            ":state": assignment.state,
          }
        : {
            ":true": true,
            ":now": now,
            ":gen": assignment.generation,
            ":state": assignment.state,
          },
    };
    try {
      if (immediate) {
        // Nothing is running, so nothing else will say it was canceled.
        await this.client.send(
          new TransactWriteCommand({
            TransactItems: [
              { Update: update },
              this.outboxPut({
                taskId: assignment.taskId,
                assignmentId,
                state: "canceled",
                reason: "canceled",
                source: assignment.source,
                now,
              }),
            ],
          }),
        );
      } else {
        await this.client.send(new UpdateCommand(update));
      }
    } catch (error) {
      if (isConditionalFailure(error) || cancelledIndexes(error).includes(0)) {
        throw new CoordinatorError(
          "conflict",
          "the assignment changed; check its state and retry",
        );
      }
      throw error;
    }
    return immediate ? "canceled" : assignment.state;
  }

  /**
   * Hand work stuck in reconciliation to another worker. The old attempt is
   * marked abandoned; anything it did locally stays on its machine.
   */
  public async requeue(assignmentId: string): Promise<void> {
    const assignment = await this.getAssignment(assignmentId);
    if (!assignment) {
      throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
    }
    if (assignment.state !== "reconciliation_required") {
      throw new CoordinatorError(
        "conflict",
        `only work waiting for reconciliation can be requeued (state is ${assignment.state})`,
        assignment.state,
      );
    }
    const now = this.now().toISOString();
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression:
            "SET #state = :queued, generation = :bump, updatedAt = :now, gsi1pk = :q, gsi1sk = :qsk, reason = :reason REMOVE currentAttemptId",
          ConditionExpression: "generation = :gen AND #state = :r",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: {
            ":queued": "queued",
            ":bump": assignment.generation + 1,
            ":now": now,
            ":q": queueFor(assignment.poolId),
            ":qsk": `${now}#${assignmentId}`,
            ":reason": "reassigned by an operator",
            ":gen": assignment.generation,
            ":r": "reconciliation_required",
          },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("conflict", "the assignment changed; retry");
      }
      throw error;
    }
    if (assignment.currentAttemptId) {
      await this.markAbandoned(assignmentId, assignment.currentAttemptId);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Outbox                                                                 */
  /* ---------------------------------------------------------------------- */

  private outboxPut(args: {
    taskId: string;
    assignmentId: string;
    state: AssignmentState;
    reason?: string;
    detail?: Record<string, string>;
    source: SourceRef;
    now: string;
  }) {
    const outboxId = newId("obx");
    return {
      Put: {
        TableName: this.tableName,
        Item: {
          ...key.outbox(outboxId),
          type: "outbox",
          outboxId,
          taskId: args.taskId,
          assignmentId: args.assignmentId,
          state: args.state,
          reason: args.reason,
          detail: args.detail,
          source: args.source,
          createdAt: args.now,
          gsi1pk: INDEX.outbox,
          gsi1sk: `${args.now}#${outboxId}`,
        },
      },
    };
  }

  public async pendingOutbox(olderThanMs = 0): Promise<Array<OutboxRecord>> {
    const cutoff = new Date(this.now().getTime() - olderThanMs).toISOString();
    const { Items = [] } = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: "gsi1",
        KeyConditionExpression: "gsi1pk = :o AND gsi1sk <= :cutoff",
        ExpressionAttributeValues: {
          ":o": INDEX.outbox,
          ":cutoff": `${cutoff}~`,
        },
      }),
    );
    return Items.map((item) => strip(item) as unknown as OutboxRecord);
  }

  /**
   * Count one more delivery attempt, before it starts: a delivery that runs
   * the function out of time never gets to say it failed. Returns the count.
   */
  public async startDelivery(outboxId: string): Promise<number> {
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.outbox(outboxId),
        UpdateExpression: "ADD deliveryAttempts :one",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    return Number(Attributes?.deliveryAttempts ?? 1);
  }

  /** Stop redriving a delivery that keeps failing; the record stays. */
  public async parkDelivery(outboxId: string, reason: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.outbox(outboxId),
        UpdateExpression:
          "SET parkedAt = :now, parkedReason = :why REMOVE gsi1pk, gsi1sk",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: {
          ":now": this.now().toISOString(),
          ":why": reason,
        },
      }),
    );
  }

  public async markDelivered(outboxId: string): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.outbox(outboxId),
          UpdateExpression: "SET deliveredAt = :now REMOVE gsi1pk, gsi1sk",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(deliveredAt)",
          ExpressionAttributeValues: { ":now": this.now().toISOString() },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  private async scanType(
    type: string,
  ): Promise<Array<Record<string, unknown>>> {
    return (await itemsOfType(this.client, this.tableName, type)).map(strip);
  }
}
