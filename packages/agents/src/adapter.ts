import type { AssignmentSpec, Usage } from "@kado/protocol";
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
}

export interface Discovery {
  readonly installed: boolean;
  /** As reported by the tool. Never invented. */
  readonly version?: string;
  readonly detail?: string;
}

export interface AdapterEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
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

export type RunStatus =
  "completed" | "failed" | "refused" | "needs_permission" | "canceled";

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

/**
 * Translates Kado's assignment protocol into one agent's supported
 * interface. Supporting another agent means writing one of these, not editing
 * the coordinator.
 */
export interface AgentAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;
  discover(): Promise<Discovery>;
  validateConfig(config: Record<string, unknown>): ConfigCheck;
  run(context: RunContext): Promise<RunResult>;
  /** The session's files, to resume it on another machine. */
  exportSession?(sessionId: string): Promise<Array<SessionFile>>;
  /** Put a session's files back so `run` can resume it in `workdir`. */
  importSession?(
    sessionId: string,
    files: ReadonlyArray<SessionFile>,
    workdir: string,
  ): Promise<void>;
}
