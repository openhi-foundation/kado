import type {
  AssignmentKind,
  AssignmentSpec,
  HookEventName,
  JsonValue,
  PhasePermissions,
  Usage,
} from "@kado/protocol";
import type { z } from "zod";
import type { HookEndpointConfig } from "./hooks/protocol";
import type { LocalModel } from "./local";
import type { AgentSandbox } from "./sandbox";

/**
 * What an adapter declares it can do. Resume is a declared capability, never
 * an assumption; an adapter that cannot resume leaves partial work in the
 * workspace for reconciliation.
 */
export interface AdapterCapabilities {
  readonly coding: boolean;
  readonly resume: boolean;
  readonly inputRequests: boolean;
  readonly cancellation: boolean;
  /**
   * Can test a running app in a headless browser and take screenshots, for
   * QA runs. Absent means no; such adapters never get QA work.
   */
  readonly qa?: boolean;
  /**
   * Runs Kado's guard before each of the agent's own tool calls (a hook
   * the agent can't change). Absent means no: such an agent never runs
   * where a run holds secrets.
   */
  readonly guardHooks?: boolean;
  /**
   * Supports Kado's central hook protocol across lifecycle events (nudges,
   * skill injections, phase-permission enforcement, and stop gates).
   */
  readonly centralHooks?: boolean;
  /** Canonical hook events this adapter emits to the central hook engine. */
  readonly hookEvents?: ReadonlyArray<HookEventName>;
  /** Can inject hook guidance/skills back into the agent's context window. */
  readonly contextInjection?: boolean;
  /** Runs Kado's hook integration via a native plugin rather than command shims. */
  readonly pluginDriven?: boolean;
}

export interface Discovery {
  readonly installed: boolean;
  /** As reported by the tool. Never invented. */
  readonly version?: string;
  readonly detail?: string;
}

export interface AdapterEvent {
  readonly type: string;
  readonly data?: Record<string, JsonValue>;
}

export interface RunContext {
  readonly assignment: AssignmentSpec;
  /** The isolated workspace the agent may change. */
  readonly workdir: string;
  readonly signal: AbortSignal;
  readonly emit: (event: AdapterEvent) => void;
  /** Added to the agent's environment, such as the notes lookup's token. */
  readonly env?: Record<string, string>;
  /**
   * Carry on an earlier session instead of starting one: the agent asked a
   * question and `prompt` is the answer. Only for adapters that can resume.
   */
  readonly resume?: { readonly sessionId: string; readonly prompt: string };
  /** The model for this run, from the request's tier; the adapter's own setting otherwise. */
  readonly model?: string;
  /** Extra tools the agent may use without asking, and tools it may not use. */
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  /** Images the task came with, saved outside the workspace. */
  readonly attachments?: Attachments;
  /**
   * How the repositories' tools and setup went, for the prompt, and whether
   * this is Kado's own image (which says what it has) or someone's laptop.
   */
  readonly environment?: {
    readonly lines: ReadonlyArray<string>;
    readonly managed: boolean;
    /** Commands the repositories' `.claude/settings.json` denies. */
    readonly denied?: ReadonlyArray<string>;
  };
  /** A QA run: where screenshots go, and the logins it was given. */
  readonly qa?: QaContext;
  /**
   * A build run without the QA browser: a folder outside the workspace for
   * screenshots the agent took itself (of a local preview, say). Kado
   * attaches the PNG, JPEG and WebP files in it to the PR.
   */
  readonly screenshotsDir?: string;
  /**
   * A run on this machine's own model server, over the adapter's
   * configured provider and `model`.
   */
  readonly localModel?: LocalModel;
  /** A folder outside the workspace for this run's own files, removed after. */
  readonly scratchDir?: string;
  /**
   * Run the agent in a container instead of on the host: a self-hosted
   * worker's runs go in their role's image.
   */
  readonly container?: ContainerRun;
  /**
   * Run the agent as this unprivileged user, apart from the worker: Kado's
   * worker image, in the cloud and on laptops.
   */
  readonly sandbox?: AgentSandbox;
  /**
   * Where the agent's model access comes from. "proxy": the run's env
   * points it at the worker's model proxy, and no key in the worker's
   * environment reaches it. Left out, the keys in the worker's environment
   * come along, as on a developer's own computer.
   */
  readonly modelCredentials?: "proxy" | "inherit";
  /**
   * The command the agent's tool calls are checked with first: the
   * worker's guard hook, with its run's URL. It gets the tool call on
   * stdin and answers allow or deny. Only adapters with `guardHooks` use it.
   */
  readonly guardHook?: string;
  /**
   * Central hook engine endpoint and shim/plugin paths. When present, adapters
   * wire all supported lifecycle events through Kado's central hook bridge.
   */
  readonly hookEndpoint?: HookEndpointConfig;
  /** Active phase metadata and permissions for phase-gated execution. */
  readonly activePhase?: {
    readonly id: string;
    readonly phase: string;
    readonly permissions: PhasePermissions;
  };
  /**
   * Org skills were projected into this run's `.claude/skills` and
   * `.agents/skills` folders. Adapters then turn on the harness settings
   * that keep those skills from running shell before Kado's hooks.
   */
  readonly skillsMaterialized?: boolean;
  /** Concise phase-scoped instructions prepended for the active phase. */
  readonly phaseInstructions?: string;
}

