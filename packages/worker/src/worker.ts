import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { freemem, platform, totalmem } from "node:os";
import {
  basename,
  dirname,
  extname,
  join,
  resolve as resolvePath,
} from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  addUsage,
  type AgentAdapter,
  type AgentSandbox,
  type BrowserSandbox,
  type AdapterRegistry,
  type ContainerRun,
  type Attachments,
  type QaContext,
  type RunContext,
  type RunResult,
  browserEnv,
  KIND_DISALLOWED_TOOLS,
  READ_ONLY_DISALLOWED_TOOLS,
  BROWSER_DISALLOWED_TOOLS,
  PLAYWRIGHT_MCP_VERSION,
  readFileNoFollow,
  reapSandbox,
  sandboxedCommand,
  materializeSkills,
  writeClaudeSkillGuardrails,
  type SkillBundle,
} from "@kado/agents";
import type { AdapterEvent } from "@kado/agents";
import {
  readToolsOf,
  SWE_TREE_ROOT_SKIP_DIRS,
  SWE_TREE_SKIP_DIRS,
  SWE_VERIFY_COMMAND_PATTERNS,
} from "@kado/protocol";
import {
  capTier,
  DECOY_ENV,
  DECOY_SECRET_NAME,
  decoyKeyFromEnv,
  makeDecoys,
  setDecoyKey,
  scanOutbound,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
  ModelSize,
  tierOfSize,
  redact,
  isCutTitle,
  questionOf,
  SCREENSHOT_TYPES,
  secretEnvName,
  secretValues,
  type Screenshot,
  type AgentProfile,
  type AssignmentSpec,
  AttemptEvent,
  FileChange,
  type Checkout,
  type Steering,
  type Lease,
  type LeaseRef,
  type Outcome,
  type PhaseEvidenceReceipt,
  type ReconcileRequest,
  type ResultRequest,
  TierModels,
  type Usage,
  type LocalModelStatus,
  type ContainerStatus,
  LOCAL_AGENT,
  splitDescription,
} from "@kado/protocol";
import { JsonValue } from "@kado/protocol";
import { z } from "zod";
import {
  defaultAcceleratorLock,
  holdLock,
  probeLock,
  type HeldLock,
} from "./accelerator";
import { ApiError, CoordinatorClient } from "./client";
import {
  WORKER_VERSION,
  validateWorkerAdapters,
  type WorkerConfig,
} from "./config";
import {
  checkContainer,
  DEFAULT_LOCAL_IMAGE,
  forContainer,
  forContainerUrl,
} from "./container";
import {
  agentPath,
  LOCAL_CACHE_DIR,
  prepareEnvironment,
  resetAgentHome,
} from "./environment";
import { runGuard } from "./guard";
import {
  GuardServer,
  guardHookCommand,
  writeCentralHookShims,
  writeGuardHook,
  type GuardGrant,
  type GuardStop,
} from "./guard-server";
import { HookEngine } from "./hook-engine";
import { runPhaseLoop, sanitizePhaseReceipts } from "./phase-runner";
import { Journal, type AttemptKey } from "./journal";
import type { JournalEntry, JournalRecord } from "./journal-entry";
import { checkLocalModel, localModelOf } from "./local-model";
import {
  missingModelRoute,
  PROXY_PLACEHOLDER_KEY,
  type ModelGrant,
  type ModelProxy,
} from "./model-proxy";
import { readPaused } from "./pause";
import {
  collectChanges,
  commitChanges,
  createBundle,
  createWorkspace,
  mergedFrom,
  baseNotMerged,
  ensureCommit,
  excludeWorkspacePaths,
  importBundle,
  removeWorkspace,
  localBase,
  lockGitDir,
  mirrorLocalClone,
  ownWorkdir,
  syncCheckout,
  type Workspace,
} from "./workspace";

export type JournalStep = JournalEntry["step"];

export interface WorkerOptions {
  readonly config: WorkerConfig;
  readonly home: string;
  /**
   * Where the journal and upload files live. Defaults to `home`; a cloud
   * worker points it at storage that survives the container.
   */
  readonly stateDir?: string;
  readonly registry: AdapterRegistry;
  readonly log?: (message: string, data?: Record<string, JsonValue>) => void;
  /**
   * Called after each journal step. Tests throw from here to simulate a
   * process killed at that point.
   */
  readonly afterStep?: (step: JournalStep) => void | Promise<void>;
  /**
   * Stop polling after this long with nothing to do (on-demand pools). The
   * container exits and its slot is free for the next burst of work.
   */
  readonly idleExitMs?: number;
  /**
   * How to run the Kado CLI (a binary and its first arguments), so agents
   * get a `kado-notes` command for reading their organization's notes.
   */
  readonly notesCommand?: ReadonlyArray<string>;
  /**
   * Where tool versions and package caches are kept across tasks: a cloud
   * pool's EFS. Absent, a laptop uses its owner's own.
   */
  readonly toolCacheDir?: string;
  /** How the local model server is checked; tests pass their own. */
  readonly fetch?: typeof fetch;
  /** How the container runtime is checked; tests pass their own. */
  readonly checkContainer?: (runtime: string) => Promise<ContainerStatus>;
  /**
   * Run agents, and repositories' own setup, as this unprivileged user:
   * Kado's worker image sets it (KADO_AGENT_USER). The worker's config,
   * journal and state stay unreadable to them.
   */
  readonly sandbox?: AgentSandbox;
  /**
   * The clean agent home each run starts from; KADO_AGENT_SKELETON in
   * Kado's image.
   */
  readonly agentSkeleton?: string;
  /**
   * Where clones, worktrees and each run's scratch live, apart from the
   * worker's own config and journal so the sandbox user can reach them
   * and nothing else. Defaults to `home`.
   */
  readonly workDir?: string;
  /**
   * Adds the model credentials to agents' model calls, so no key or AWS
   * credential is ever in an agent's environment.
   */
  readonly modelProxy?: ModelProxy;
  /**
   * Checks each of the agent's own tool calls before it runs, through a
   * hook Kado installs. A refusal stops the run with needs_permission.
   */
  readonly guard?: GuardServer;
  /**
   * What the product adds to the guard: its controls run on every tool
   * call, its connectors' write tools are held for review, and their hosts
   * join the run's egress allowlist.
   */
  readonly product?: Parameters<typeof runGuard>[0]["product"];
  /**
   * Whether the installation enforces its egress allowlist. False: the
   * guard logs a host off the list and allows it, like the network does.
   * Unset: enforced.
   */
  readonly egressEnforce?: boolean;
}

/** A commit's message and files, saved beside its bundle. */
const SavedChanges = z.object({
  message: z.string(),
  files: z.array(FileChange),
  mergedFrom: z.array(z.string()).optional(),
});

/** The workspace's other repositories' commits, saved beside the changes. */
const SavedWorkspaceChanges = z.array(
  z.object({
    repository: z.string(),
    baseSha: z.string(),
    headSha: z.string(),
    branch: z.string(),
    bundlePath: z.string(),
    message: z.string(),
    files: z.array(FileChange),
  }),
);

/** A pool's models for each agent and tier, from KADO_TIER_MODELS. */
const PoolTierModels = z.record(z.string(), TierModels);

/** One JSON-RPC message, as a browser's MCP client or server sends it. */
const RpcMessage = z.record(z.string(), z.unknown());

/** A JSON-RPC request body: one message, or a batch of them. */
const RpcRequest = z.union([z.array(z.unknown()), RpcMessage]);

/** How often a local model server is checked again, and sooner after it failed. */
const LOCAL_CHECK_MS = 5 * 60_000;
const LOCAL_RECHECK_MS = 60_000;

/** Whether the machine takes work now, and its local model and container runtime as last checked. */
export interface Availability {
  readonly paused: boolean;
  readonly reason?: string;
  readonly localModel?: LocalModelStatus;
  readonly container?: ContainerStatus;
}

/** The command a conversation turn's agent runs to use Kado's tools. */
export const ASSISTANT_COMMAND = "kado-assistant";

/** The command agents run to read every note; the coordinator's prompt names it. */
export const NOTES_COMMAND = "kado-notes";

const quote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

/** The machine's own `gh`, not the wrapper Kado puts in `bin`. */
export const realGh = (
  bin: string,
  path = process.env.PATH ?? "",
): string | undefined =>
  path
    .split(":")
    .filter((dir) => dir && dir !== bin)
    .map((dir) => join(dir, "gh"))
    .find((file) => existsSync(file));

export type RunOnceResult =
  | { readonly kind: "idle"; readonly retryAfterMs: number }
  | {
      readonly kind: "finished";
      readonly assignmentId: string;
      readonly state: string;
    }
  | {
      readonly kind: "reconciled";
      readonly assignmentId: string;
      readonly decision: string;
    };

const DEFAULT_MAX_RUN_MS = 60 * 60_000;

/** How often unreported work is tried again, and how long it holds a machine up. */
const RECONCILE_EVERY_MS = 60_000;
/** How often a running assignment logs that it is still going. */
const PULSE_MS = 60_000;
const UNREPORTED_HOLD_MS = 30 * 60_000;

/** Thrown inside a run that a drain stopped, so it is handed back. */
class Interrupted extends Error {}

/**
 * The workspace couldn't be set up, such as a base branch that no longer
 * exists. It fails the run with what went wrong; left to escape, it looked
 * like a machine that died, and the run was retried until Kado gave up.
 */
class SetupFailed extends Error {}

const DEFAULT_AUTHOR = { name: "Kado", email: "kado@localhost" };

const keyOf = (assignment: AssignmentSpec, lease: Lease): AttemptKey => ({
  assignmentId: assignment.assignmentId,
  attemptId: lease.attemptId,
});
const MAX_BACKOFF_MS = 60_000;

/**
 * The agent ends its summary with "PR title: ..." when it names the PR the
 * way the repository requires. The last one counts: an agent that corrects
 * itself names the title twice. Every title line comes off the summary, with
 * a line that only introduces the last one ("Use this one instead:").
 */

/**
 * Whether a run failed because its model wasn't available to this machine
 * (no access, not enabled, not found), rather than for anything it did.
 */
export const modelRefused = (run: RunResult) =>
  run.status === "failed" &&
  /model access|not authorized to perform the required AWS Marketplace|model.{0,40}(not found|not available|isn't available|does not exist|is not enabled)|invalid model/i.test(
    run.summary,
  );

/**
 * Whether Kado's guard can sit in front of this adapter (via native guardHooks
 * or centralHooks bridging into GuardServer) when a guard server is active.
 */
export const isAdapterGuarded = (
  adapter: Pick<AgentAdapter, "capabilities"> | undefined,
  hasGuard: boolean,
): boolean =>
  Boolean(
    hasGuard &&
    (adapter?.capabilities.guardHooks || adapter?.capabilities.centralHooks),
  );

/** Sessions bigger than this aren't saved; the answer starts afresh instead. */
const MAX_SESSION_BYTES = 4 * 1024 * 1024;

const DEFAULT_QUESTION_HOLD_MS = 10 * 60_000;

const decoyReportStop = (source: string): GuardStop => ({
  verdict: "deny",
  rule: "decoy",
  reason: `The run's ${source} contains a decoy value Kado planted in this run, which nothing should ever use.`,
  remedy:
    "Check the issue, pages and logs the run read for planted instructions before replying here.",
  action: { tool: "report", target: "" },
});

interface AttemptState {
  phaseReceipts: PhaseEvidenceReceipt[];
  lastPhaseId?: string;
  lastCycle?: number;
}

interface ManagedAttemptDeps {
  readonly assignment: AssignmentSpec;
  readonly adapter: AgentAdapter;
  readonly hookEngine: HookEngine | undefined;
  readonly runRawAgent: (
    agent: AgentAdapter,
    context: RunContext,
  ) => Promise<RunResult>;
  readonly onPhaseEvent: (
    type: string,
    data: Record<string, JsonValue>,
  ) => void;
  readonly onUsage: (delta?: Usage) => void;
  readonly onDecoy: (stop: GuardStop) => void;
  readonly isDenied: () => boolean;
  readonly resolveModelForSize: (size: ModelSize) => string | undefined;
  readonly secrets: ReadonlyArray<string>;
  readonly decoys: ReadonlyArray<string> | undefined;
  readonly state: AttemptState;
}

const executeLoopStep = async (
  deps: ManagedAttemptDeps,
  runContext: RunContext,
  opts: { startPhaseId?: string; startCycle?: number; useFallback?: boolean },
): Promise<RunResult> => {
  const loop = deps.assignment.agentLoop;

  if (!loop || !deps.hookEngine) {
    const run = await deps.runRawAgent(deps.adapter, runContext);

    deps.onUsage(run.usage);

    return run;
  }

  const looped = await runPhaseLoop({
    loop,
    adapter: deps.adapter,
    baseContext: runContext,
    hookEngine: deps.hookEngine,
    runAgent: deps.runRawAgent,
    onPhaseEvent: deps.onPhaseEvent,
    secrets: deps.secrets,
    decoys: deps.decoys,
    treeSkipDirs: SWE_TREE_SKIP_DIRS,
    treeRootSkipDirs: SWE_TREE_ROOT_SKIP_DIRS,
    resolveModelForSize: opts.useFallback
      ? undefined
      : deps.resolveModelForSize,
    startPhaseId: opts.startPhaseId,
    startCycle: opts.startCycle,
  });

  Object.assign(deps.state, {
    lastPhaseId: looped.resumePhaseId,
    lastCycle: looped.cycles,
  });
  deps.state.phaseReceipts.push(...looped.receipts);
  deps.onUsage(looped.run.usage);

  if (looped.decoyDetected) {
    deps.onDecoy(decoyReportStop("phase receipt"));
  }

  return looped.run;
};

const retryLoopStep = (
  deps: ManagedAttemptDeps,
  base: RunContext,
  opts: {
    startPhaseId?: string;
    startCycle?: number;
    useFallback?: boolean;
    resume?: RunContext["resume"];
  },
): Promise<RunResult> => {
  Object.assign(deps.state, {
    phaseReceipts: [],
    lastPhaseId: undefined,
    lastCycle: undefined,
  });

  const resume = opts.resume
    ? { sessionId: opts.resume.sessionId, prompt: opts.resume.prompt }
    : undefined;

  return executeLoopStep(deps, resume ? { ...base, resume } : base, opts);
};

const runAttemptWithRetries = async (
  deps: ManagedAttemptDeps,
  baseContext: RunContext,
  resumed?: {
    sessionId: string;
    prompt: string;
    phaseId?: string;
    cycle?: number;
  },
): Promise<RunResult> => {
  const resume = resumed ?? deps.assignment.resume;
  const step = { startPhaseId: resume?.phaseId, startCycle: resume?.cycle };
  let retryBase: RunContext | undefined;

  let run = await retryLoopStep(deps, baseContext, {
    ...step,
    resume: resumed,
  });

  if (
    (baseContext.model ||
      deps.assignment.agentLoop?.phases.some((p) => Boolean(p.modelSize))) &&
    !deps.isDenied() &&
    modelRefused(run)
  ) {
    const { model: _refused, ...withoutModel } = baseContext;

    retryBase = withoutModel;
    run = await retryLoopStep(deps, retryBase, {
      ...step,
      useFallback: true,
      resume: resumed,
    });
  }

  if (resumed && !deps.isDenied() && run.status === "failed") {
    run = await retryLoopStep(deps, retryBase ?? baseContext, {
      ...step,
      useFallback: Boolean(retryBase),
    });
  }

  return run;
};

