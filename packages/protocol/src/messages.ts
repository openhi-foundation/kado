import { z } from "zod";
import { AgentLoopSpec, PhaseEvidenceReceipt } from "./agent-loop";
import { GuardDenial, RunGuardInfo } from "./guard";
import { HookPolicySpec } from "./hooks";
import { JsonValue } from "./json";
import { ASSIGNMENT_STATES } from "./lifecycle";
import { Outcome } from "./outcome";
import { ModelSize, RoleRun } from "./roles";
import { ContainerStatus, LocalModelStatus } from "./workers";
import { ExpectedResult, StepId } from "./workflows";

export { JsonValue };

const Id = z.string().min(1).max(128);

export const AssignmentStateSchema = z.enum(ASSIGNMENT_STATES);

export const Versions = z.object({
  protocol: z.int(),
  worker: z.string(),
  adapters: z.record(z.string(), z.string()).default({}),
});
export type Versions = z.infer<typeof Versions>;

export const AgentProfile = z.object({
  id: Id,
  agent: z.string().min(1),
  version: z.string().optional(),
  capabilities: z.array(z.string()).default([]),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

/**
 * "converse" is a turn of a conversation: no checkout, nothing to change in
 * a repository, the agent answers and uses Kado's tools. "qa" tests merged
 * work in a browser and reports; like a review, it changes nothing.
 */
export const AssignmentKind = z.enum([
  "code",
  "compact",
  "converse",
  "review",
  "qa",
]);
export type AssignmentKind = z.infer<typeof AssignmentKind>;

/** Images a task comes with, at most, and how big each may be. */
export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Bedrock's Converse limits for document blocks: size each, and per turn. */
export const MAX_DOCUMENT_BYTES = 4_500_000;
export const MAX_DOCUMENTS = 5;

/** Image types an agent can look at. */
export const IMAGE_MIME_TYPES: ReadonlyArray<string> = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

/** Documents Bedrock's Converse API takes as document blocks, by format. */
export const DOCUMENT_FORMATS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
  "text/html": "html",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
};

/**
 * An image or document from where the work was asked for: a Slack message,
 * the issue, or a comment. The worker downloads it before the agent starts.
 */
export const AttachmentInfo = z.object({
  name: z.string().min(1).max(200),
  mimeType: z
    .string()
    .refine(
      (t) => IMAGE_MIME_TYPES.includes(t) || Object.hasOwn(DOCUMENT_FORMATS, t),
      "an image or a document type Kado reads",
    ),
  size: z.int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  /** Where it was posted, such as "Slack, from Dana" or "acme/app#3". */
  from: z.string().max(200),
});
export type AttachmentInfo = z.infer<typeof AttachmentInfo>;

export const AttachmentDownload = z.object({
  name: z.string(),
  mimeType: z.string(),
  dataBase64: z.string(),
});
export type AttachmentDownload = z.infer<typeof AttachmentDownload>;

/** Steps a QA plan may have, at most, and how long each may be. */
export const MAX_QA_STEPS = 30;

/**
 * What a person asking for QA said to do: numbered steps run in order
 * through the app, and notes such as the workspace, the accounts, or how
 * to treat data ("retry an empty search before calling it blocked").
 */
export const QaPlan = z.object({
  steps: z.array(z.string().min(1).max(2_000)).max(MAX_QA_STEPS).default([]),
  notes: z.string().max(5_000).optional(),
});
export type QaPlan = z.infer<typeof QaPlan>;

/**
 * A piece of work, independent of where it came from or how it is done: a
 * stable id, a title and the instructions for doing it. Coding work adds a
 * git workspace; knowledge work has none.
 */
export const WorkItem = z.object({
  taskId: Id,
  title: z.string(),
  instructions: z.string(),
  /** What the work should produce; a code change when left out. */
  expected: ExpectedResult.optional(),
});
export type WorkItem = z.infer<typeof WorkItem>;

/**
 * A git-backed workspace for a work item: the repository to check out and
 * the ref to start from. Work with no repository has no workspace.
 */
export const WorkItemWorkspace = z.object({
  repository: z.string().min(1),
  baseRef: z.string().min(1).optional(),
});
export type WorkItemWorkspace = z.infer<typeof WorkItemWorkspace>;

/**
 * Work as the worker sees it once claimed. It is a work item with the
 * assignment's placement and role; repository and baseRef are absent for
 * knowledge work.
 */
export const AssignmentSpec = WorkItem.extend({
  assignmentId: Id,
  /** Absent for work with no repository, such as knowledge work. */
  repository: z.string().min(1).optional(),
  /**
   * The ref to start from for coding work. Absent for work with no
   * repository; the coding path supplies its own base.
   */
  baseRef: z.string().min(1).optional(),
  requiredCapabilities: z.array(z.string()).default([]),
  agentProfile: z.string().optional(),
  /**
   * "compact" folds an organization's older notes into a digest: no
   * checkout, nothing to change, and only cloud workers take it. Absent
   * means code.
   */
  kind: AssignmentKind.optional(),
  /** How much model this needs; the runtime picks its model for the tier. */
  tier: ModelSize.optional(),
  /** A model someone asked for by name ("with opus"), over the tier. */
  model: z.string().optional(),
  /**
   * The role the work is in and the agent the coordinator picked for this
   * worker from the role's agents (`local`: this machine's own model), with
   * the role's instructions for the prompt.
   */
  role: RoleRun.optional(),
  /**
   * An earlier attempt was handed back with work in progress: start from
   * its commits (fetched with GET /v1/assignments/:id/partial), measuring
   * changes from their base.
   */
  continueFrom: z
    .array(
      z.object({
        repository: z.string().min(1),
        headSha: z.string().regex(/^[0-9a-f]{40}$/),
        baseSha: z.string().regex(/^[0-9a-f]{40}$/),
      }),
    )
    .optional(),
  /**
   * More repositories checked out beside `repository` for this run, each
   * at its own base, with how it relates. Changes in any of them become a
   * PR in that repository.
   */
  workspace: z
    .array(
      WorkItemWorkspace.extend({
        note: z.string().default(""),
        /** Continuing saved work: changes are measured from here. */
        diffBase: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * A conflict run: the base branch commit it must merge in. The worker
   * fetches it first and fails the run unless the result contains it and
   * merges with it cleanly.
   */
  mergeBase: z.string().optional(),
  /**
   * Continue work that stopped to ask a question: the workspace starts at
   * `baseRef` (the saved work) but changes are measured from `diffBase`, and
   * the agent resumes its session with the answer when it can.
   */
  resume: z
    .object({
      question: z.string(),
      answer: z.string(),
      /** Absent when the saved work had no changes yet. */
      diffBase: z.string().optional(),
      agent: z.string().optional(),
      sessionId: z.string().optional(),
      /** The agent's saved session can be fetched from the coordinator. */
      hasSession: z.boolean().default(false),
      phaseId: StepId.optional(),
      cycle: z.int().min(1).max(100).optional(),
    })
    .optional(),
  /**
   * Images from where the work was asked for, fetched with
   * GET /v1/assignments/:id/attachments/:index.
   */
  attachments: z.array(AttachmentInfo).max(MAX_ATTACHMENTS).optional(),
  /**
   * A QA run's plan from the person who asked: the steps to run, in order,
   * and what to know while running them.
   */
  qaPlan: QaPlan.optional(),
  /**
   * What the worker's guard checks this run's actions against beyond its
   * own repositories.
   */
  guard: RunGuardInfo.optional(),
  /**
   * A build run that gets the browser and the board's QA login. The
   * coordinator sets it from the card's labels or the repository's QA
   * settings, never from the card's text.
   */
  browser: z.boolean().optional(),
  /**
   * The development approach this card runs with, chosen by the coordinator
   * from the organization's setting and the card: its name and the
   * instructions the worker adds to the prompt.
   */
  approach: z
    .object({ name: z.string().min(1), instructions: z.string().min(1) })
    .optional(),
  /**
   * Optional GFL-derived agent execution loop (default OODA cycle or org/repo
   * override) with phase-scoped permissions and evidence requirements.
   */
  agentLoop: AgentLoopSpec.optional(),
  /**
   * Optional GFL-derived central hook policy (contextual nudges, skill
   * injections, and phase-aware rules).
   */
  hooks: HookPolicySpec.optional(),
});
export type AssignmentSpec = z.infer<typeof AssignmentSpec>;

/** The git workspace an assignment runs in, when it has one. */
export const workItemWorkspaceOf = (
  assignment: Pick<AssignmentSpec, "repository" | "baseRef">,
): WorkItemWorkspace | undefined => {
  if (!assignment.repository) {
    return undefined;
  }
  if (!assignment.baseRef) {
    return { repository: assignment.repository };
  }
  return {
    repository: assignment.repository,
    baseRef: assignment.baseRef,
  };
};

export const Lease = z.object({
  attemptId: Id,
  generation: z.int().positive(),
  expiresAt: z.string(),
});
export type Lease = z.infer<typeof Lease>;

/**
 * A laptop reads repositories with its owner's own access. A cloud worker has
 * none, so the coordinator hands it a short-lived read-only checkout.
 */
export const WorkerKind = z.enum(["laptop", "cloud"]);
export type WorkerKind = z.infer<typeof WorkerKind>;

export const EnrollRequest = z.object({
  grant: z.string().min(1),
  machineName: z.string().min(1).max(128),
  platform: z.string(),
  versions: Versions,
  /** Absent means a laptop. */
  kind: WorkerKind.optional(),
});
export type EnrollRequest = z.infer<typeof EnrollRequest>;

export const EnrollResponse = z.object({
  workerId: Id,
  token: z.string(),
});
export type EnrollResponse = z.infer<typeof EnrollResponse>;

export const ClaimRequest = z.object({
  capabilities: z.array(z.string()).default([]),
  profiles: z.array(AgentProfile).default([]),
  /** Repositories this worker has clones of. */
  repositories: z.array(z.string()).default([]),
  /**
   * Set by cloud workers, which clone from checkouts and so can take work for
   * any repository. Without it, a worker only gets its listed repositories.
   */
  anyRepository: z.boolean().default(false),
  /**
   * Organizations whose Slack conversations this worker answers: a laptop
   * opts in with `kado worker set --conversations <org>`. Cloud workers
   * answer their pool's without it.
   */
  conversationsFor: z.array(z.string()).optional(),
  /**
   * Paused for other work (`kado worker pause`, or a lock or process it
   * watches): nothing is handed out.
   */
  paused: z.boolean().optional(),
  /** Why, such as "accelerator held by kay-train (pid 4242)". */
  pausedReason: z.string().max(500).optional(),
  /** Whether this machine's local model server answers and has its model. */
  localModel: LocalModelStatus.optional(),
  /**
   * Tooling this machine has for roles that need it, such as browser or
   * figma. A QA-capable agent counts as a
   * browser.
   */
  tooling: z.array(z.string().max(40)).max(20).optional(),
  /**
   * A cloud container started for a role's image says which; absent is the
   * pool's default image.
   */
  image: z.string().max(300).optional(),
  /**
   * Names or ids of the organization models this machine offers to run,
   * when it narrows them (its local model is offered on its own). Absent:
   * any model whose agent it has.
   */
  offers: z.array(z.string().max(200)).max(50).optional(),
  /**
   * A self-hosted worker's container runtime: pool members run every task
   * in a container, and take nothing without one.
   */
  container: ContainerStatus.optional(),
});
export type ClaimRequest = z.infer<typeof ClaimRequest>;

/**
 * Read-only access to the assignment's repository, for cloud workers only.
 * The token is limited to that repository and expires within the hour.
 */
export const Checkout = z.object({
  url: z.url(),
  token: z.string().min(1),
  expiresAt: z.string(),
});
export type Checkout = z.infer<typeof Checkout>;

/** "owner/name", as GitHub writes it. */
export const RepositoryName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name");

export const ClaimResponse = z.object({
  assignment: AssignmentSpec.nullable(),
  lease: Lease.nullable(),
  checkout: Checkout.optional(),
  /** Cloud workers: a read-only checkout for each workspace repository. */
  checkouts: z
    .array(Checkout.extend({ repository: z.string().min(1) }))
    .optional(),
  /**
   * Lets the agent read its organization's notes while this lease lasts,
   * and, on a conversation turn, use Kado's assistant tools. Nothing
   * else.
   */
  notesToken: z.string().optional(),
  /** Suggested delay before the next poll when nothing was claimed. */
  retryAfterMs: z.int().nonnegative(),
  /**
   * This worker is a member of a pool, added by an operator: it takes the
   * pool's work for any of its owners' repositories, cloning from the
   * checkouts it's given.
   */
  member: z
    .object({
      pool: z.string(),
      levels: z.array(z.string()),
      local: z.boolean(),
    })
    .optional(),
});
export type ClaimResponse = z.infer<typeof ClaimResponse>;

export const LeaseRef = z.object({
  attemptId: Id,
  generation: z.int().positive(),
});
export type LeaseRef = z.infer<typeof LeaseRef>;

/** The run begins; `steering` says its agent takes messages mid-run. */
export const StartRequest = LeaseRef.extend({
  steering: z.boolean().optional(),
});
export type StartRequest = z.infer<typeof StartRequest>;

/** The longest steering message passed to a running agent. */
export const MAX_STEERING_CHARS = 2_000;

/** A member's message to a running agent, to deliver at its next tool boundary. */
export const Steering = z.object({
  id: z.string().min(1).max(200),
  author: z.string().min(1).max(100),
  body: z.string().max(MAX_STEERING_CHARS),
  at: z.string(),
});
export type Steering = z.infer<typeof Steering>;

/** The agent asked a question: hold the lease and ask a person. */
export const WaitRequest = LeaseRef.extend({
  question: z.string().min(1).max(12_000),
});
export type WaitRequest = z.infer<typeof WaitRequest>;

/**
 * An agent's session, saved when a question went unanswered so another
 * machine can resume it. Files are gzipped, with paths relative to where
 * the agent keeps sessions.
 */
export const SessionUpload = LeaseRef.extend({
  agent: z.string(),
  sessionId: z.string(),
  files: z
    .array(z.object({ path: z.string(), gzipBase64: z.string() }))
    .max(20),
  phaseId: StepId.optional(),
  cycle: z.int().min(1).max(100).optional(),
});
export type SessionUpload = z.infer<typeof SessionUpload>;

export const SessionDownload = z.object({
  agent: z.string(),
  sessionId: z.string(),
  files: z.array(z.object({ path: z.string(), gzipBase64: z.string() })),
  phaseId: StepId.optional(),
  cycle: z.int().min(1).max(100).optional(),
});
export type SessionDownload = z.infer<typeof SessionDownload>;

export const HeartbeatResponse = z.object({
  expiresAt: z.string(),
  cancelRequested: z.boolean(),
  /** A person's answer to the question the worker is waiting on. */
  answer: z.string().optional(),
  /** Members' messages for the agent, oldest first; the worker skips ids it has. */
  steering: z.array(Steering).optional(),
  /**
   * The coordinator's guard refused one of the run's actions: the run
   * stops now with needs_permission, and says why.
   */
  denied: GuardDenial.optional(),
});

export type HeartbeatResponse = z.infer<typeof HeartbeatResponse>;

export const AttemptEvent = z.object({
  eventId: Id,
  type: z.string().min(1).max(64),
  at: z.string(),
  data: z.record(z.string(), JsonValue).default({}),
});
export type AttemptEvent = z.infer<typeof AttemptEvent>;

export const EventsRequest = LeaseRef.extend({
  events: z.array(AttemptEvent).min(1).max(25),
});
export type EventsRequest = z.infer<typeof EventsRequest>;

export const EventsResponse = z.object({
  accepted: z.int(),
  duplicates: z.int(),
});
export type EventsResponse = z.infer<typeof EventsResponse>;

const RepoPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path
        .split("/")
        .some((part) => part === ".." || part === ".git" || part === ""),
    "must be a relative path inside the repository",
  );

/**
 * One file as it stands at headSha. The coordinator rebuilds the commit from
 * these through the GitHub API, which has no way to read a bundle.
 */
export const FileChange = z.union([
  z.object({
    path: RepoPath,
    mode: z.enum(["100644", "100755", "120000"]),
    contentBase64: z.string(),
  }),
  z.object({ path: RepoPath, deleted: z.literal(true) }),
]);
export type FileChange = z.infer<typeof FileChange>;

/**
 * Commits made by the attempt: a git bundle from baseSha to headSha, kept as
 * the record, and the same changes as files for publishing. The coordinator
 * publishes them; workers never push.
 *
 * The bundle and branch are optional: the coordinator can rebuild the commit
 * from `files`, and a caller that isn't git-based can report the same change
 * without either. Work that produces no code at all reports an artifact
 * instead of commits.
 */
export const CommitUpload = z.object({
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  /** The branch the commits were made on, when there is one. */
  branch: z.string().min(1).optional(),
  /** A git bundle from baseSha to headSha, when one was made. */
  bundleBase64: z.string().min(1).optional(),
  message: z.string().min(1).max(10_000),
  /**
   * Empty only for a merge that changes no files against baseSha, such as
   * merging in a base branch the head already matches; its parents are the
   * change. Workers never upload commits that change nothing at all.
   */
  files: z.array(FileChange).max(5000),
  /**
   * Commits merged in (the other parents of merge commits from baseSha to
   * headSha), so a merge of the base branch is pushed as a real merge.
   */
  mergedFrom: z
    .array(z.string().regex(/^[0-9a-f]{40}$/))
    .max(20)
    .optional(),
});
export type CommitUpload = z.infer<typeof CommitUpload>;

/**
 * A run's commits as the coordinator keeps them beside the bundle, for
 * publishing: everything but the bundle.
 */
export const StoredChanges = CommitUpload.omit({ bundleBase64: true });
export type StoredChanges = z.infer<typeof StoredChanges>;

export const Provenance = z.object({
  agent: z.string(),
  agentVersion: z.string().optional(),
  profile: z.string().optional(),
  workerId: Id,
  workerVersion: z.string(),
  /** The role the run was taken in, and the model it ran on, when known. */
  role: z.string().max(40).optional(),
  model: z.string().max(200).optional(),
});
export type Provenance = z.infer<typeof Provenance>;

/**
 * Commits in one of the workspace's other repositories. These are saved so
 * the next attempt can resume from the bundle, so they keep the git fields
 * that a primary result may leave out.
 */
export const RepositoryCommits = CommitUpload.extend({
  repository: z.string().min(1),
  branch: z.string().min(1),
  bundleBase64: z.string().min(1),
});
export type RepositoryCommits = z.infer<typeof RepositoryCommits>;

/** Screenshots a QA run may report, at most, and how big each may be. */
export const MAX_SCREENSHOTS = 12;
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
export const SCREENSHOT_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
} as const;

/**
 * A screenshot a QA run took, put in the assignment's upload slot first:
 * `ref` is the slot's reference. The coordinator checks the bytes.
 */
export const Screenshot = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(
      /^[\w.-]+\.(png|jpe?g|webp)$/i,
      "a file name ending in .png, .jpg or .webp",
    ),
  caption: z.string().max(300).optional(),
  ref: z.string().min(1).max(1_000),
});
export type Screenshot = z.infer<typeof Screenshot>;