/**
 * How a self-hosted worker runs an agent in a container: the runtime's
 * command (docker, or a compatible one such as OrbStack's), the image, and
 * the host folders mounted at the same paths (the workspace, the run's
 * scratch, the clones its worktrees point at).
 */
export interface ContainerRun {
  readonly bin: string;
  readonly image: string;
  readonly mounts: ReadonlyArray<string>;
  /** Host folders mounted read-only at the same paths. */
  readonly readOnlyMounts?: ReadonlyArray<string>;
  /** uid:gid, so files the agent writes stay the worker's. */
  readonly user?: string;
}

/**
 * What a QA run has: a folder for its screenshots, outside the workspace,
 * and the logins it may use, by name and field. The values are only in
 * `secretsFile`, which the browser reads: the agent types a field's name,
 * KADO_SECRET_<NAME>_<FIELD>, and the browser fills in its value.
 */
export interface QaContext {
  readonly screenshotsDir: string;
  /**
   * The only origins the browser may reach, from the repository's QA
   * settings. Empty or absent, the browser isn't limited.
   */
  readonly allowedOrigins?: ReadonlyArray<string>;
  /** The logins' values for the browser, in dotenv form; absent without logins. */
  readonly secretsFile?: string;
  /**
   * A browser the worker runs over HTTP under a dedicated unprivileged user,
   * separate from both the worker and the agent, so the agent never reads
   * `secretsFile`.
   */
  readonly mcpUrl?: string;
  readonly secrets: ReadonlyArray<{
    readonly name: string;
    readonly fields: ReadonlyArray<string>;
  }>;
}

/** Images saved for the agent to open, and where each was posted. */
export interface Attachments {
  readonly dir: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly name: string;
    readonly from: string;
  }>;
}

/** A file of an agent's saved session, relative to where it keeps them. */
export interface SessionFile {
  readonly path: string;
  readonly content: Buffer;
}

export const RUN_STATUSES = [
  "completed",
  "failed",
  "refused",
  "needs_permission",
  "canceled",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunResult {
  readonly status: RunStatus;
  readonly summary: string;
  /** Session identifier for adapters that can resume. */
  readonly sessionId?: string;
  /**
   * What the run cost and the tokens it used, when the agent says; a run
   * cut short reports what it had used by then, if anything.
   */
  readonly usage?: Usage;
}

export interface ConfigCheck {
  readonly ok: boolean;
  readonly problems: ReadonlyArray<string>;
}

/** Read-only edit tools refused on review, QA, converse, and compact runs. */
export const READ_ONLY_DISALLOWED_TOOLS = [
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
] as const;

/** Web tools a build run with the browser may not use: it browses only the app. */
export const BROWSER_DISALLOWED_TOOLS = ["WebFetch", "WebSearch"] as const;

/**
 * The tools a run of each kind may not use, beyond its permission mode. A
 * QA run browses only the app, so it gets no web tools; a review, QA,
 * converse, or compact run reads and never edits.
 */
export const KIND_DISALLOWED_TOOLS: Partial<
  Record<AssignmentKind, ReadonlyArray<string>>
> = {
  qa: [...READ_ONLY_DISALLOWED_TOOLS, ...BROWSER_DISALLOWED_TOOLS],
  review: READ_ONLY_DISALLOWED_TOOLS,
  converse: READ_ONLY_DISALLOWED_TOOLS,
  compact: READ_ONLY_DISALLOWED_TOOLS,
};

/** Validate an adapter configuration object against its Zod schema. */
export const checkConfig = (
  schema: z.ZodType,
  config: Record<string, JsonValue>,
): ConfigCheck => {
  const parsed = schema.safeParse(config);

  if (parsed.success) {
    return { ok: true, problems: [] };
  }

  return {
    ok: false,
    problems: parsed.error.issues.map((issue) =>
      issue.path.length > 0
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    ),
  };
};

/**
 * Persistent bidirectional transport handle for adapters that support
 * long-lived sessions (e.g. OpenCode serve --stdio, Claude SDK, Codex app-server).
 */
export interface AgentSessionHandle {
  readonly sessionId?: string;
  sendTurn(prompt: string): Promise<RunResult>;
  setPermissions(permissions: PhasePermissions): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Translates Kado's assignment protocol into one agent's supported
 * interface. Supporting another agent means writing one of these, not editing
 * the coordinator.
 */
export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;
  discover(): Promise<Discovery>;
  validateConfig(config: Record<string, JsonValue>): ConfigCheck;
  run(context: RunContext): Promise<RunResult>;
  /** Open a long-lived interactive session handle when supported by the transport. */
  openSession?(context: RunContext): Promise<AgentSessionHandle>;
  /** The session's files, to resume it on another machine. */
  exportSession?(sessionId: string): Promise<Array<SessionFile>>;
  /** Put a session's files back so `run` can resume it in `workdir`. */
  importSession?(
    sessionId: string,
    files: ReadonlyArray<SessionFile>,
    workdir: string,
  ): Promise<void>;
}