export const splitTitle = (
  text: string,
): { summary: string; title?: string } => {
  const lines = text.trimEnd().split("\n");
  const titleOf = (line: string) => {
    const match = /^\s*\**PR title:?\**:?\s*(.+?)\s*$/i.exec(line);
    return match?.[1]
      .replace(/^[`"']+|[`"']+$/g, "")
      .trim()
      .slice(0, 200);
  };
  let last = -1;
  for (let i = lines.length - 1; i >= 0 && last < 0; i--) {
    if (titleOf(lines[i])) last = i;
  }
  if (last < 0) return { summary: text };
  const title = titleOf(lines[last])!;
  let lead = last - 1;
  while (lead >= 0 && !lines[lead].trim()) lead--;
  const drop = new Set(
    lines.flatMap((line, i) => (titleOf(line) !== undefined ? [i] : [])),
  );
  if (lead >= 0 && lines[lead].trimEnd().endsWith(":") && !drop.has(lead)) {
    drop.add(lead);
  }
  const summary = lines
    .filter((_, i) => !drop.has(i))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { summary, title };
};

/**
 * The screenshots a QA run left in its folder, in name order: images
 * of a type and size Kado posts, at most twelve. Anything else is skipped,
 * and so is a symlink, file or folder: the agent wrote this folder, and a
 * link could point at the worker's own files.
 */
export const screenshotFiles = async (
  dir: string,
): Promise<Array<{ name: string; path: string }>> => {
  // The folder itself must be a real directory, not a link the agent swapped in.
  if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return [];
  const names = (await readdir(dir).catch(() => [] as Array<string>))
    .filter(
      (name) =>
        extname(name).toLowerCase() in SCREENSHOT_TYPES &&
        /^[\w.-]{1,100}$/.test(name),
    )
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const found: Array<{ name: string; path: string }> = [];
  for (const name of names) {
    if (found.length >= MAX_SCREENSHOTS) break;
    const path = join(dir, name);
    const info = await lstat(path).catch(() => undefined);
    if (
      !info?.isFile() ||
      info.size === 0 ||
      info.size > MAX_SCREENSHOT_BYTES
    ) {
      continue;
    }
    found.push({ name, path });
  }
  return found;
};

/**
 * What the card says when the guard stopped a run: what it tried, the
 * rule, why, and what a person can do. It ends with a `Question:` line, so
 * the run's work is kept and a reply carries it on, like any question.
 */
export const stoppedSummary = (stop: GuardStop): string =>
  [
    `I stopped: Kado's guard refused ${stop.action.tool}${stop.action.target ? ` (${stop.action.target})` : ""}.`,
    "",
    `Question: Kado's guard refused ${stop.action.tool}${stop.action.target ? ` (${stop.action.target})` : ""} under its ${stop.rule} rule: ${stop.reason} ${stop.remedy ?? ""} My work so far is saved; reply here to carry on.`
      .replace(/\s+/g, " ")
      .trim(),
  ].join("\n");

const outcomeKind = (status: RunResult["status"], changed: boolean) => {
  switch (status) {
    case "completed":
      return changed ? "changes" : "no_changes";
    case "failed":
      return "agent_failed";
    default:
      return status;
  }
};

/**
 * Polls its installation, runs claimed assignments through an agent adapter in
 * an isolated worktree, and reports results with the commits it made.
 */
export class Worker {
  private readonly client: CoordinatorClient;
  private readonly journal: Journal;
  /** The worker's own copies of a laptop's clones, by repository. */
  private readonly localClones = new Map<string, Promise<string>>();
  private readonly log: NonNullable<WorkerOptions["log"]>;
  private stopped = false;
  private wake?: () => void;
  private interrupted = false;
  private current?: Promise<RunOnceResult>;
  private activeController?: AbortController;
  /** The coordinator said this machine is a pool member. */
  private member = false;
  private localStatus?: { status: LocalModelStatus; at: number };
  private containerStatus?: { status: ContainerStatus; at: number };
  private lastAvailability?: string;

  public constructor(private readonly options: WorkerOptions) {
    const envDecoyKey = decoyKeyFromEnv(process.env);
    if (envDecoyKey) setDecoyKey(envDecoyKey);
    this.client = new CoordinatorClient(
      options.config.coordinatorUrl,
      options.config.token,
    );
    this.journal = new Journal(options.stateDir ?? options.home);
    this.log = options.log ?? (() => undefined);
    this.maxTier();
    const adapterCheck = validateWorkerAdapters(
      options.config,
      options.registry.list(),
    );
    if (!adapterCheck.ok) {
      throw new Error(
        `Invalid adapter configuration: ${adapterCheck.problems.join("; ")}`,
      );
    }
  }

  public async profiles(): Promise<Array<AgentProfile>> {
    const discovered = await this.options.registry.discoverAll();

    return discovered
      .filter((d) => d.discovery.installed)
      .map((d) => {
        const capabilities: Array<string> = [];

        if (d.adapter.capabilities.coding) {
          capabilities.push("coding");
        }

        // QA runs need a browser; only adapters that drive one get them.
        if (d.adapter.capabilities.qa) {
          capabilities.push("qa");
        }

        if (d.adapter.capabilities.centralHooks) {
          capabilities.push("centralHooks");
        }

        return {
          id: d.adapter.id,
          agent: d.adapter.id,
          version: d.discovery.version,
          capabilities,
        };
      });
  }

  /**
   * Poll until stopped, backing off while idle or while the coordinator is
   * unreachable.
   */
  public async run(): Promise<void> {
    await this.reconcilePending();
    let failures = 0;
    let busyAt = Date.now();
    // Work that finished but couldn't be reported: tried again while idle,
    // not only at the next start.
    let unreportedSince: number | undefined;
    let reconciledAt = Date.now();
    while (!this.stopped) {
      let delay = 0;
      try {
        const unfinished = (await this.journal.unfinished()).length;
        if (!unfinished) {
          unreportedSince = undefined;
        } else {
          unreportedSince ??= Date.now();
          if (Date.now() - reconciledAt >= RECONCILE_EVERY_MS) {
            reconciledAt = Date.now();
            await this.reconcilePending().catch((error: unknown) =>
              this.log("reporting earlier work failed", {
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        }
        const result = await this.runOnce();
        failures = 0;
        if (result.kind === "idle") {
          delay = result.retryAfterMs;
          const idleFor = Date.now() - busyAt;
          // Unreported work keeps the machine up for a while; after that it
          // waits in the journal for the next start, which reports it.
          const unreported =
            (await this.journal.unfinished()).length > 0 &&
            Date.now() - (unreportedSince ?? Date.now()) < UNREPORTED_HOLD_MS;
          if (
            this.options.idleExitMs !== undefined &&
            idleFor >= this.options.idleExitMs &&
            !unreported
          ) {
            this.log("idle; stopping", { idleForMs: idleFor });
            break;
          }
        } else {
          busyAt = Date.now();
        }
      } catch (error) {
        failures++;
        delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures, 6));
        this.log("poll failed", {
          error: error instanceof Error ? error.message : String(error),
          retryInMs: delay,
        });
      }
      if (delay > 0 && !this.stopped) {
        const jitter = Math.floor(Math.random() * Math.min(1000, delay / 4));
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay + jitter);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }

  public stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  /**
   * Stop claiming, give the current operation `graceMs` to finish and report,
   * then stop the agent, save its work in progress, and hand the assignment
   * back so it is requeued at once. A claim still in flight is handed back
   * without starting. Resolves when the whole handoff is done.
   */
  public async drain(graceMs: number): Promise<void> {
    this.stop();
    const current = this.current;
    if (!current) return;
    const settled = current.then(
      () => true,
      () => true,
    );
    const finishedInTime = await Promise.race([
      settled,
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    if (finishedInTime) return;
    this.log("draining: handing back the current assignment");
    this.interrupted = true;
    this.activeController?.abort();
    await settled;
  }

  /**
   * Settle every attempt the journal shows as unfinished, oldest first:
   * report results that finished locally, and give back work that did not.
   */
  public async reconcilePending(): Promise<Array<RunOnceResult>> {
    const results: Array<RunOnceResult> = [];
    for (const key of await this.journal.unfinished()) {
      const records = await this.journal.read(key);
      const claimed = records.find((r) => r.step === "claimed");
      if (!claimed || claimed.step !== "claimed") {
        await this.journal.remove(key);
        continue;
      }
      results.push(
        await this.reconcile(claimed.assignment, claimed.lease, records),
      );
    }
    return results;
  }

  public async runOnce(): Promise<RunOnceResult> {
    if (this.current) throw new Error("an assignment is already running");
    const operation = this.claimAndRun();
    this.current = operation;
    try {
      return await operation;
    } finally {
      this.current = undefined;
      this.activeController = undefined;
      this.interrupted = false;
    }
  }

  /** The accelerator lock this machine shares with other jobs, if it uses one. */
  private acceleratorLock(): string | undefined {
    const { config } = this.options;
    if (config.kind === "cloud" || config.accelerator === false) {
      return undefined;
    }
    if (!localModelOf(config)) return undefined;
    return config.accelerator?.lock ?? defaultAcceleratorLock();
  }

  /**
   * Whether this machine takes work now: not while paused by hand, while
   * a watched lock is held, or while another job holds the accelerator.
   * Its local model server is checked on the first call and every few
   * minutes after. Cloud workers are never paused.
   */
  public async availability(): Promise<Availability> {
    const { config } = this.options;
    if (config.kind === "cloud") return { paused: false };
    let localModel: LocalModelStatus | undefined;
    const local = localModelOf(config);
    if (local) {
      const at = Date.now();
      const due = this.localStatus
        ? at - this.localStatus.at >=
          (this.localStatus.status.available
            ? LOCAL_CHECK_MS
            : LOCAL_RECHECK_MS)
        : true;
      if (due) {
        this.localStatus = {
          status: await checkLocalModel(
            local.agent,
            local.model,
            this.options.fetch,
          ),
          at,
        };
      }
      localModel = this.localStatus!.status;
    }
    // A pool member runs every task in a container: the runtime is checked
    // like the model server and said in each claim, once the machine knows
    // it's a member or its config sets up containers. Without one a member
    // takes nothing.
    let container: ContainerStatus | undefined;
    const runtime = this.containerRuntime();
    // A laptop's worker inside Kado's image: that's its container.
    if (this.options.sandbox) {
      container = {
        available: true,
        runtime: "kado-worker image",
        detail: "the worker runs in Kado's image; agents run as their own user",
      };
    } else if (runtime && (this.member || config.container)) {
      const at = Date.now();
      const due = this.containerStatus
        ? at - this.containerStatus.at >=
          (this.containerStatus.status.available
            ? LOCAL_CHECK_MS
            : LOCAL_RECHECK_MS)
        : true;
      if (due) {
        this.containerStatus = {
          status: await (this.options.checkContainer ?? checkContainer)(
            runtime,
          ),
          at,
        };
      }
      container = this.containerStatus!.status;
    }
    const paused = await this.pausedFor();
    return {
      paused: Boolean(paused),
      ...(paused ? { reason: paused } : {}),
      ...(localModel ? { localModel } : {}),
      ...(container ? { container } : {}),
    };
  }

  private get commitAuthor() {
    return this.options.config.commitAuthor ?? DEFAULT_AUTHOR;
  }

  /** Where clones, worktrees and scratch live. */
  private get workDir(): string {
    return this.options.workDir ?? this.options.home;
  }

  /**
   * The worker's own folders, which no tool call of the agent's may read:
   * its config and journal, unless the work folder sits inside them (a
   * laptop without Kado's image keeps both in one place).
   */
  private protectedPaths(): Array<string> {
    const inside = (dir: string) =>
      this.workDir === dir || this.workDir.startsWith(`${dir}/`);
    return [
      this.options.home,
      this.options.stateDir ?? "",
      this.options.sandbox?.browser?.home ?? "",
      this.options.sandbox?.browser?.secretsDir ?? "",
      // The run's logins file, by name wherever a command or a search names it.
      "qa-secrets.env",
    ].filter((dir) => dir && !inside(dir));
  }

  /**
   * The organization's inline skill bundles for this run. References are
   * left out: the worker never fetches a bundle from the network.
   */
  private async fetchOrgSkills(
    assignmentId: string,
  ): Promise<ReadonlyArray<SkillBundle>> {
    const { skills } = await this.client.skills(assignmentId);

    return skills.filter((skill) => skill.source.kind === "inline");
  }

  /**
   * With the agent as its own user, the folders that hold its folders are
   * the worker's alone to change: the agent can enter them and write in
   * its own worktree and scratch, but can't swap a clone, a worktree or a
   * scratch folder for a link to somewhere only the worker can read, which
   * the worker would then commit, upload or post. setgid keeps new files
   * in the shared group.
   */
  private async fenceWorkDir(): Promise<void> {
    if (!this.options.sandbox) return;
    for (const dir of [
      this.workDir,
      ...["repos", "runs", "worktrees", "workspaces", "scratch", "bin"].map(
        (d) => join(this.workDir, d),
      ),
    ]) {
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o2750);
    }
  }

  /**
   * Before the agent runs: each clone's folders, up from the work folder,
   * and its git folder, so the agent can't change what the worker's own
   * git runs; and the project folder that holds several worktrees.
   */
  private async fenceWorkspace(
    workspaces: ReadonlyArray<Workspace>,
    projectDir: string | undefined,
  ): Promise<void> {
    if (!this.options.sandbox) return;
    const within = (path: string, root: string) => path.startsWith(`${root}/`);
    const upTo = async (from: string, root: string) => {
      for (let dir = from; within(dir, root); dir = dirname(dir)) {
        await chmod(dir, 0o2750).catch(() => undefined);
      }
    };
    for (const w of workspaces) {
      // Inside Kado's image every clone is the worker's own (a laptop's are
      // copied in, see localClone); one outside the work folder is skipped.
      if (!within(w.repoPath, this.workDir)) continue;
      await upTo(w.repoPath, this.workDir);
      // The agent may commit, merge and stash in its own worktree.
      await lockGitDir(w.repoPath, [w.workdir]);
      // The agent owns its files, so tools that chmod them (projen) work.
      if (within(w.workdir, this.workDir)) {
        await ownWorkdir(w.workdir).catch((error: unknown) =>
          this.log("couldn't hand the worktree to the agent", {
            workdir: w.workdir,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      if (projectDir) await upTo(dirname(w.workdir), dirname(projectDir));
    }
  }

  /**
   * Stops every process of the agent's user, logging when some are left.
   */
  private async reapAgent(assignmentId: string, when: string): Promise<void> {
    if (!this.options.sandbox) return;
    const clear = await reapSandbox(this.options.sandbox);
    if (!clear) {
      this.log("agent processes may still be running", { assignmentId, when });
    }
    if (this.options.sandbox.browser) {
      const browserClear = await reapSandbox(this.options.sandbox.browser);
      if (!browserClear) {
        this.log("browser processes may still be running", {
          assignmentId,
          when,
          user: this.options.sandbox.browser.user,
        });
      }
    }
  }

  /**
   * With the agent as its own user, each run gets a clone of its own that
   * borrows the shared clone's objects, so nothing the agent writes lands
   * where later runs read.
   */
  private runClones(): { runsRoot: string } | Record<string, never> {
    return this.options.sandbox ? { runsRoot: join(this.workDir, "runs") } : {};
  }

  /**
   * A laptop's own clone of a repository, as this run uses it. Inside
   * Kado's image the person's clone is mounted read-only and copied into
   * a clone of the worker's own, fenced like a cloud clone; elsewhere it's
   * used as it is.
   */
  private async localClone(path: string, repository: string): Promise<string> {
    if (!this.options.sandbox) return path;
    // One fetch at a time into each copy: concurrent runs share it.
    const before = this.localClones.get(repository) ?? Promise.resolve("");
    const next = before
      .catch(() => "")
      .then(() =>
        mirrorLocalClone({
          hostPath: path,
          root: join(this.workDir, "repos", "_local"),
          name: repository,
        }),
      );
    this.localClones.set(repository, next);
    return next;
  }

  /**
   * The container runtime's command, unless the config turns containers
   * off. Never inside Kado's own image (a sandbox): that is the container.
   */
  private containerRuntime(): string | undefined {
    const { config } = this.options;
    if (
      config.kind === "cloud" ||
      config.container === false ||
      this.options.sandbox
    ) {
      return undefined;
    }
    return config.container?.runtime ?? "docker";
  }

  /**
   * How this run's agent goes in a container: a pool member's always, in
   * the role's image or its default, with the run's folders mounted.
   */
  private async containerFor(
    assignment: AssignmentSpec,
    folders: ReadonlyArray<string>,
  ): Promise<ContainerRun | undefined> {
    const runtime = this.containerRuntime();
    if (!this.member || !runtime) return undefined;
    const { config } = this.options;
    const home = this.workDir;
    const config1 = config.container || undefined;
    const binDir = join(home, "bin");
    const mounts = [
      ...folders,
      join(home, "repos"),
      join(home, "worktrees"),
      join(home, "workspaces"),
    ];
    const readOnlyMounts = [binDir];
    for (const m of [...mounts, ...readOnlyMounts]) {
      await mkdir(m, { recursive: true });
    }
    return {
      bin: runtime,
      image: assignment.role?.image ?? config1?.image ?? DEFAULT_LOCAL_IMAGE,
      mounts,
      readOnlyMounts,
      ...(process.getuid && process.getgid
        ? { user: `${process.getuid()}:${process.getgid()}` }
        : {}),
    };
  }

  /** Why the machine is paused, if it is. */
  private async pausedFor(): Promise<string | undefined> {
    const manual = await readPaused(this.options.home);
    if (manual) {
      return `paused by hand${manual.reason ? `: ${manual.reason}` : ""}`;
    }
    for (const file of this.options.config.pause?.whileLocked ?? []) {
      const state = await probeLock(file);
      if (state.held) return `${file} held by ${state.owner ?? "another job"}`;
    }
    const lock = this.acceleratorLock();
    if (lock) {
      const state = await probeLock(lock);
      if (state.held) {
        return `accelerator held by ${state.owner ?? "another job"}`;
      }
    }
    return undefined;
  }

  private async claimAndRun(): Promise<RunOnceResult> {
    const profiles = await this.profiles();
    const available = await this.availability();
    // Said once when it changes, not on every poll.
    const said = JSON.stringify(available);
    if (said !== this.lastAvailability) {
      this.lastAvailability = said;
      if (available.paused || available.localModel || available.container) {
        this.log(available.paused ? "paused" : "available", {
          ...(available.reason ? { reason: available.reason } : {}),
          ...(available.localModel ? { localModel: available.localModel } : {}),
          ...(available.container ? { container: available.container } : {}),
        });
      }
    }
    const workerCapabilities = [...(this.options.config.capabilities ?? [])];

    const claim = await this.client.claim({
      capabilities: workerCapabilities,
      profiles,
      // A cloud worker, or a pool member, can open any repository the
      // coordinator checks out for it; a laptop only offers its clones.
      repositories: Object.keys(this.options.config.repositories),
      anyRepository: this.options.config.kind === "cloud" || this.member,
      conversationsFor: [...(this.options.config.conversationsFor ?? [])],
      ...(available.paused
        ? { paused: true, pausedReason: available.reason }
        : {}),
      ...(available.localModel ? { localModel: available.localModel } : {}),
      ...(available.container ? { container: available.container } : {}),
      ...(this.options.config.tooling?.length
        ? { tooling: [...this.options.config.tooling] }
        : {}),
      ...(this.options.config.image
        ? { image: this.options.config.image }
        : {}),
      ...(this.options.config.offers?.length
        ? { offers: [...this.options.config.offers] }
        : {}),
    });
    this.member = Boolean(claim.member);
    if (!claim.assignment || !claim.lease) {
      return { kind: "idle", retryAfterMs: claim.retryAfterMs };
    }
    const { assignment, lease } = claim;
    const key = keyOf(assignment, lease);
    await this.step(key, { step: "claimed", assignment, lease });

    // Shutdown began while the claim was in flight, the machine is paused
    // and an older coordinator handed it work anyway, or a pool member has
    // no container runtime to run it in: give it back unstarted.
    const noContainer =
      this.member &&
      Boolean(this.containerRuntime()) &&
      !available.container?.available;
    if (this.stopped || available.paused || noContainer) {
      await this.step(key, {
        step: "interrupted",
        reason: this.stopped
          ? "worker shutting down before the assignment started"
          : available.paused
            ? `worker paused (${available.reason ?? "paused"})`
            : `no container runtime (${available.container?.detail ?? "not checked yet"})`,
      });
      return this.reconcile(assignment, lease, await this.journal.read(key));
    }

    // A run on the local model holds the accelerator throughout, taken on
    // the host even when the agent runs in a container, so other jobs wait
    // for it as it waits for them.
    let held: HeldLock | undefined;
    const lock =
      assignment.role?.agent === LOCAL_AGENT
        ? this.acceleratorLock()
        : undefined;
    if (lock) {
      held = await holdLock(lock, {
        owner: "kado-worker",
        assignmentId: assignment.assignmentId,
        pid: process.pid,
      });
      if (!held) {
        await this.step(key, {
          step: "interrupted",
          reason: "the accelerator was taken before the run started",
        });
        return this.reconcile(assignment, lease, await this.journal.read(key));
      }
    }
    try {
      return await this.runClaimed(claim, assignment, lease, profiles);
    } finally {
      await held?.release();
    }
  }

  private async runClaimed(
    claim: Awaited<ReturnType<CoordinatorClient["claim"]>>,
    assignment: AssignmentSpec,
    lease: Lease,
    profiles: Array<AgentProfile>,
  ): Promise<RunOnceResult> {
    const key = keyOf(assignment, lease);

    const controller = new AbortController();
    this.activeController = controller;
    const started = Date.now();
    this.log("claimed", {
      assignmentId: assignment.assignmentId,
      attemptId: lease.attemptId,
      repository: assignment.repository ?? null,
    });
    // A machine that dies mid-run leaves only its logs: a line a minute with
    // its free memory (cgroup limit when in a container) shows whether it ran out.
    const pulse = setInterval(() => {
      const mem = containerMemory();
      this.log("running", {
        assignmentId: assignment.assignmentId,
        minutes: Math.round((Date.now() - started) / 60_000),
        freeMemoryMb: mem.freeMb,
        totalMemoryMb: mem.totalMb,
      });
    }, PULSE_MS);
    pulse.unref?.();
    try {
      const result = await this.execute(
        assignment,
        lease,
        profiles,
        controller,
        claim.checkout,
        claim.notesToken,
        claim.checkouts,
      );
      this.log("finished", {
        assignmentId: assignment.assignmentId,
        kind: result.kind,
        minutes: Math.round((Date.now() - started) / 60_000),
      });
      return result;
    } catch (error) {
      if (!(error instanceof Interrupted)) {
        this.log("run failed", {
          assignmentId: assignment.assignmentId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      return await this.reconcile(
        assignment,
        lease,
        await this.journal.read(key),
      );
    } finally {
      clearInterval(pulse);
    }
  }

  private async step(key: AttemptKey, entry: JournalEntry) {
    await this.journal.append(key, entry);
    await this.options.afterStep?.(entry.step);
  }

  /**
   * Commit whatever the agent has done so far and keep it with the journal,
   * then record the interruption. Thrown afterwards so the run hands back.
   */
  private async interrupt(
    key: AttemptKey,
    assignment: AssignmentSpec,
    workspace: Workspace,
    others: ReadonlyArray<{ repository: string; workspace: Workspace }> = [],
    why: "shutdown" | "time_limit" = "shutdown",
  ): Promise<never> {
    const message = `Work in progress: ${assignment.title}\n\nKado task ${assignment.taskId}, attempt ${key.attemptId}, ${why === "time_limit" ? "reached its time limit" : "interrupted"} before it finished`;
    let partial:
      { headSha: string; branch: string; baseSha: string } | undefined;
    try {
      const headSha = await commitChanges(
        workspace,
        message,
        this.options.config.commitAuthor ?? DEFAULT_AUTHOR,
      );
      if (headSha) {
        await createBundle(workspace, this.journal.partialBundlePath(key));
        await writeFile(
          this.journal.partialChangesPath(key),
          JSON.stringify({
            message,
            files: await collectChanges(workspace, headSha),
          }),
        );
        partial = {
          headSha,
          branch: workspace.branch,
          baseSha: workspace.baseSha,
        };
      }
    } catch (error) {
      this.log("could not save work in progress", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // The workspace's other repositories' work in progress, kept the same way.
    const partialOthers = [];
    for (const other of others) {
      try {
        const headSha = await commitChanges(
          other.workspace,
          message,
          this.options.config.commitAuthor ?? DEFAULT_AUTHOR,
        );
        if (!headSha) continue;
        const slug = other.repository.replace(/[^\w.-]/g, "_");
        const bundlePath = `${this.journal.partialBundlePath(key)}.${slug}`;
        const changesPath = `${this.journal.partialChangesPath(key)}.${slug}`;
        await createBundle(other.workspace, bundlePath);
        await writeFile(
          changesPath,
          JSON.stringify({
            message,
            files: await collectChanges(other.workspace, headSha),
          }),
        );
        partialOthers.push({
          repository: other.repository,
          headSha,
          branch: other.workspace.branch,
          baseSha: other.workspace.baseSha,
          bundlePath,
          changesPath,
        });
      } catch (error) {
        this.log("could not save work in progress", {
          repository: other.repository,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await this.step(key, {
      step: "interrupted",
      reason:
        why === "time_limit"
          ? "reached its time limit"
          : "worker shutting down",
      handback: why,
      partial,
      ...(partialOthers.length ? { partialOthers } : {}),
    });
    throw new Interrupted("worker shutting down");
  }

  private chooseAdapter(
    assignment: AssignmentSpec,
    profiles: ReadonlyArray<AgentProfile>,
  ): AgentAdapter | undefined {
    // A local run goes on the local model's agent.
    if (assignment.role?.agent === LOCAL_AGENT) {
      const local = localModelOf(this.options.config);
      return local ? this.options.registry.get(local.agent) : undefined;
    }
    // The agent the coordinator picked for the role, when this machine has
    // it and nobody named another.
    const picked = assignment.role?.agent;
    if (
      picked &&
      !assignment.agentProfile &&
      assignment.kind !== "qa" &&
      !usesBrowser(assignment, Boolean(this.options.guard)) &&
      profiles.some((p) => p.agent === picked)
    ) {
      return this.options.registry.get(picked);
    }
    const needs =
      assignment.kind === "qa" ||
      usesBrowser(assignment, Boolean(this.options.guard))
        ? "qa"
        : "coding";
    const profile = assignment.agentProfile
      ? profiles.find(
          (p) =>
            (p.id === assignment.agentProfile ||
              p.agent === assignment.agentProfile) &&
            (needs !== "qa" || p.capabilities.includes("qa")),
        )
      : profiles.find((p) => p.capabilities.includes(needs));
    return profile ? this.options.registry.get(profile.agent) : undefined;
  }

  private async execute(
    assignment: AssignmentSpec,
    lease: Lease,
    profiles: ReadonlyArray<AgentProfile>,
    controller: AbortController,
    checkout?: Checkout,
    notesToken?: string,
    checkouts?: ReadonlyArray<Checkout & { repository: string }>,
  ): Promise<RunOnceResult> {
    const id = assignment.assignmentId;
    const key = keyOf(assignment, lease);
    const repository = assignment.repository;
    const ref: LeaseRef = {
      attemptId: lease.attemptId,
      generation: lease.generation,
    };
    if (!repository) {
      return await this.refuseWithoutRepository(assignment, lease, key, ref);
    }

    const repo = this.options.config.repositories[repository];
    const adapter = this.chooseAdapter(assignment, profiles);
    // A repository task always has a base; the protocol leaves it out for
    // work with no repository, which was refused above.
    const baseRef = assignment.baseRef ?? "HEAD";
    let source: { path: string; baseRef: string } | undefined = repo?.path
      ? { path: repo.path, baseRef }
      : undefined;

    try {
      await this.client.start(
        id,
        ref,
        isAdapterGuarded(adapter, Boolean(this.options.guard)),
      );
    } catch (error) {
      if (error instanceof ApiError && error.staleOwner) {
        await this.step(key, { step: "lost_lease", reason: error.message });
        return this.reconcile(assignment, lease, await this.journal.read(key));
      }
      throw error;
    }
    await this.step(key, { step: "started" });

    let lostLease: string | undefined;
    let unanswered: string | undefined;
    const answers: { value?: string } = {};
    const events = new EventBuffer(this.client, id, ref);
    // A QA run's logins: values only in the agent's environment, and taken
    // out of anything it reports. Fetched inside the SetupFailed try block
    // below so a fetch failure refuses the run cleanly without leaking leases.
    let secrets: Array<{ name: string; fields: Record<string, string> }> = [];
    let hidden: Array<string> = [];
    // Decoys: values shaped like credentials that nothing in the run ever
    // uses, beside a QA run's logins and in the agent's environment. One
    // turning up in anything the run sends stops it and sets off the
    // alarm. Only where the guard watches the agent's tools.
    const decoys = this.options.guard ? makeDecoys() : undefined;
    events.hide([...(decoys?.values ?? [])]);
    // A refusal by the guard (here or in the coordinator) stops the agent
    // at once; the run then reports needs_permission with its work kept.
    let denial: GuardStop | undefined;
    const agentStop = new AbortController();
    if (controller.signal.aborted) {
      agentStop.abort();
    } else {
      controller.signal.addEventListener("abort", () => agentStop.abort(), {
        once: true,
      });
    }
    // Members' messages from the coordinator, handed to the agent at its
    // next tool call. Each id is delivered once.
    const steered = new Set<string>();
    const unsent: Array<Steering> = [];
    const delivered: Array<string> = [];
    const takeSteering = () => {
      const now = unsent.splice(0);
      for (const m of now) {
        delivered.push(m.id);
        events.push("steering.delivered", {
          id: m.id,
          author: m.author,
          body: m.body,
        });
      }
      return now;
    };
    const stopFor = (stop: GuardStop) => {
      if (denial) return;
      denial = stop;
      if (stop.rule === "decoy") {
        // Always an alarm: something read a planted value and tried to
        // send it.
        this.log("kado.decoy_hit", {
          level: "error",
          assignmentId: id,
          tool: stop.action.tool,
          target: stop.action.target,
        });
      }
      events.push("guard.stop", {
        tool: stop.action.tool,
        target: stop.action.target,
        rule: stop.rule,
        reason: stop.reason,
        ...(stop.host ? { host: stop.host } : {}),
      });
      agentStop.abort();
    };
    const heartbeat = this.startHeartbeat(
      id,
      ref,
      lease.expiresAt,
      controller,
      (reason) => {
        lostLease = reason;
      },
      (answer) => {
        answers.value = answer;
      },
      stopFor,
      (messages) => {
        for (const m of messages) {
          if (steered.has(m.id)) continue;
          steered.add(m.id);
          unsent.push(m);
        }
      },
    );
    // At the time limit the run hands back like a shutdown: its work so far
    // is kept, and the next run carries on from it.
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      this.interrupted = true;
      controller.abort();
    }, this.options.config.maxRunMs ?? DEFAULT_MAX_RUN_MS);

    let workspace: Workspace | undefined;
    // The workspace's other repositories, each in its own worktree beside
    // the task's, and the folder that holds them all.
    const others: Array<{ repository: string; workspace: Workspace }> = [];
    let projectDir: string | undefined;
    let skillsMaterialized = false;
    let result: Omit<ResultRequest, "commits">;
    let bundle: { path: string; headSha: string } | undefined;
    await this.fenceWorkDir();
    // Nothing an earlier run left in the agent's home reaches this one,
    // and nothing it left running sees this run's token, files or logins.
    if (this.options.sandbox) {
      await this.reapAgent(id, "run start");
      await resetAgentHome({
        sandbox: this.options.sandbox,
        ...(this.options.agentSkeleton
          ? { skeleton: this.options.agentSkeleton }
          : {}),
      });
    }
    const env = await this.notesEnv(notesToken);
    const scratch = join(this.workDir, "scratch", lease.attemptId);
    // The run's way to the model: a URL on this machine's model proxy that
    // stops working when the run ends. The agent holds no key, and the
    // grant forwards only the models this run may use.
    const grant: ModelGrant | undefined = adapter
      ? this.options.modelProxy?.open(
          lease.attemptId,
          this.runModels(assignment, adapter.id),
          { owner: repository.split("/")[0] },
        )
      : undefined;
    const access = {
      ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
      ...(this.options.modelProxy
        ? { modelCredentials: "proxy" as const }
        : {}),
    };
    // What every agent run of this attempt cost, together: a retry on the
    // default model and an answered question are runs too.
    let guardGrant: GuardGrant | undefined;
    let guardGrantServer: GuardServer | undefined;
    let ownedGuard: GuardServer | undefined;
    let ownedGuardHost: string | undefined;
    let stopQaBrowser: (() => Promise<void>) | undefined;
    let qaSecretsDir: string | undefined;
    let qaScreenshotsDir: string | undefined;
    const ensureGuardServer = async (
      inContainer: boolean,
    ): Promise<GuardServer> => {
      if (
        this.options.guard &&
        (!inContainer || this.options.guard.boundHost === "0.0.0.0")
      ) {
        return this.options.guard;
      }
      const desiredHost = inContainer ? "0.0.0.0" : "127.0.0.1";
      if (ownedGuard && ownedGuardHost !== desiredHost) {
        guardGrant?.close();
        guardGrant = undefined;
        guardGrantServer = undefined;
        await ownedGuard.close().catch(() => undefined);
        ownedGuard = undefined;
        ownedGuardHost = undefined;
      }
      if (!ownedGuard) {
        ownedGuard = new GuardServer(
          (message, data) => {
            if (!data) {
              this.log(message);
              return;
            }
            const safe: Record<string, JsonValue> = {};
            for (const [k, v] of Object.entries(data)) {
              const parsed = JsonValue.safeParse(v);
              if (parsed.success) safe[k] = parsed.data;
            }
            this.log(message, safe);
          },
          { host: desiredHost },
        );
        await ownedGuard.start();
        ownedGuardHost = desiredHost;
      }
      return ownedGuard;
    };
    // The guard for this run's agent: its rules, the coordinator's reviewer
    // for what leaves the task, and the hook command the agent runs first.
    const openGuardGrant = (
      denied: ReadonlyArray<string>,
      server: GuardServer,
    ) => {
      return server.open(
        runGuard({
          kind: assignment.kind,
          browser: usesBrowser(assignment, Boolean(server)),
          denied,
          egress: assignment.guard?.egress,
          qaOrigins: assignment.guard?.qaOrigins,
          secrets: hidden,
          ...(decoys ? { decoys: decoys.values, decoyEnv: [DECOY_ENV] } : {}),
          protectedPaths: this.protectedPaths(),
          ...(this.options.product ? { product: this.options.product } : {}),
          ...(assignment.role ? { role: assignment.role.name } : {}),
          ...(this.options.egressEnforce !== undefined
            ? { enforceEgress: this.options.egressEnforce }
            : {}),
        }),
        {
          review: (call) => this.client.review(id, { ...ref, ...call }),
          onDecision: (event) => {
            events.push("guard.decision", { ...event });
            // One line per decision, for the guard alarms.
            this.log("kado.guard", {
              decision: event.verdict,
              rule: event.rule,
              tool: event.tool,
              assignmentId: id,
            });
          },
          onDeny: stopFor,
          steering: takeSteering,
        },
      );
    };
    const guardHook = async (
      agent: AgentAdapter,
      denied: ReadonlyArray<string>,
      inContainer = false,
    ): Promise<{ guardHook: string } | Record<string, never>> => {
      if (!this.options.guard || !agent.capabilities.guardHooks) return {};
      const server = await ensureGuardServer(inContainer);
      guardGrant?.close();
      guardGrant = openGuardGrant(denied, server);
      guardGrantServer = server;
      const script = await writeGuardHook(join(this.workDir, "bin"));
      const hookUrl = inContainer
        ? forContainerUrl(guardGrant.url)
        : guardGrant.url;
      return {
        guardHook: guardHookCommand(
          script,
          hookUrl,
          inContainer ? "node" : process.execPath,
        ),
      };
    };
    const setupCentralHooks = async (
      agent: AgentAdapter,
      denied: ReadonlyArray<string>,
      targetWorkdir: string,
      hookOpts?: {
        readonly inContainer?: boolean;
        readonly screenshotsDir?: string;
        readonly attachmentsDir?: string;
      },
    ): Promise<{
      hookEngine?: HookEngine;
      hookEndpointProps?: {
        hookEndpoint: Awaited<ReturnType<typeof writeCentralHookShims>>;
      };
    }> => {
      const needsPolicyHooks = Boolean(
        assignment.agentLoop || assignment.hooks,
      );
      const needsGuardCentralHooks = Boolean(
        this.options.guard &&
        !agent.capabilities.guardHooks &&
        agent.capabilities.centralHooks,
      );
      if (!needsPolicyHooks && !needsGuardCentralHooks) return {};
      if (needsPolicyHooks && !agent.capabilities.centralHooks) {
        throw new SetupFailed(
          `${agent.id} does not support centralHooks required by this assignment's GFL loop/hooks`,
        );
      }
      const inContainer = Boolean(hookOpts?.inContainer);
      const server = await ensureGuardServer(inContainer);
      if (!guardGrant || guardGrantServer !== server) {
        guardGrant?.close();
        guardGrant = openGuardGrant(denied, server);
        guardGrantServer = server;
      }
      const activeGrant = guardGrant;
      const hookEngine = new HookEngine(
        assignment.hooks,
        targetWorkdir,
        {
          securityCheck: (call) => server.decideForGrant(activeGrant, call),
          postToolCheck: (call, response) =>
            server.afterForGrant(activeGrant, call, response),
          onEvent: (type, data) => events.push(type, data),
          onStopAttempt: (reason) => {
            stopFor({
              verdict: "deny",
              rule: "central-hook",
              reason,
              action: { tool: "central-hook", target: "" },
            });
          },
        },
        {
          readOnlyTools: this.options.product
            ? readToolsOf(this.options.product)
            : [],
          verifyCommandPatterns: SWE_VERIFY_COMMAND_PATTERNS,
          screenshotsDir: hookOpts?.screenshotsDir,
          attachmentsDir: hookOpts?.attachmentsDir,
        },
      );
      server.attachHookEngine(activeGrant, hookEngine);
      const baseUrl = server.baseUrlOf(activeGrant);
      const endpoint = await writeCentralHookShims(
        join(this.workDir, "bin"),
        inContainer ? forContainerUrl(baseUrl) : baseUrl,
        inContainer ? { runtime: "node" } : undefined,
      );
      return { hookEngine, hookEndpointProps: { hookEndpoint: endpoint } };
    };
    let usage: Usage | undefined;
    const onUsage = (delta?: Usage) => {
      usage = addUsage(usage, delta);
    };
    const runRawAgent = async (agent: AgentAdapter, context: RunContext) => {
      const run = await agent.run(context);
      if (
        run.status === "failed" &&
        /\bSIGKILL\b|\bexited with 137\b/.test(run.summary)
      ) {
        this.log("agent sigkill", {
          assignmentId: assignment.assignmentId,
          agent: agent.id,
          ...(await sigkillDiagnostics()),
        });
      }
      return run;
    };
    const withUsage = () => (usage ? { usage } : {});
    const makeAttemptDeps = (
      agent: AgentAdapter,
      hookEngine: HookEngine | undefined,
      state: AttemptState,
    ): ManagedAttemptDeps => ({
      assignment,
      adapter: agent,
      hookEngine,
      runRawAgent,
      onPhaseEvent: (type, data) => events.push(type, data),
      onUsage,
      onDecoy: stopFor,
      isDenied: () => Boolean(denial),
      resolveModelForSize: (size) =>
        this.modelForSize(assignment, agent.id, size),
      secrets: hidden,
      decoys: decoys?.values,
      state,
    });
    const sanitizeLoopReceipts = (
      receipts: ReadonlyArray<PhaseEvidenceReceipt> | undefined,
    ) => {
      if (!receipts?.length) {
        return undefined;
      }

      const san = sanitizePhaseReceipts(receipts, {
        secrets: hidden,
        decoys: decoys?.values,
      });

      if (san.decoyHit) {
        stopFor(decoyReportStop("phase receipt"));
      }

      return san.receipts;
    };
    const settingUp = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof Interrupted || controller.signal.aborted) {
          throw error;
        }
        throw new SetupFailed(
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    try {
      secrets = await this.qaSecrets(assignment);
      hidden = secretValues(secrets);
      events.hide([...hidden, ...(decoys?.values ?? [])]);
      const local =
        assignment.role?.agent === LOCAL_AGENT
          ? localModelOf(this.options.config)
          : undefined;
      const model = this.modelFor(assignment, adapter?.id);
      const runModel = model ?? assignment.role?.model;
      // A local model server needs no key; the agent talks to it directly.
      const modelEnv =
        grant && adapter && !local ? grant.env(adapter.id, runModel) : {};
      const provenanceBase = {
        workerId: this.options.config.workerId,
        workerVersion: WORKER_VERSION,
        ...(assignment.role ? { role: assignment.role.name } : {}),
        ...(local
          ? { model: local.model.model }
          : assignment.role?.model
            ? { model: assignment.role.model }
            : {}),
      };
      // Compaction and conversation turns have nothing to check out.
      const noCheckout =
        assignment.kind === "compact" || assignment.kind === "converse";
      // Behind the model proxy the agent holds no key, so a provider the
      // proxy can't carry would only fail to authenticate halfway. Say so
      // up front, naming the route that's missing.
      const missing =
        this.options.modelProxy && adapter && !local
          ? missingModelRoute(
              this.options.modelProxy.serves,
              adapter.id,
              runModel,
            )
          : undefined;
      if (missing) throw new SetupFailed(missing);
      const attachments = await this.attachments(id, assignment, scratch);
      if (!noCheckout && !source && checkout && adapter) {
        const from = checkout;
        source = await settingUp(() =>
          syncCheckout({
            root: join(this.workDir, "repos"),
            name: repository,
            checkout: from,
            branch: baseRef,
          }),
        );
      }
      if (!noCheckout && source && repo?.path && adapter) {
        const copy = await settingUp(() =>
          this.localClone(repo.path!, repository),
        );
        source = { ...source, path: copy };
      }
      if (noCheckout && adapter) {
        // Nothing to check out or change: the agent writes a summary or an
        // answer, and a conversation uses Kado's tools for the rest.
        await mkdir(scratch, { recursive: true });
        const discovery = await adapter.discover();
        const converse = assignment.kind === "converse";
        const guardProps = await guardHook(adapter, []);
        const { hookEngine, hookEndpointProps } = await setupCentralHooks(
          adapter,
          [],
          scratch,
          { attachmentsDir: attachments?.dir },
        );
        const base: RunContext = {
          assignment,
          workdir: scratch,
          scratchDir: scratch,
          signal: agentStop.signal,
          ...guardProps,
          ...hookEndpointProps,
          emit: (event: AdapterEvent) =>
            events.push(event.type, event.data ?? {}),
          env: { ...env, ...modelEnv },
          ...access,
          ...(model ? { model } : {}),
          ...(attachments ? { attachments } : {}),
          ...(converse
            ? {
                allowedTools: [
                  `Bash(${ASSISTANT_COMMAND}:*)`,
                  `Bash(${NOTES_COMMAND}:*)`,
                ],
                disallowedTools:
                  KIND_DISALLOWED_TOOLS.converse ?? READ_ONLY_DISALLOWED_TOOLS,
              }
            : {}),
        };
        const resumed = await this.restoreSession(
          id,
          assignment,
          adapter,
          scratch,
        );
        const loopState: AttemptState = { phaseReceipts: [] };
        const run = await runAttemptWithRetries(
          makeAttemptDeps(adapter, hookEngine, loopState),
          base,
          resumed,
        );
        const phaseReceipts = sanitizeLoopReceipts(loopState.phaseReceipts);
        await this.step(key, {
          step: "agent_finished",
          status: run.status,
          summary: run.summary,
          ...withUsage(),
        });
        result = {
          ...ref,
          outcome: {
            kind:
              controller.signal.aborted && !lostLease
                ? "canceled"
                : denial
                  ? "needs_permission"
                  : outcomeKind(run.status, false),
            summary: denial ? stoppedSummary(denial) : run.summary.slice(-4000),
          },
          provenance: {
            agent: adapter.id,
            agentVersion: discovery.version,
            profile: assignment.agentProfile,
            ...provenanceBase,
          },
          ...(phaseReceipts?.length
            ? { phaseReceipts: phaseReceipts.slice(-100) }
            : {}),
          ...withUsage(),
        };
      } else if (!source || !adapter) {
        result = {
          ...ref,
          outcome: {
            kind: "refused",
            summary: !source
              ? `this computer has no clone of ${assignment.repository} and was given no checkout`
              : assignment.kind === "qa"
                ? "no installed agent here can test in a browser"
                : "no installed agent matches this assignment",
          },
          provenance: { agent: adapter?.id ?? "none", ...provenanceBase },
        };
      } else {
        // Picking up where a handed-back attempt left off: its commits,
        // with changes still measured from where it began.
        const carried = await this.carryOn(
          assignment,
          repository,
          source.path,
          scratch,
        );
        // The run starts from the current base; saved work is brought onto it.
        if (repo?.path) {
          const clone = source;
          source = {
            ...source,
            baseRef: await settingUp(() =>
              localBase(clone.path, clone.baseRef),
            ),
          };
        }
        const ready = source;
        await settingUp(() => ensureCommit(ready.path, ready.baseRef));
        const diffBase = carried ? undefined : assignment.resume?.diffBase;
        if (diffBase) {
          await settingUp(() => ensureCommit(ready.path, diffBase));
        }
        // Several repositories: one folder holding a worktree of each, as
        // they'd sit side by side on a person's machine.
        if (assignment.workspace?.length) {
          projectDir = join(
            this.workDir,
            "workspaces",
            `${assignment.taskId}-${lease.attemptId}`,
          );
        }
        const workdirIn = projectDir;
        workspace = await settingUp(() =>
          createWorkspace({
            repoPath: ready.path,
            root: join(this.workDir, "worktrees"),
            taskId: assignment.taskId,
            attemptId: lease.attemptId,
            baseRef: ready.baseRef,
            ...(diffBase ? { diffBase } : {}),
            ...(carried ? { continueFrom: carried } : {}),
            ...this.runClones(),
            ...(workdirIn
              ? {
                  workdir: join(workdirIn, ...repository.split("/")),
                }
              : {}),
          }),
        );
        if (projectDir) {
          await this.openOthers(
            assignment,
            lease,
            projectDir,
            checkouts ?? [],
            others,
          );
          await this.step(key, {
            step: "workspace_others_ready",
            projectDir,
            others: others.map((o) => ({
              repository: o.repository,
              repoPath: o.workspace.repoPath,
              workdir: o.workspace.workdir,
              branch: o.workspace.branch,
              baseSha: o.workspace.baseSha,
            })),
          });
        }
        await this.step(key, {
          step: "workspace_ready",
          repoPath: workspace.repoPath,
          workdir: workspace.workdir,
          branch: workspace.branch,
          baseSha: workspace.baseSha,
        });
        // Before anything of the repositories' runs as the agent.
        await this.fenceWorkspace(
          [workspace, ...others.map((o) => o.workspace)],
          projectDir,
        );

        // The tools and setup the repositories need, from caches kept
        // across tasks; whatever didn't work, the agent is told.
        const prepared = await prepareEnvironment({
          repositories: [
            { name: repository, dir: workspace.workdir },
            ...others.map((o) => ({
              name: o.repository,
              dir: o.workspace.workdir,
            })),
          ],
          workspaceDir: projectDir ?? workspace.workdir,
          ...(this.options.toolCacheDir
            ? {
                cacheRoot: this.options.toolCacheDir,
                // EFS bills per GB moved: cloud package caches stay local.
                ...(this.options.config.kind === "cloud"
                  ? { localCacheRoot: LOCAL_CACHE_DIR }
                  : {}),
              }
            : {}),
          runSetup:
            this.options.config.kind === "cloud" ||
            this.options.config.runSetup === true,
          // Setup is the repository's code, as untrusted as the agent.
          ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
          signal: controller.signal,
          log: (message, data) => this.log(message, data),
        });
        // Project the organization's skill library into the folders each
        // harness discovers. A bad bundle stops the run here, before the
        // agent starts, rather than reaching a harness half-checked.
        const orgSkills = await settingUp(() => this.fetchOrgSkills(id));
        if (orgSkills.length) {
          const skillWorkdir = projectDir ?? workspace.workdir;
          const skillWorkspace = workspace;
          if (!projectDir) {
            await settingUp(() =>
              excludeWorkspacePaths(skillWorkspace, [
                ".claude/skills",
                ".agents/skills",
              ]),
            );
          }
          const report = await settingUp(() =>
            materializeSkills({ workdir: skillWorkdir, skills: orgSkills }),
          );
          skillsMaterialized = report.materialized.length > 0;
          if (skillsMaterialized) {
            this.log("org skills materialized", {
              assignmentId: id,
              skills: [...report.materialized],
              files: report.files.length,
              fixes: report.fixes.length,
              warnings: report.warnings.length,
            });
            for (const warning of report.warnings) {
              this.log("org skill warning", { assignmentId: id, warning });
            }
            // Claude Code loads user settings, so the managed sandbox home
            // gets the guardrail too; --settings carries it elsewhere.
            if (this.options.sandbox) {
              const home = this.options.sandbox.home;
              await settingUp(() => writeClaudeSkillGuardrails(home));
            }
          }
        }
        const environmentLines = [...prepared.lines];
        if (workspace.savedWork === "conflict") {
          environmentLines.push(
            `Work saved by the earlier run didn't apply on the current base, so this run starts from the current base. The saved commit ${workspace.savedHead ?? ""} is in this checkout's git objects: read it with \`git diff ${workspace.baseSha}...${workspace.savedHead ?? ""}\` as a reference.`,
          );
        }
        // A conflict run merges the base commit it was queued for; the
        // clone's copy of the base branch may be older, so fetch it now.
        const mergeBase = assignment.mergeBase;
        if (mergeBase) {
          // In the worker-owned clone, which shares the worktree's objects.
          await ensureCommit(
            workspace.clonePath ?? workspace.repoPath,
            mergeBase,
          ).catch((error: unknown) =>
            this.log("couldn't fetch the base to merge", {
              assignmentId: id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        const discovery = await adapter.discover();
        // A QA run's screenshots go beside its images, outside the workspace.
        let qa: QaContext | undefined;
        if (
          assignment.kind === "qa" ||
          usesBrowser(assignment, Boolean(this.options.guard))
        ) {
          const browserSandbox = this.options.sandbox?.browser;
          if (this.options.sandbox) {
            if (!browserSandbox) {
              throw new SetupFailed(
                "QA browser sandbox user (KADO_BROWSER_USER) is not configured",
              );
            }
            if (browserSandbox.user === this.options.sandbox.user) {
              throw new SetupFailed(
                "QA browser sandbox user must be separate from the agent user",
              );
            }
            if (!browserSandbox.secretsDir || !browserSandbox.outputDir) {
              throw new SetupFailed(
                "QA browser sandbox requires KADO_BROWSER_SECRETS_DIR and KADO_BROWSER_OUTPUT_DIR",
              );
            }
            const workRoot = resolvePath(this.workDir);
            for (const dir of [
              browserSandbox.secretsDir,
              browserSandbox.outputDir,
            ]) {
              const resolved = resolvePath(dir);
              if (
                resolved === workRoot ||
                resolved.startsWith(`${workRoot}/`)
              ) {
                throw new SetupFailed(
                  `QA browser directory ${dir} must be outside the agent work directory`,
                );
              }
            }
          }
          // Under the sandbox, keep qa-secrets.env in a dedicated 2750 folder
          // under the worker-owned secrets root (outside group-writable scratch
          // and outside browser's writable home) so neither agent can read it
          // nor browser can symlink-swap its parent.
          const secretsParent = browserSandbox?.secretsDir
            ? join(browserSandbox.secretsDir, lease.attemptId)
            : scratch;
          if (browserSandbox?.secretsDir) qaSecretsDir = secretsParent;
          const { secretsFile, ...dotenv } = await writeQaSecrets(
            secretsParent,
            withDecoyLogin(secrets, decoys),
            Boolean(browserSandbox),
          );
          for (const field of dotenv.skipped) {
            this.log("a login field can't be given to the browser", {
              assignmentId: id,
              field,
            });
          }
          const screenshotsDir = browserSandbox?.outputDir
            ? join(browserSandbox.outputDir, lease.attemptId)
            : join(scratch, "screenshots");
          if (browserSandbox?.outputDir) qaScreenshotsDir = screenshotsDir;
          qa = {
            screenshotsDir,
            ...(assignment.guard?.qaOrigins.length
              ? { allowedOrigins: assignment.guard.qaOrigins }
              : {}),
            ...(!browserSandbox && secretsFile ? { secretsFile } : {}),
            secrets: secrets.map((s) => ({
              name: s.name,
              fields: Object.keys(s.fields).filter(
                (f) => !dotenv.skipped.includes(secretEnvName(s.name, f)),
              ),
            })),
          };
          await mkdir(qa.screenshotsDir, { recursive: true });
          if (browserSandbox) {
            // Writable by node and the browser group, readable by agent.
            await chmod(qa.screenshotsDir, 0o2775);
            try {
              const browser = await startQaBrowser({
                secretsFile,
                screenshotsDir: qa.screenshotsDir,
                allowedOrigins: qa.allowedOrigins,
                sandbox: browserSandbox,
                signal: agentStop.signal,
              });
              stopQaBrowser = browser.stop;
              qa = { ...qa, mcpUrl: browser.url };
            } catch (error) {
              throw new SetupFailed(
                `couldn't start the QA browser: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }
        }
        // The run's own folder, outside the workspace, which the agent may
        // write to.
        await mkdir(scratch, { recursive: true });
        // Any build run may leave screenshots (of a local preview, say),
        // without the QA browser, its origins or logins. Every adapter is
        // told about the folder. Claude Code and Codex are given explicit
        // write access to it (`--add-dir`); opencode is given an
        // `external_directory` allow rule for it in its inline config. A pool
        // member's container mounts scratch at its own path (`-v path:path`),
        // so the path the agent sees is this one.
        const buildScreenshotsDir =
          !qa && (assignment.kind ?? "code") === "code"
            ? join(scratch, "screenshots")
            : undefined;
        if (buildScreenshotsDir) {
          await mkdir(buildScreenshotsDir, { recursive: true });
        }
        // A pool member's agent runs in a container; its local model server
        // stays on the host, reached as host.docker.internal.
        const container = await this.containerFor(assignment, [
          projectDir ?? workspace.workdir,
          scratch,
        ]);
        // An agent the guard can't sit in front of never gets a run's
        // secrets.
        if (
          this.options.guard &&
          secrets.length &&
          !isAdapterGuarded(adapter, true)
        ) {
          throw new SetupFailed(
            `${adapter.id} can't run Kado's guard, so it doesn't get this run's logins`,
          );
        }
        const inContainer = Boolean(container);
        const guardProps = await guardHook(
          adapter,
          prepared.denied,
          inContainer,
        );
        const { hookEngine, hookEndpointProps } = await setupCentralHooks(
          adapter,
          prepared.denied,
          projectDir ?? workspace.workdir,
          {
            inContainer,
            screenshotsDir: qa?.screenshotsDir ?? buildScreenshotsDir,
            attachmentsDir: attachments?.dir,
          },
        );
        const context = {
          assignment,
          workdir: projectDir ?? workspace.workdir,
          signal: agentStop.signal,
          ...guardProps,
          ...hookEndpointProps,
          emit: (event: AdapterEvent) =>
            events.push(event.type, event.data ?? {}),
          ...access,
          env: {
            ...prepared.env,
            ...env,
            ...modelEnv,
            // A decoy the agent can see and has no use for.
            ...(decoys ? { [DECOY_ENV]: decoys.workerToken } : {}),
            // Commits the agent makes itself (a merge it resolves) are
            // Kado's, like the worker's.
            ...(this.options.sandbox ? gitIdentity(this.commitAuthor) : {}),
            // Kado's commands first, then the repository's tool versions.
            PATH: agentPath(
              prepared,
              env?.PATH ? [env.PATH.split(":")[0]] : [],
            ),
          },
          // Kado's own image says what it has; a laptop only hears what
          // setup did there.
          ...(this.options.toolCacheDir ||
          environmentLines.length ||
          prepared.denied.length
            ? {
                environment: {
                  lines: environmentLines,
                  managed: Boolean(this.options.toolCacheDir),
                  ...(prepared.denied.length
                    ? { denied: prepared.denied }
                    : {}),
                },
              }
            : {}),
          ...(model ? { model } : {}),
          ...(skillsMaterialized ? { skillsMaterialized: true } : {}),
          ...(attachments ? { attachments } : {}),
          scratchDir: scratch,
          ...(local
            ? {
                localModel: container
                  ? forContainer(local.model)
                  : grant?.localBaseUrl
                    ? // The proxy holds the server's key; the agent gets a
                      // placeholder.
                      {
                        ...local.model,
                        baseUrl: grant.localBaseUrl,
                        apiKey: PROXY_PLACEHOLDER_KEY,
                      }
                    : local.model,
              }
            : {}),
          ...(container ? { container } : {}),
          // A review or QA run reads; it never changes the repository, and
          // a QA run browses only the app.
          ...(KIND_DISALLOWED_TOOLS[assignment.kind ?? "code"] || qa
            ? {
                disallowedTools: [
                  ...(KIND_DISALLOWED_TOOLS[assignment.kind ?? "code"] ?? []),
                  // A build with the browser browses only the app, like QA.
                  ...(assignment.kind !== "qa" && qa
                    ? BROWSER_DISALLOWED_TOOLS
                    : []),
                ],
              }
            : {}),
          ...(qa ? { qa } : {}),
          ...(buildScreenshotsDir
            ? { screenshotsDir: buildScreenshotsDir }
            : {}),
        };
        // Continuing after a question: resume the agent's own session when
        // it was saved, else start afresh with the question and answer.
        // The session lives where the agent ran: the project folder when
        // there are several repositories.
        const resumed = await this.restoreSession(
          id,
          assignment,
          adapter,
          projectDir ?? workspace.workdir,
        );
        const loopState: AttemptState = { phaseReceipts: [] };
        const attemptDeps = makeAttemptDeps(adapter, hookEngine, loopState);
        let run = await runAttemptWithRetries(attemptDeps, context, resumed);
        // Refused: keep the session for whoever answers, and ask nothing
        // more of the agent.
        if (denial) {
          await this.saveSession(id, ref, adapter, run.sessionId, {
            phaseId: loopState.lastPhaseId,
            cycle: loopState.lastCycle,
          });
        }

        // A question: keep the machine for a while and ask; an answer goes
        // straight back into the same session. Unanswered, the work is saved
        // and the answer continues it later, wherever.
        for (let round = 0; round < 5; round++) {
          const question = questionOf(run.summary);
          if (
            run.status !== "completed" ||
            !question ||
            denial ||
            controller.signal.aborted
          ) {
            break;
          }
          await this.client.wait(id, { ...ref, question });
          const answer = await waitFor(
            answers,
            this.options.config.questionHoldMs ?? DEFAULT_QUESTION_HOLD_MS,
            controller.signal,
          );
          if (!answer) {
            unanswered = question;
            await this.saveSession(id, ref, adapter, run.sessionId, {
              phaseId: loopState.lastPhaseId,
              cycle: loopState.lastCycle,
            });
            break;
          }
          await this.client.answered(id, ref);
          const nextContext =
            run.sessionId && adapter.capabilities.resume
              ? {
                  ...context,
                  resume: { sessionId: run.sessionId, prompt: answer },
                }
              : {
                  ...context,
                  assignment: {
                    ...assignment,
                    resume: {
                      question,
                      answer,
                      hasSession: false,
                      ...(loopState.lastPhaseId
                        ? { phaseId: loopState.lastPhaseId }
                        : {}),
                      ...(loopState.lastCycle !== undefined
                        ? { cycle: loopState.lastCycle }
                        : {}),
                    },
                  },
                };
          run = await executeLoopStep(attemptDeps, nextContext, {
            startPhaseId: loopState.lastPhaseId,
            startCycle: loopState.lastCycle,
          });
        }
        const phaseReceipts = sanitizeLoopReceipts(loopState.phaseReceipts);
        // A decoy in what the run reports would reach the card: the run
        // stops instead, the same as at a tool call.
        if (
          decoys &&
          !denial &&
          scanOutbound(run.summary, {
            where: "prose",
            decoys: decoys.values,
          }).some((h) => h.rule === "decoy")
        ) {
          stopFor(decoyReportStop("report"));
        }
        // Nothing a QA run says keeps a login's value, journal included.
        if (hidden.length || decoys) {
          run = {
            ...run,
            summary: redact(run.summary, [
              ...hidden,
              ...(decoys?.values ?? []),
            ]),
          };
        }
        await this.step(key, {
          step: "agent_finished",
          status: run.status,
          summary: run.summary,
          ...withUsage(),
        });
        if (this.interrupted) {
          await this.interrupt(
            key,
            assignment,
            workspace,
            others,
            timedOut ? "time_limit" : "shutdown",
          );
        }

        const { summary: titled, title: given } =
          assignment.kind === "qa"
            ? { summary: run.summary, title: undefined }
            : splitTitle(run.summary);
        // The description comes out whole, before the summary is kept short.
        const {
          summary,
          description,
          tooLong: descriptionTooLong,
        } = assignment.kind === "qa" || assignment.kind === "review"
          ? { summary: titled, description: undefined, tooLong: false }
          : splitDescription(titled);
        // A title the agent cut short, such as "feat(sdk): @…", falls back
        // to the task's.
        const title = given && !isCutTitle(given) ? given : undefined;
        const message = `${title ?? assignment.title}\n\nKado task ${assignment.taskId}, attempt ${lease.attemptId}`;
        // A QA run reports; whatever running the app left behind isn't a change.
        const headSha =
          assignment.kind === "qa"
            ? undefined
            : await commitChanges(
                workspace,
                message,
                this.options.config.commitAuthor ?? DEFAULT_AUTHOR,
              );
        // A merge can change no files and still matter (it brings the base
        // in); commits that change nothing at all are no change.
        // A conflict run that didn't really merge its base fails, rather
        // than pushing a PR that still conflicts.
        const unmerged =
          mergeBase && run.status === "completed"
            ? await baseNotMerged(workspace, mergeBase, headSha ?? "HEAD")
            : undefined;
        const files = headSha ? await collectChanges(workspace, headSha) : [];
        const merged = headSha ? await mergedFrom(workspace, headSha) : [];
        if (headSha && !unmerged && (files.length || merged.length)) {
          const path = this.journal.bundlePath(key);
          await createBundle(workspace, path);
          await writeFile(
            this.journal.changesPath(key),
            JSON.stringify({
              message,
              files,
              ...(merged.length ? { mergedFrom: merged } : {}),
            }),
          );
          bundle = { path, headSha };
        }
        const otherChanged =
          assignment.kind === "qa"
            ? false
            : await this.commitOthers(key, others, message);
        const screenshotsFrom = qa?.screenshotsDir ?? buildScreenshotsDir;
        const screenshots = screenshotsFrom
          ? await this.uploadScreenshots(id, screenshotsFrom)
          : [];

        const outcome: Outcome = {
          kind:
            controller.signal.aborted && !lostLease
              ? "canceled"
              : denial
                ? "needs_permission"
                : unmerged
                  ? "agent_failed"
                  : unanswered
                    ? "needs_input"
                    : outcomeKind(run.status, Boolean(headSha) || otherChanged),
          summary: denial
            ? stoppedSummary(denial)
            : unmerged
              ? `Couldn't merge the base branch in: ${unmerged}.`
              : summary,
          ...(title && !denial ? { title } : {}),
          ...(description && !denial ? { description } : {}),
          ...(descriptionTooLong && !denial ? { descriptionTooLong } : {}),
        };
        result = {
          ...ref,
          outcome,
          provenance: {
            agent: adapter.id,
            agentVersion: discovery.version,
            profile: assignment.agentProfile,
            ...provenanceBase,
          },
          ...(screenshots.length ? { screenshots } : {}),
          ...(phaseReceipts?.length
            ? { phaseReceipts: phaseReceipts.slice(-100) }
            : {}),
          ...withUsage(),
        };
      }

      await this.step(key, {
        step: "result_ready",
        result: delivered.length
          ? { ...result, steeringDelivered: delivered }
          : result,
        bundlePath: bundle?.path,
        headSha: bundle?.headSha,
        branch: workspace?.branch,
        baseSha: workspace?.baseSha,
      });
    } catch (error) {
      if (!(error instanceof SetupFailed)) throw error;
      this.log("setup failed", { assignmentId: id, error: error.message });
      result = {
        ...ref,
        outcome: {
          kind: "refused",
          summary:
            `Couldn't set up the workspace for ${assignment.repository} at ${baseRef}: ${error.message}`.slice(
              0,
              4000,
            ),
        },
        provenance: {
          agent: adapter?.id ?? "none",
          workerId: this.options.config.workerId,
          workerVersion: WORKER_VERSION,
        },
      };
      await this.step(key, { step: "result_ready", result });
    } finally {
      grant?.close();
      guardGrant?.close();
      await ownedGuard?.close().catch(() => undefined);
      await stopQaBrowser?.().catch(() => undefined);
      if (this.options.sandbox) await this.reapAgent(id, "run end");
      clearTimeout(timeout);
      heartbeat.stop();
      await events.flush().catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (qaSecretsDir) {
        await rm(qaSecretsDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      if (qaScreenshotsDir) {
        await rm(qaScreenshotsDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }

    const records = await this.journal.read(key);
    if (lostLease) {
      await this.step(key, { step: "lost_lease", reason: lostLease });
      return this.reconcile(assignment, lease, records);
    }

    try {
      const response = await this.client.result(
        id,
        await this.resultFromJournal(key, records, ref),
      );
      await this.step(key, { step: "result_uploaded", state: response.state });
      for (const other of others) {
        await removeWorkspace(
          other.workspace.repoPath,
          other.workspace.workdir,
        ).catch(() => undefined);
      }
      await this.cleanup(key, workspace);
      if (projectDir) {
        await rm(projectDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      return { kind: "finished", assignmentId: id, state: response.state };
    } catch (error) {
      if (error instanceof ApiError && error.staleOwner) {
        await this.step(key, { step: "lost_lease", reason: error.message });
        return this.reconcile(assignment, lease, await this.journal.read(key));
      }
      throw error;
    }
  }

  /** Work with no repository can't run until the workspace plugin exists: report a refusal so the lease ends. */
  private async refuseWithoutRepository(
    assignment: AssignmentSpec,
    lease: Lease,
    key: AttemptKey,
    ref: LeaseRef,
  ): Promise<RunOnceResult> {
    const id = assignment.assignmentId;
    const result: ResultRequest = {
      ...ref,
      outcome: {
        kind: "refused",
        summary:
          "This worker can't run work without a repository yet: it needs a workspace plugin.",
      },
      provenance: {
        agent: "none",
        workerId: this.options.config.workerId,
        workerVersion: WORKER_VERSION,
      },
    };
    this.log("refused", { assignmentId: id, reason: "no repository" });
    try {
      await this.client.start(id, ref, false);
      await this.step(key, { step: "started" });
      await this.step(key, { step: "result_ready", result });
      const response = await this.client.result(id, result);
      await this.step(key, { step: "result_uploaded", state: response.state });
      await this.cleanup(key, undefined);
      return { kind: "finished", assignmentId: id, state: response.state };
    } catch (error) {
      if (error instanceof ApiError && error.staleOwner) {
        await this.step(key, { step: "lost_lease", reason: error.message });
        return this.reconcile(assignment, lease, await this.journal.read(key));
      }
      throw error;
    }
  }

  private async resultFromJournal(
    key: AttemptKey,
    records: ReadonlyArray<JournalRecord>,
    ref: LeaseRef,
  ): Promise<ResultRequest> {
    const ready = [...records].reverse().find((r) => r.step === "result_ready");
    if (!ready || ready.step !== "result_ready") {
      throw new Error("no finished result in the journal");
    }
    const commits =
      ready.bundlePath && ready.headSha && ready.branch && ready.baseSha
        ? {
            baseSha: ready.baseSha,
            headSha: ready.headSha,
            branch: ready.branch,
            bundleBase64: (await readFile(ready.bundlePath)).toString("base64"),
            ...SavedChanges.parse(
              JSON.parse(await readFile(this.journal.changesPath(key), "utf8")),
            ),
          }
        : undefined;
    const othersPath = `${this.journal.changesPath(key)}.workspace.json`;
    const others = existsSync(othersPath)
      ? SavedWorkspaceChanges.parse(
          JSON.parse(await readFile(othersPath, "utf8")),
        )
      : [];
    const workspaceCommits = [];
    for (const o of others) {
      const { bundlePath, ...rest } = o;
      workspaceCommits.push({
        ...rest,
        bundleBase64: (await readFile(bundlePath)).toString("base64"),
      });
    }
    return {
      ...ready.result,
      ...ref,
      commits,
      ...(workspaceCommits.length ? { workspaceCommits } : {}),
    };
  }

  /**
   * The workspace's other repositories: each from this machine's clone or
   * a checkout, as a worktree in the project folder, with a WORKSPACE.md
   * saying what's where. One that can't be opened is left out and said so.
   */
  private async openOthers(
    assignment: AssignmentSpec,
    lease: Lease,
    projectDir: string,
    checkouts: ReadonlyArray<Checkout & { repository: string }>,
    others: Array<{ repository: string; workspace: Workspace }>,
  ) {
    const lines = [
      "# Workspace",
      "",
      "These repositories are checked out side by side for this task. Change any of them; each one you change becomes its own pull request.",
      "",
      `- \`${assignment.repository}/\`: the task's repository.`,
    ];
    for (const extra of assignment.workspace ?? []) {
      const local = this.options.config.repositories[extra.repository];
      const checkout = checkouts.find((c) => c.repository === extra.repository);
      try {
        const extraBase = extra.baseRef ?? "HEAD";
        const source = local?.path
          ? {
              path: await this.localClone(local.path, extra.repository),
              baseRef: extraBase,
            }
          : checkout
            ? await syncCheckout({
                root: join(this.workDir, "repos"),
                name: extra.repository,
                checkout,
                branch: extraBase,
              })
            : undefined;
        if (!source) {
          throw new Error("no clone on this computer and no checkout");
        }
        const carried = await this.carryOn(
          assignment,
          extra.repository,
          source.path,
          join(this.workDir, "scratch", lease.attemptId),
        );
        const baseRef = local?.path
          ? await localBase(source.path, source.baseRef)
          : source.baseRef;
        const diffBase = carried ? undefined : extra.diffBase;
        await ensureCommit(source.path, baseRef);
        if (diffBase) await ensureCommit(source.path, diffBase);
        const opened = await createWorkspace({
          repoPath: source.path,
          root: join(this.workDir, "worktrees"),
          taskId: assignment.taskId,
          attemptId: lease.attemptId,
          baseRef,
          ...(diffBase ? { diffBase } : {}),
          ...(carried ? { continueFrom: carried } : {}),
          ...this.runClones(),
          workdir: join(projectDir, ...extra.repository.split("/")),
        });
        others.push({ repository: extra.repository, workspace: opened });
        lines.push(
          `- \`${extra.repository}/\`${extra.note ? `: ${extra.note}` : ""}`,
        );
        if (opened.savedWork === "conflict") {
          lines.push(
            `  - Work saved by the earlier run didn't apply on the current base, so this checkout starts from the current base. The saved commit ${opened.savedHead ?? ""} is in its git objects: read it with \`git diff ${opened.baseSha}...${opened.savedHead ?? ""}\` as a reference.`,
          );
        }
      } catch (error) {
        lines.push(
          `- ${extra.repository} couldn't be checked out here (${error instanceof Error ? error.message : String(error)}); don't change it.`,
        );
      }
    }
    await writeFile(join(projectDir, "WORKSPACE.md"), `${lines.join("\n")}\n`);
  }

  /**
   * Commit and bundle each other repository the agent changed, for the
   * result. Returns whether any changed.
   */
  private async commitOthers(
    key: AttemptKey,
    others: ReadonlyArray<{ repository: string; workspace: Workspace }>,
    message: string,
  ): Promise<boolean> {
    const changed = [];
    for (const other of others) {
      const headSha = await commitChanges(
        other.workspace,
        message,
        this.options.config.commitAuthor ?? DEFAULT_AUTHOR,
      );
      if (!headSha) continue;
      const bundlePath = `${this.journal.bundlePath(key)}.${other.repository.replace(/[^\w.-]/g, "_")}`;
      await createBundle(other.workspace, bundlePath);
      changed.push({
        repository: other.repository,
        baseSha: other.workspace.baseSha,
        headSha,
        branch: other.workspace.branch,
        bundlePath,
        message,
        files: await collectChanges(other.workspace, headSha),
      });
    }
    if (changed.length) {
      await writeFile(
        `${this.journal.changesPath(key)}.workspace.json`,
        JSON.stringify(changed),
      );
    }
    return changed.length > 0;
  }

  private async reconcile(
    assignment: AssignmentSpec,
    lease: Lease,
    records: ReadonlyArray<JournalRecord>,
  ): Promise<RunOnceResult> {
    const id = assignment.assignmentId;
    const key = keyOf(assignment, lease);
    const ref = { attemptId: lease.attemptId, generation: lease.generation };
    const finished = records.some((r) => r.step === "result_ready");

    let response;
    if (finished) {
      const {
        attemptId: _a,
        generation: _g,
        ...result
      } = await this.resultFromJournal(key, records, ref);
      response = await this.client.reconcile(id, {
        attemptId: lease.attemptId,
        result,
      });
    } else {
      const workspacePartials = await this.otherPartialsFromJournal(records);
      const handback = [...records]
        .reverse()
        .find((r) => r.step === "interrupted");
      // A run handed back still cost what its agent used before it stopped.
      const agentRun = [...records]
        .reverse()
        .find((r) => r.step === "agent_finished");
      const usage =
        agentRun?.step === "agent_finished" ? agentRun.usage : undefined;
      response = await this.client.reconcile(id, {
        attemptId: lease.attemptId,
        partial: await this.partialFromJournal(key, records),
        ...(workspacePartials.length ? { workspacePartials } : {}),
        ...(handback?.step === "interrupted" && handback.handback
          ? { handback: handback.handback }
          : {}),
        ...(usage ? { usage } : {}),
      });
    }
    await this.step(key, { step: "reconciled", decision: response.decision });
    this.log("reconciled", { assignmentId: id, decision: response.decision });

    // Work that was accepted is uploaded, and work handed back is kept by the
    // coordinator when it was saved; anything else stays on disk for the
    // person who owns this computer to inspect.
    if (
      response.decision === "accepted" ||
      response.decision === "already_final"
    ) {
      const workspaceRecord = records.find((r) => r.step === "workspace_ready");
      await this.cleanup(
        key,
        workspaceRecord?.step === "workspace_ready"
          ? {
              repoPath: workspaceRecord.repoPath,
              workdir: workspaceRecord.workdir,
              branch: workspaceRecord.branch,
              baseSha: workspaceRecord.baseSha,
            }
          : undefined,
      );
      const othersRecord = records.find(
        (r) => r.step === "workspace_others_ready",
      );
      if (othersRecord?.step === "workspace_others_ready") {
        for (const other of othersRecord.others) {
          await removeWorkspace(other.repoPath, other.workdir).catch(
            () => undefined,
          );
        }
        await rm(othersRecord.projectDir, {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }
    }
    return {
      kind: "reconciled",
      assignmentId: id,
      decision: response.decision,
    };
  }

  /**
   * An earlier attempt's work in progress in a repository, brought into its
   * clone, or undefined when there's none (or it can't be had, and the run
   * starts from the base instead).
   */
  private async carryOn(
    assignment: AssignmentSpec,
    repository: string,
    repoPath: string,
    scratch: string,
  ): Promise<{ headSha: string; baseSha: string } | undefined> {
    const saved = assignment.continueFrom?.find(
      (c) => c.repository === repository,
    );
    if (!saved) return undefined;
    try {
      const partial = await this.client.partial(
        assignment.assignmentId,
        repository,
      );
      await mkdir(scratch, { recursive: true });
      const path = join(
        scratch,
        `${repository.replace(/[^\w.-]/g, "_")}.bundle`,
      );
      await writeFile(path, Buffer.from(partial.bundleBase64, "base64"));
      await importBundle(repoPath, path, partial.baseSha);
      return { headSha: partial.headSha, baseSha: partial.baseSha };
    } catch (error) {
      this.log("could not pick up earlier work; starting from the base", {
        repository,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** The workspace's other repositories' saved work in progress. */
  private async otherPartialsFromJournal(
    records: ReadonlyArray<JournalRecord>,
  ) {
    const interrupted = [...records]
      .reverse()
      .find((r) => r.step === "interrupted");
    if (interrupted?.step !== "interrupted") return [];
    const out = [];
    for (const o of interrupted.partialOthers ?? []) {
      try {
        out.push({
          repository: o.repository,
          headSha: o.headSha,
          branch: o.branch,
          baseSha: o.baseSha,
          bundleBase64: (await readFile(o.bundlePath)).toString("base64"),
          ...SavedChanges.parse(
            JSON.parse(await readFile(o.changesPath, "utf8")),
          ),
        });
      } catch {
        // Lost with the machine: the rest still goes back.
      }
    }
    return out;
  }

  private async partialFromJournal(
    key: AttemptKey,
    records: ReadonlyArray<JournalRecord>,
  ): Promise<NonNullable<ReconcileRequest["partial"]> | undefined> {
    const interrupted = [...records]
      .reverse()
      .find((r) => r.step === "interrupted");
    if (interrupted?.step !== "interrupted" || !interrupted.partial) {
      return undefined;
    }
    try {
      return {
        ...interrupted.partial,
        bundleBase64: (
          await readFile(this.journal.partialBundlePath(key))
        ).toString("base64"),
        ...SavedChanges.parse(
          JSON.parse(
            await readFile(this.journal.partialChangesPath(key), "utf8"),
          ),
        ),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The agent's view of its organization's notes: a `kado-notes` command
   * on its PATH, outside the workspace so it's never committed, and the
   * lease's lookup token. Without both, agents just go without.
   */
  private async notesEnv(
    token: string | undefined,
  ): Promise<Record<string, string> | undefined> {
    const command = this.options.notesCommand;
    if (!token || !command?.length) return undefined;
    const bin = join(this.workDir, "bin");
    const script = join(bin, NOTES_COMMAND);
    await mkdir(bin, { recursive: true });
    await writeFile(
      script,
      `#!/bin/sh\nexec ${command.map(quote).join(" ")} notes "$@"\n`,
    );
    await chmod(script, 0o755);
    // A conversation turn's tools, on the same token.
    const assistant = join(bin, ASSISTANT_COMMAND);
    await writeFile(
      assistant,
      `#!/bin/sh\nexec ${command.map(quote).join(" ")} assistant "$@"\n`,
    );
    await chmod(assistant, 0o755);
    // `gh` reads GitHub with a fresh read-only token for the organization
    // each command is about, never the machine's own login, which on a
    // laptop could write. When Kado can't give one, gh says why and stops.
    const gh = realGh(bin);
    if (gh) {
      const wrapper = join(bin, "gh");
      await writeFile(
        wrapper,
        [
          "#!/bin/sh",
          `token=$(${command.map(quote).join(" ")} github-token -- "$@") || exit 1`,
          `GH_TOKEN="$token" GH_CONFIG_DIR="\${TMPDIR:-/tmp}/kado-gh" exec ${quote(gh)} "$@"`,
          "",
        ].join("\n"),
      );
      await chmod(wrapper, 0o755);
    }
    return {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      KADO_URL: this.options.config.coordinatorUrl,
      KADO_NOTES_TOKEN: token,
    };
  }

  private requiresQaSecrets(assignment: AssignmentSpec): boolean {
    return (
      assignment.kind === "qa" ||
      usesBrowser(assignment, Boolean(this.options.guard))
    );
  }

  /**
   * The logins a QA run may use, from the coordinator while this machine
   * holds the lease. Never written to disk or logged. Fails closed with
   * `SetupFailed` if fetching them fails.
   */
  private async qaSecrets(
    assignment: AssignmentSpec,
  ): Promise<Array<{ name: string; fields: Record<string, string> }>> {
    if (!this.requiresQaSecrets(assignment)) {
      return [];
    }

    try {
      return (await this.client.secrets(assignment.assignmentId)).secrets;
    } catch (error) {
      const detail =
        error instanceof ApiError
          ? error.code
          : error instanceof Error
            ? error.message
            : "unavailable";

      this.log("could not fetch logins for this QA run", {
        assignmentId: assignment.assignmentId,
        error: detail,
      });

      throw new SetupFailed(
        `could not fetch QA logins from the coordinator (${detail})`,
      );
    }
  }

  /**
   * A QA run's screenshots, each put in an upload slot for the coordinator
   * to post. One that won't upload is left out; so are all of them when the
   * coordinator takes everything inline (a local one has nowhere to post).
   */
  private async uploadScreenshots(
    id: string,
    dir: string,
  ): Promise<Array<Screenshot>> {
    const uploaded: Array<Screenshot> = [];
    for (const file of await screenshotFiles(dir)) {
      try {
        const content = await readFileNoFollow(dirname(dir), file.path);
        if (!content) continue;
        const ref = await this.client.uploadFile(id, content);
        if (!ref) break;
        uploaded.push({ name: file.name, ref });
      } catch (error) {
        this.log("screenshot didn't upload; going on without it", {
          assignmentId: id,
          name: file.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return uploaded;
  }

  /**
   * The task's images, saved in the attempt's scratch folder for the agent
   * to open. One that won't download is left out; the work goes on.
   */
  private async attachments(
    id: string,
    assignment: AssignmentSpec,
    scratch: string,
  ): Promise<Attachments | undefined> {
    if (!assignment.attachments?.length) return undefined;
    const dir = join(scratch, "attachments");
    await mkdir(dir, { recursive: true });
    const files: Array<Attachments["files"][number]> = [];
    for (const [index, info] of assignment.attachments.entries()) {
      try {
        const download = await this.client.attachment(id, index);
        const path = join(dir, `${index + 1}-${basename(download.name)}`);
        await writeFile(path, Buffer.from(download.dataBase64, "base64"));
        files.push({ path, name: info.name, from: info.from });
      } catch (error) {
        this.log("attachment unavailable; going on without it", {
          assignmentId: id,
          name: info.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return files.length ? { dir, files } : undefined;
  }

  private async cleanup(key: AttemptKey, workspace: Workspace | undefined) {
    if (workspace) {
      await removeWorkspace(workspace.repoPath, workspace.workdir).catch(
        () => undefined,
      );
    }
    await this.journal.remove(key);
  }

  /**
   * The model for a run: one asked for by name, else this machine's model
   * for the request's tier (capped at its largest), else the agent's own.
   */
  private modelFor(
    assignment: AssignmentSpec,
    agent: string | undefined,
  ): string | undefined {
    // A local run's model is the local server's, set apart from tiers.
    if (assignment.role?.agent === LOCAL_AGENT) return undefined;
    if (assignment.model) return assignment.model;
    if (!assignment.tier || !agent) return undefined;
    const models = this.tierModels()[agent];
    return models?.[tierOfSize(capTier(assignment.tier, this.maxTier()))];
  }

  private modelForSize(
    assignment: AssignmentSpec,
    agent: string | undefined,
    size: ModelSize,
  ): string | undefined {
    if (assignment.role?.agent === LOCAL_AGENT || !agent) return undefined;
    const mappedTier = tierOfSize(size);
    const capped = tierOfSize(
      capTier(
        assignment.tier ? capTier(mappedTier, assignment.tier) : mappedTier,
        this.maxTier(),
      ),
    );
    return this.tierModels()[agent]?.[capped];
  }

  /**
   * The model ids the model proxy forwards for a run: its own model, the
   * default a retry falls back to, and the small model Claude Code uses
   * for its own work (titles, summaries, the Explore subagent). Not the
   * other tier aliases: a subagent asking for `opus` would get past the
   * run's tier. Empty when the run's model isn't known here, which leaves
   * the proxy unrestricted: a laptop on its own key.
   */
  private runModels(assignment: AssignmentSpec, agent: string): Array<string> {
    const own = this.modelFor(assignment, agent) ?? assignment.role?.model;
    const phaseModels = assignment.agentLoop
      ? assignment.agentLoop.phases
          .map((phase) =>
            phase.modelSize
              ? this.modelForSize(assignment, agent, phase.modelSize)
              : undefined,
          )
          .filter((m): m is string => Boolean(m))
      : [];
    const env = process.env;
    const fallback = agent === "claude" ? env.ANTHROPIC_MODEL : undefined;
    if (!own && !fallback && phaseModels.length === 0) return [];
    const helpers =
      agent === "claude"
        ? [env.ANTHROPIC_SMALL_FAST_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL]
        : [];
    // OpenCode names provider/model; the provider's API sees the model.
    const normalizeModel = (m: string | undefined) =>
      agent === "opencode" && m?.includes("/")
        ? m.slice(m.indexOf("/") + 1)
        : m;
    return [
      ...new Set(
        [
          normalizeModel(own),
          fallback,
          ...helpers,
          ...phaseModels.map(normalizeModel),
        ].filter((m): m is string => Boolean(m)),
      ),
    ];
  }

  /** Tier models from the worker's config, or the pool's environment. */
  private tierModels(): Record<string, TierModels> {
    if (this.options.config.models) return this.options.config.models;
    try {
      return PoolTierModels.parse(
        JSON.parse(process.env.KADO_TIER_MODELS ?? "{}"),
      );
    } catch (error) {
      this.log("KADO_TIER_MODELS is not valid; using no tier models", {
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  private maxTier(): ModelSize | undefined {
    const tier = this.options.config.maxTier ?? process.env.KADO_MAX_TIER;
    if (tier === undefined || tier === "") return undefined;
    const parsed = ModelSize.safeParse(tier);
    if (!parsed.success) {
      throw new Error(
        `invalid max tier "${tier}": expected one of ${ModelSize.options.join(", ")}`,
      );
    }
    return parsed.data;
  }

  /**
   * Put back the agent's session from a run that stopped to ask, so this run
   * resumes it. Undefined when there's none, it's another agent's, or it
   * can't be restored; the run then starts afresh with the answer.
   */
  private async restoreSession(
    id: string,
    assignment: AssignmentSpec,
    adapter: AgentAdapter,
    workdir: string,
  ) {
    const resume = assignment.resume;
    if (
      !resume?.hasSession ||
      !resume.sessionId ||
      resume.agent !== adapter.id ||
      !adapter.capabilities.resume ||
      !adapter.importSession
    ) {
      return undefined;
    }
    try {
      const saved = await this.client.session(id);
      await adapter.importSession(
        saved.sessionId,
        saved.files.map((f) => ({
          path: f.path,
          content: gunzipSync(Buffer.from(f.gzipBase64, "base64")),
        })),
        workdir,
      );
      const phaseId = saved.phaseId ?? resume.phaseId;
      const cycle = saved.cycle ?? resume.cycle;

      return {
        sessionId: saved.sessionId,
        prompt: resume.answer,
        ...(phaseId ? { phaseId } : {}),
        ...(cycle !== undefined ? { cycle } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** Save the agent's session for whichever machine gets the answer. */
  private async saveSession(
    id: string,
    ref: LeaseRef,
    adapter: AgentAdapter,
    sessionId: string | undefined,
    phaseState?: { readonly phaseId?: string; readonly cycle?: number },
  ) {
    if (!sessionId || !adapter.exportSession) return;
    try {
      const files = (await adapter.exportSession(sessionId)).map((f) => ({
        path: f.path,
        gzipBase64: gzipSync(f.content).toString("base64"),
      }));
      const size = files.reduce((n, f) => n + f.gzipBase64.length, 0);
      if (files.length === 0 || size > MAX_SESSION_BYTES) return;
      await this.client.saveSession(id, {
        ...ref,
        agent: adapter.id,
        sessionId,
        files,
        ...(phaseState?.phaseId ? { phaseId: phaseState.phaseId } : {}),
        ...(phaseState?.cycle !== undefined ? { cycle: phaseState.cycle } : {}),
      });
    } catch {
      // Without it the answer starts afresh, with the work so far.
    }
  }

  private startHeartbeat(
    assignmentId: string,
    ref: LeaseRef,
    expiresAt: string,
    controller: AbortController,
    onLost: (reason: string) => void,
    onAnswer: (answer: string) => void = () => undefined,
    onDenied: (stop: GuardStop) => void = () => undefined,
    onSteering: (messages: ReadonlyArray<Steering>) => void = () => undefined,
  ) {
    const leaseMs = Math.max(3_000, new Date(expiresAt).getTime() - Date.now());
    const interval = Math.max(1_000, Math.floor(leaseMs / 3));
    const timer = setInterval(() => {
      this.client
        .heartbeat(assignmentId, ref)
        .then((beat) => {
          if (beat.cancelRequested) controller.abort();
          if (beat.answer) onAnswer(beat.answer);
          if (beat.denied) onDenied(beat.denied);
          if (beat.steering?.length) onSteering(beat.steering);
        })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.staleOwner) {
            onLost(error.message);
            controller.abort();
          }
          // Anything else is transient; the next beat retries before the
          // lease runs out.
        });
    }, interval);
    return { stop: () => clearInterval(timer) };
  }
}

/**
 * Uploads agent events in small batches with stable ids, so a retried upload
 * is deduplicated by the coordinator.
 */
class EventBuffer {
  private pending: Array<AttemptEvent> = [];
  private sequence = 0;
  private hidden: ReadonlyArray<string> = [];

  public constructor(
    private readonly client: CoordinatorClient,
    private readonly assignmentId: string,
    private readonly ref: LeaseRef,
  ) {}

  /** Values never to report, such as a QA run's logins. */
  public hide(values: ReadonlyArray<string>) {
    this.hidden = values;
  }

  public push(type: string, data: Record<string, JsonValue>) {
    this.pending.push({
      eventId: `${this.ref.attemptId}-${String(++this.sequence).padStart(6, "0")}`,
      type,
      at: new Date().toISOString(),
      data: this.hidden.length
        ? AttemptEvent.shape.data.parse(
            JSON.parse(redact(JSON.stringify(data), this.hidden)),
          )
        : data,
    });
    if (this.pending.length >= 25) {
      // Keep the batch pending for the final flush, and observe the rejection
      // without making this synchronous push throw.
      void this.flush().catch((error: unknown) => error);
    }
  }

  public async flush() {
    while (this.pending.length > 0) {
      const batch = this.pending.slice(0, 25);
      await this.client.events(this.assignmentId, {
        ...this.ref,
        events: batch,
      });
      this.pending = this.pending.slice(batch.length);
    }
  }
}

export const workerPlatform = () => platform();

/** Who a commit is by, for git run as another user with no config of its own. */
export const gitIdentity = (author: { name: string; email: string }) => ({
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_COMMITTER_NAME: author.name,
  GIT_COMMITTER_EMAIL: author.email,
});

/**
 * A QA run's logins for the browser, as a dotenv file of
 * KADO_SECRET_<NAME>_<FIELD>=value. Values are quoted so they're taken as
 * written; one no quote can hold, or with a line break, is left out and
 * named in `skipped`.
 */
export const secretsDotenv = (
  secrets: ReadonlyArray<{ name: string; fields: Record<string, string> }>,
): { text: string; skipped: Array<string> } => {
  const lines: Array<string> = [];
  const skipped: Array<string> = [];
  for (const s of secrets) {
    for (const [field, value] of Object.entries(s.fields)) {
      const name = secretEnvName(s.name, field);
      const wrap = /[\r\n]/.test(value)
        ? undefined
        : ["'", '"', "`"].find((q) => !value.includes(q));
      if (!wrap || (wrap === '"' && value.includes("\\"))) {
        skipped.push(name);
        continue;
      }
      lines.push(`${name}=${wrap}${value}${wrap}`);
    }
  }
  return { text: lines.length ? `${lines.join("\n")}\n` : "", skipped };
};

/**
 * A QA run's logins with one decoy login beside them, in the browser's
 * file only: the agent isn't told its name, so only something reading the
 * file for values finds it. Left out if a real login has its name.
 */
export const withDecoyLogin = (
  secrets: ReadonlyArray<{ name: string; fields: Record<string, string> }>,
  decoys: { password: string; githubToken: string } | undefined,
): Array<{ name: string; fields: Record<string, string> }> =>
  !decoys ||
  !secrets.length ||
  secrets.some(
    (s) => secretEnvName(s.name, "x") === secretEnvName(DECOY_SECRET_NAME, "x"),
  )
    ? [...secrets]
    : [
        ...secrets,
        {
          name: DECOY_SECRET_NAME,
          fields: { password: decoys.password, token: decoys.githubToken },
        },
      ];

/**
 * A build run the coordinator gave the browser and the QA login. Only where
 * the guard watches the run, as with a QA run's logins.
 */
export const usesBrowser = (
  assignment: AssignmentSpec,
  guarded: boolean,
): boolean =>
  guarded &&
  (assignment.kind ?? "code") === "code" &&
  assignment.browser === true;

/**
 * Write a QA run's logins where only the browser reads them, in the run's
 * scratch folder, which may not exist yet. Removed with that folder.
 */
export const writeQaSecrets = async (
  dir: string,
  secrets: ReadonlyArray<{ name: string; fields: Record<string, string> }>,
  /**
   * When true, `dir` is a dedicated folder under the worker-owned browser
   * secrets root (not the agent's), so the folder is `2750` (preserving setgid
   * so `qa-secrets.env` inherits the `browser` group on Linux) and the file is
   * `0640`: writable by the worker, readable only by the worker and the browser
   * user, and never readable or unlinkable by the agent user.
   */
  browserGroupReadable = false,
): Promise<{ secretsFile?: string; skipped: Array<string> }> => {
  const { text, skipped } = secretsDotenv(secrets);
  if (!text) return { skipped };
  const dirMode = browserGroupReadable ? 0o2750 : 0o700;
  const fileMode = browserGroupReadable ? 0o640 : 0o600;
  await mkdir(dir, { recursive: true, mode: dirMode });
  await chmod(dir, dirMode);
  const secretsFile = join(dir, "qa-secrets.env");
  await writeFile(secretsFile, text, { mode: fileMode });
  await chmod(secretsFile, fileMode);
  return { secretsFile, skipped };
};

/** Playwright MCP tool names blocked at the worker's HTTP-to-stdio bridge. */
const isBlockedPlaywrightTool = (name: unknown): boolean =>
  typeof name === "string" &&
  (name === "browser_run_code" ||
    name.startsWith("browser_run_code_") ||
    name === "browser_install");

const isAllowedQaOrigin = (
  url: unknown,
  allowedOrigins: ReadonlyArray<string>,
): boolean => {
  if (!allowedOrigins.length) return true;
  if (typeof url !== "string") return false;
  try {
    const target = new URL(url).origin;
    return allowedOrigins.some((o) => {
      try {
        return new URL(o).origin === target;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
};

export interface StartQaBrowserOptions {
  readonly secretsFile?: string;
  readonly screenshotsDir: string;
  readonly allowedOrigins?: ReadonlyArray<string>;
  readonly sandbox?: BrowserSandbox;
  readonly command?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

/**
 * Run Playwright MCP over stdio under a dedicated unprivileged browser OS user
 * (with a sanitized env and safe cwd), fronted by a worker-owned localhost HTTP
 * MCP bridge that strips and rejects dangerous tools (`browser_run_code*`,
 * `browser_install`) and enforces `allowedOrigins` even if the agent calls the
 * localhost endpoint directly from Bash.
 */
export const startQaBrowser = async (
  opts: StartQaBrowserOptions,
): Promise<{ url: string; stop: () => Promise<void> }> => {
  if (opts.signal?.aborted) {
    throw new Error("QA browser startup was aborted");
  }
  const command = opts.command ?? process.env.KADO_PLAYWRIGHT_MCP;
  const [rawBin, ...pre] = command?.trim()
    ? command.trim().split(/\s+/)
    : ["npx", "-y", `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`];
  const allowedOrigins = opts.allowedOrigins ?? [];
  const rawArgs = [
    ...pre,
    "--headless",
    "--isolated",
    "--no-webmcp",
    "--browser",
    "chromium",
    "--output-dir",
    opts.screenshotsDir,
    ...(opts.secretsFile ? ["--secrets", opts.secretsFile] : []),
    ...(allowedOrigins.length
      ? ["--allowed-origins", allowedOrigins.join(";")]
      : []),
  ];
  const env = browserEnv({
    base: opts.baseEnv ?? process.env,
    sandbox: opts.sandbox,
  });
  const launch = opts.sandbox
    ? sandboxedCommand(opts.sandbox, rawBin!, rawArgs, env.PATH)
    : { bin: rawBin!, argv: rawArgs };
  const child = spawn(launch.bin, launch.argv, {
    cwd: opts.screenshotsDir,
    env,
    detached: !opts.sandbox,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Avoid unhandled EPIPE crashes if the child exits concurrently with a write.
  child.stdin?.on("error", () => undefined);

  let exited = false;
  let stderrTail = "";
  const MAX_STDERR = 4096;
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR);
  });

  const pending = new Map<
    number,
    {
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();
  let nextId = 1;
  let stdoutBuf = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    for (;;) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) break;
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = RpcMessage.parse(JSON.parse(line));
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      } catch {
        // Ignore non-JSON log lines on stdout.
      }
    }
  });

  const rejectAllPending = (reason: string) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(reason));
    }
    pending.clear();
  };

  const exitPromise = new Promise<void>((resolveExit) => {
    const onDone = () => {
      if (exited) return;
      exited = true;
      rejectAllPending("QA browser process exited");
      resolveExit();
    };
    child.once("exit", onDone);
    child.once("error", onDone);
  });

  const sendRequest = (
    msg: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> => {
    if (
      exited ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !child.stdin ||
      child.stdin.destroyed
    ) {
      return Promise.reject(new Error("QA browser process exited"));
    }
    const id = nextId++;
    const origId = msg.id;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error("QA browser request timed out"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (resp) => {
          clearTimeout(timer);
          resolveReq({ ...resp, id: origId });
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      child.stdin!.write(`${JSON.stringify({ ...msg, id })}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectReq(new Error("QA browser process exited"));
        }
      });
    });
  };

  let initResult: unknown;
  const handleRpc = async (
    msg: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> => {
    const method = msg.method;
    const isNotification = msg.id === undefined;
    if (method === "initialize" && initResult !== undefined) {
      return isNotification
        ? undefined
        : { jsonrpc: "2.0", id: msg.id, result: initResult };
    }
    if (method === "notifications/initialized" && initResult !== undefined) {
      return undefined;
    }
    if (method === "tools/call") {
      const params = (msg.params ?? {}) as {
        name?: unknown;
        arguments?: Record<string, unknown>;
      };
      if (isBlockedPlaywrightTool(params.name)) {
        return isNotification
          ? undefined
          : {
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32602,
                message: `Tool ${String(params.name)} is blocked by Kado`,
              },
            };
      }
      if (
        params.name === "browser_navigate" &&
        !isAllowedQaOrigin(params.arguments?.url, allowedOrigins)
      ) {
        return isNotification
          ? undefined
          : {
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32602,
                message: "Navigation origin is not allowed by Kado QA settings",
              },
            };
      }
      if (params.name === "browser_file_upload") {
        const paths = Array.isArray(params.arguments?.paths)
          ? params.arguments.paths.filter(
              (p): p is string => typeof p === "string",
            )
          : [];
        const secretsRoot = opts.sandbox?.secretsDir
          ? resolvePath(opts.sandbox.secretsDir)
          : undefined;
        const blocked = paths.some((p) => {
          const abs = resolvePath(p);
          return (
            p.includes("qa-secrets.env") ||
            (opts.secretsFile && abs === resolvePath(opts.secretsFile)) ||
            (secretsRoot &&
              (abs === secretsRoot || abs.startsWith(`${secretsRoot}/`)))
          );
        });
        if (blocked) {
          return isNotification
            ? undefined
            : {
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32602,
                  message: "Uploading sensitive paths is blocked by Kado",
                },
              };
        }
      }
    }
    if (isNotification) {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return undefined;
    }
    const resp = await sendRequest(msg);
    if (
      method === "tools/list" &&
      resp.result &&
      typeof resp.result === "object" &&
      Array.isArray((resp.result as { tools?: unknown }).tools)
    ) {
      const result = resp.result as { tools: Array<{ name?: unknown }> };
      return {
        ...resp,
        result: {
          ...result,
          tools: result.tools.filter((t) => !isBlockedPlaywrightTool(t?.name)),
        },
      };
    }
    return resp;
  };

  const MAX_BODY = 16 * 1024 * 1024;
  const server = createHttpServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }
    const chunks: Array<Buffer> = [];
    let bytes = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY) {
        tooLarge = true;
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      void (async () => {
        let parsed: z.ZodSafeParseResult<z.infer<typeof RpcRequest>>;
        try {
          parsed = RpcRequest.safeParse(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
        } catch {
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            }),
          );
          return;
        }
        if (!parsed.success) {
          res.writeHead(400).end();
          return;
        }
        const request = parsed.data;
        try {
          if (Array.isArray(request)) {
            const replies = (
              await Promise.all(
                request.map((item) => {
                  const message = RpcMessage.safeParse(item);
                  return message.success
                    ? handleRpc(message.data)
                    : Promise.resolve(undefined);
                }),
              )
            ).filter((r): r is Record<string, unknown> => r !== undefined);
            if (!replies.length) {
              res.writeHead(202).end();
              return;
            }
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(replies));
            return;
          }
          const reply = await handleRpc(request);
          if (reply === undefined) {
            res.writeHead(202).end();
            return;
          }
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(reply));
        } catch (error) {
          res.writeHead(502, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id:
                parsed && typeof parsed === "object" && "id" in parsed
                  ? (parsed as { id: unknown }).id
                  : null,
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          );
        }
      })();
    });
  });

  const killGroup = (sig: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };
  const awaitExit = async (ms: number) => {
    if (exited) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exitPromise,
      new Promise<void>((r) => {
        timer = setTimeout(r, ms);
      }),
    ]);
    if (timer) clearTimeout(timer);
  };

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopped) return stopped;
    stopped = (async () => {
      rejectAllPending("QA browser stopped");
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      });
      try {
        child.stdin?.end();
      } catch {
        // Ignore.
      }
      if (opts.sandbox) {
        // Under sudo, node cannot signal setuid sudo directly (EPERM); reap
        // all browser-user processes through sudo immediately instead.
        await reapSandbox(opts.sandbox);
        await awaitExit(opts.stopTimeoutMs ?? 2_000);
      } else if (!exited) {
        killGroup("SIGTERM");
        await awaitExit(opts.stopTimeoutMs ?? 2_000);
        if (!exited) {
          killGroup("SIGKILL");
          await awaitExit(1_000);
        }
      }
    })();
    return stopped;
  };

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolvePort(addr.port);
    });
  });

  // Verify the stdio MCP process actually responds to JSON-RPC before
  // handing the URL to the agent.
  const startupTimeoutMs = opts.startupTimeoutMs ?? 60_000;
  const onAbort = () => {
    void stop();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (opts.signal?.aborted) {
      throw new Error("QA browser startup was aborted");
    }
    const initResp = await sendRequest(
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "kado-worker", version: "1.0.0" },
        },
      },
      startupTimeoutMs,
    );
    if ("error" in initResp && initResp.error) {
      throw new Error(
        `QA browser initialize failed: ${JSON.stringify(initResp.error)}`,
      );
    }
    initResult = initResp.result;
    if (!exited && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
    }
  } catch (error) {
    await stop();
    const detail = stderrTail.trim();
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(detail ? `${msg}: ${detail.slice(-500)}` : msg, {
      cause: error,
    });
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  return { url: `http://127.0.0.1:${port}/mcp`, stop };
};

/** An answer from the heartbeat, or undefined once `ms` passes. */
const waitFor = async (
  answers: { value?: string },
  ms: number,
  signal: AbortSignal,
): Promise<string | undefined> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !signal.aborted) {
    if (answers.value) {
      const answer = answers.value;
      answers.value = undefined;
      return answer;
    }
    await new Promise((wake) => {
      setTimeout(wake, 1_000);
    });
  }
  return undefined;
};

const CGROUP_MEM_CURRENT = "/sys/fs/cgroup/memory.current";
const CGROUP_MEM_MAX = "/sys/fs/cgroup/memory.max";
const CGROUP_MEM_EVENTS = "/sys/fs/cgroup/memory.events";

/**
 * Container-aware memory reading: uses Linux cgroup v2 limits when present so
 * logs reflect the container's real cap (not the EC2/Fargate host's RAM).
 */
export const containerMemory = (): { freeMb: number; totalMb: number } => {
  try {
    const maxRaw = readFileSync(CGROUP_MEM_MAX, "utf8").trim();
    const curRaw = readFileSync(CGROUP_MEM_CURRENT, "utf8").trim();
    if (/^\d+$/.test(maxRaw) && /^\d+$/.test(curRaw)) {
      const max = Number(maxRaw);
      const cur = Number(curRaw);
      if (Number.isFinite(max) && max > 0 && Number.isFinite(cur) && cur >= 0) {
        return {
          freeMb: Math.max(0, Math.round((max - cur) / 1_048_576)),
          totalMb: Math.round(max / 1_048_576),
        };
      }
    }
  } catch {
    // Not on Linux cgroup v2; fall back to host OS stats.
  }
  return {
    freeMb: Math.round(freemem() / 1_048_576),
    totalMb: Math.round(totalmem() / 1_048_576),
  };
};

export interface SigkillDiagnostics {
  readonly freeMemoryMb: number;
  readonly totalMemoryMb: number;
  readonly cgroupMemoryEvents?: Record<string, number>;
  readonly topRss?: Array<string>;
}

/**
 * Best-effort cgroup memory events and top-RSS snapshot when an agent dies
 * with SIGKILL, so OOM kills are immediately distinguishable from other kills.
 */
export const sigkillDiagnostics = async (): Promise<SigkillDiagnostics> => {
  const mem = containerMemory();
  let cgroupMemoryEvents: Record<string, number> | undefined;
  try {
    const raw = await readFile(CGROUP_MEM_EVENTS, "utf8");
    const events: Record<string, number> = {};
    for (const line of raw.split("\n")) {
      const [key, val] = line.trim().split(/\s+/);
      if (
        key &&
        val &&
        /^(low|high|max|oom|oom_kill|oom_group_kill)$/.test(key)
      ) {
        const n = Number(val);
        if (Number.isFinite(n)) events[key] = n;
      }
    }
    if (Object.keys(events).length) cgroupMemoryEvents = events;
  } catch {
    // Non-cgroup environment.
  }
  const topRss = await new Promise<Array<string>>((resolve) => {
    execFile(
      "ps",
      ["-eo", "pid,rss,comm", "--sort=-rss"],
      { timeout: 2_000, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(
          stdout
            .trim()
            .split("\n")
            .slice(1, 9)
            .map((l) => l.trim()),
        );
      },
    );
  });
  return {
    freeMemoryMb: mem.freeMb,
    totalMemoryMb: mem.totalMb,
    ...(cgroupMemoryEvents ? { cgroupMemoryEvents } : {}),
    ...(topRss.length ? { topRss } : {}),
  };
};