/** Token counts a run may report, at most: far beyond any real run. */
const TokenCount = z.int().nonnegative().max(1e12);

/** One model's tokens in a run, by kind, so each can be priced at its own rate. */
export const ModelTokens = z.object({
  model: z.string().min(1).max(200),
  inputTokens: TokenCount,
  outputTokens: TokenCount,
  cacheReadTokens: TokenCount,
  cacheWriteTokens: TokenCount,
});
export type ModelTokens = z.infer<typeof ModelTokens>;

/**
 * What a run used, as its agent reported it: the cost in dollars and the
 * tokens behind it. Adapters that can't tell leave it out, and so do older
 * workers.
 */
export const Usage = z.object({
  costUsd: z.number().nonnegative().max(100_000).optional(),
  inputTokens: TokenCount.optional(),
  outputTokens: TokenCount.optional(),
  cacheReadTokens: TokenCount.optional(),
  cacheWriteTokens: TokenCount.optional(),
  /** The models the run used. */
  models: z.array(z.string().min(1).max(200)).max(20).optional(),
  /**
   * Each model's tokens by kind, which the coordinator prices at the
   * provider's published rates in place of the agent's own figure.
   */
  byModel: z.array(ModelTokens).max(20).optional(),
  /**
   * The cost wasn't the provider's: the agent said it or it was worked
   * out from the tokens, and no published rates were available to price
   * each token kind.
   */
  estimated: z.boolean().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const ResultRequest = LeaseRef.extend({
  outcome: Outcome,
  commits: CommitUpload.optional(),
  /** Changes in the workspace's other repositories, one entry each. */
  workspaceCommits: z.array(RepositoryCommits).max(10).optional(),
  provenance: Provenance,
  /** A QA run's screenshots. */
  screenshots: z.array(Screenshot).max(MAX_SCREENSHOTS).optional(),
  /** What the run used. */
  usage: Usage.optional(),
  /** The ids of members' messages the agent was handed while it ran. */
  steeringDelivered: z.array(z.string().max(200)).max(100).optional(),
  /** Per-phase execution and verification receipts for loop-driven runs. */
  phaseReceipts: z.array(PhaseEvidenceReceipt).max(100).optional(),
});
export type ResultRequest = z.infer<typeof ResultRequest>;

export const ResultResponse = z.object({
  state: AssignmentStateSchema,
  duplicate: z.boolean(),
});
export type ResultResponse = z.infer<typeof ResultResponse>;

/**
 * Sent by a worker that lost ownership (stale generation) or restarted with
 * an unfinished journal entry. `result` is present when the attempt finished
 * locally before the worker could report it.
 */
export const ReconcileRequest = z.object({
  attemptId: Id,
  result: ResultRequest.omit({ attemptId: true, generation: true }).optional(),
  /**
   * Work in progress saved when an unfinished attempt was handed back. Kept
   * by the coordinator for whoever picks the work up; never published. It is
   * resumed from its bundle, so unlike a finished `result` it must carry one.
   */
  partial: CommitUpload.extend({
    bundleBase64: z.string().min(1),
  }).optional(),
  /** The same, for each of the workspace's other repositories. */
  workspacePartials: z.array(RepositoryCommits).max(10).optional(),
  /**
   * Why unfinished work was handed back: the machine shutting down, or the
   * run reaching its time limit, which may only continue so many times.
   */
  handback: z.enum(["shutdown", "time_limit"]).optional(),
  /**
   * What the unfinished run used before it was handed back; a finished
   * `result` carries its own.
   */
  usage: Usage.optional(),
});
export type ReconcileRequest = z.infer<typeof ReconcileRequest>;

/**
 * Requests and responses bigger than this go through storage instead: the
 * API in front of the coordinator refuses bodies over 6 MB, and a run's
 * commits can be bigger.
 */
export const MAX_DIRECT_BYTES = 4 * 1024 * 1024;

/** Where to put a request body too big to send directly. */
export const UploadSlot = z.object({
  /** Send `{ $upload: ref }` as the request body once it's there. */
  ref: z.string().min(1),
  /** PUT the body here. */
  url: z.url(),
});
export type UploadSlot = z.infer<typeof UploadSlot>;

/**
 * A request body too big to send directly: the worker put it in its upload
 * slot, and this is the only key of the body.
 */
export const StagedUpload = z.strictObject({ $upload: z.string() });
export type StagedUpload = z.infer<typeof StagedUpload>;

/**
 * A response too big to send directly: the coordinator left it in storage,
 * and this is the only key of the body.
 */
export const StagedDownload = z.strictObject({ $download: z.string() });
export type StagedDownload = z.infer<typeof StagedDownload>;

/** POST /v1/assignments/:id/wait. */
export const WaitResponse = z.object({ waiting: z.boolean() });
export type WaitResponse = z.infer<typeof WaitResponse>;

/** POST /v1/assignments/:id/answered. */
export const AnsweredResponse = z.object({ running: z.boolean() });
export type AnsweredResponse = z.infer<typeof AnsweredResponse>;

/** POST /v1/assignments/:id/session. */
export const SessionSaved = z.object({ saved: z.boolean() });
export type SessionSaved = z.infer<typeof SessionSaved>;

/** GET /v1/whoami: the worker the token belongs to. */
export const WhoamiResponse = z.object({
  workerId: z.string(),
  machineName: z.string(),
});
export type WhoamiResponse = z.infer<typeof WhoamiResponse>;

/** GET /v1/egress: the allowlist for a worker's own egress proxy. */
export const EgressResponse = z.object({ hosts: z.array(z.string()) });
export type EgressResponse = z.infer<typeof EgressResponse>;

export const ReconcileResponse = z.object({
  decision: z.enum(["accepted", "requeued", "superseded", "already_final"]),
  state: AssignmentStateSchema,
});
export type ReconcileResponse = z.infer<typeof ReconcileResponse>;

export const ProtocolError = z.object({
  error: z.string(),
  message: z.string(),
  state: AssignmentStateSchema.optional(),
});
export type ProtocolError = z.infer<typeof ProtocolError>;

export const HealthResponse = z.object({
  ok: z.literal(true),
  protocol: z.object({ min: z.int(), max: z.int() }),
  coordinatorVersion: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/**
 * The logins a QA run may use, from GET /v1/assignments/:id/secrets: only
 * for the worker holding a qa assignment's lease.
 */
export const SecretsDownload = z.object({
  secrets: z.array(
    z.object({
      name: z.string(),
      fields: z.record(z.string(), z.string()),
    }),
  ),
});
export type SecretsDownload = z.infer<typeof SecretsDownload>;

/** An earlier attempt's work in progress in one repository, as a git bundle. */
export const PartialDownload = z.object({
  repository: z.string(),
  headSha: z.string(),
  baseSha: z.string(),
  bundleBase64: z.string(),
});
export type PartialDownload = z.infer<typeof PartialDownload>;
