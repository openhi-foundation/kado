import { access, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "@kado/agents";
import { AgentsConfig } from "@kado/agents";
import { JsonValue, ModelSize, TierModels, WorkerKind } from "@kado/protocol";
import { z } from "zod";
import { writePrivateFile } from "./private-file";

export const WORKER_VERSION = "0.1.0";

export const RepositoryConfig = z.strictObject({
  /**
   * A local clone the worker reads from; Kado never pushes from here. A
   * cloud worker leaves it out and clones from the claim's checkout.
   */
  path: z.string().optional(),
});
export type RepositoryConfig = z.infer<typeof RepositoryConfig>;

export const LocalModelConfig = z.strictObject({
  baseUrl: z.url(),
  model: z.string(),
  /** What the server speaks; OpenAI's API unless the agent is Claude Code. */
  api: z.enum(["openai", "anthropic"]).optional(),
  /** An environment variable holding a key, for a server that wants one. */
  apiKeyEnv: z.string().optional(),
});
export type LocalModelConfig = z.infer<typeof LocalModelConfig>;

const ContainerProxyConfig = z.strictObject({
  url: z.url(),
  noProxy: z.string().optional(),
  network: z.string().optional(),
});

const ContainerEgressConfig = z.union([
  z.literal(false),
  z.strictObject({
    enforce: z.boolean().optional(),
    image: z.string().optional(),
  }),
]);

const ContainerConfig = z.union([
  z.literal(false),
  z.strictObject({
    runtime: z.string().optional(),
    image: z.string().optional(),
    proxy: ContainerProxyConfig.optional(),
    egress: ContainerEgressConfig.optional(),
  }),
]);

/** `~/.kado/worker.json`, as `kado worker enroll` and `set` write it. */
export const WorkerConfig = z.strictObject({
  /** Laptops use their owner's clones; cloud workers use checkouts. */
  kind: WorkerKind.optional(),
  coordinatorUrl: z.url(),
  workerId: z.string(),
  token: z.string(),
  machineName: z.string(),
  repositories: z.record(z.string(), RepositoryConfig),
  capabilities: z.array(z.string()).readonly().optional(),
  commitAuthor: z
    .strictObject({
      name: z.string(),
      email: z.email({ pattern: z.regexes.html5Email }),
    })
    .optional(),
  maxRunMs: z.int().positive().optional(),
  /**
   * Run each repository's own setup (.kado/setup.sh, or its devcontainer's
   * postCreateCommand) before the agent. Cloud workers always do; a laptop
   * already has its owner's setup, so only when asked.
   */
  runSetup: z.boolean().optional(),
  /**
   * How long a run that asked a question keeps its machine waiting for the
   * answer before saving its work and letting the machine go. Ten minutes
   * unless set.
   */
  questionHoldMs: z.int().positive().optional(),
  /** Per-agent settings: binary path, model, permission mode or sandbox. */
  agents: AgentsConfig.optional(),
  /**
   * Each agent's model per tier (small, medium, large), so a request's
   * tier picks a model this machine's agent has. Cloud pools get theirs
   * from the pool.
   */
  models: z.record(z.string(), TierModels).optional(),
  /** The largest tier this machine runs. */
  maxTier: ModelSize.optional(),
  /** Organizations whose Slack conversations this laptop answers. */
  conversationsFor: z.array(z.string()).readonly().optional(),
  /**
   * Tooling this machine has for roles that need it, such as browser or
   * figma, said in each claim.
   */
  tooling: z.array(z.string()).readonly().optional(),
  /**
   * The organization models (by name or id) this machine offers to run,
   * when it narrows them; left out, any whose agent it has. Its local
   * model is offered on its own.
   */
  offers: z.array(z.string()).readonly().optional(),
  /**
   * A cloud container started for a role's own image: that image
   * (KADO_IMAGE), so it takes only that role's work.
   */
  image: z.string().optional(),
  /**
   * How a pool member runs tasks in containers: the runtime's command
   * (docker unless set; OrbStack's docker works too) and the default
   * image when a role names none (kado-worker:local, built from Kado's
   * worker Dockerfile, unless set). `false` turns containers off, and a
   * pool member then takes no work.
   */
  container: ContainerConfig.optional(),
  /**
   * Models served on this machine, per agent, for local work in a pool:
   * `{ "opencode": { "baseUrl": "http://localhost:11434/v1", "model":
   * "qwen3.8:27b" } }`. Any OpenAI-compatible server works for OpenCode
   * (Ollama, Unsloth, LM Studio, vLLM); Claude Code takes an
   * Anthropic-compatible one with `"api": "anthropic"`.
   */
  localModels: z.record(z.string(), LocalModelConfig).optional(),
  /** The agent local work runs with; OpenCode when it has a model here. */
  localAgent: z.string().optional(),
  /**
   * The machine-wide lock on this computer's accelerator, shared with other
   * jobs such as model training: held by someone else, the worker takes
   * nothing; while a local-model run goes, the worker holds it. `false`
   * turns it off. Only for machines with `localModels`.
   */
  accelerator: z
    .union([z.literal(false), z.strictObject({ lock: z.string().optional() })])
    .optional(),
  /** More lock files that pause the worker while someone holds them. */
  pause: z
    .strictObject({ whileLocked: z.array(z.string()).readonly().optional() })
    .optional(),
  /** Use this computer's local claude login when no model key is set. */
  claudeLogin: z.boolean().optional(),
});
export type WorkerConfig = z.infer<typeof WorkerConfig>;

export const kadoHome = (): string =>
  process.env.KADO_HOME ?? join(homedir(), ".kado");

const pathExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Kado was called Kanbot: move a machine's ~/.kanbot to ~/.kado once, so
 * its enrolment and settings carry over. Returns whether it moved.
 */
export const moveOldHome = async (): Promise<boolean> => {
  if (process.env.KADO_HOME) {
    return false;
  }

  const old = join(homedir(), ".kanbot");
  const home = kadoHome();

  if ((await pathExists(home)) || !(await pathExists(old))) {
    return false;
  }

  await rename(old, home);

  return true;
};

export const workerConfigPath = (home = kadoHome()) =>
  join(home, "worker.json");

export const readWorkerConfig = async (
  home = kadoHome(),
): Promise<WorkerConfig> => {
  const path = workerConfigPath(home);

  try {
    return WorkerConfig.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) {
      throw new Error(
        `this computer is not enrolled (no ${path}); run kado worker enroll`,
        { cause: error },
      );
    }

    throw error;
  }
};

/**
 * The worker token is a credential, so the file is readable by its owner only.
 */
export const writeWorkerConfig = async (
  config: WorkerConfig,
  home = kadoHome(),
): Promise<string> => {
  const path = workerConfigPath(home);

  await writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);

  return path;
};

/**
 * Validate configured adapter settings against each registered adapter's own
 * `validateConfig()` contract, rejecting unknown agent ids and malformed values.
 */
export const validateWorkerAdapters = (
  config: WorkerConfig,
  adapters: ReadonlyArray<Pick<AgentAdapter, "id" | "validateConfig">>,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly problems: string[] } => {
  const adapterById = new Map(adapters.map((a) => [a.id, a]));
  const agents = config.agents ?? {};

  const problems = Object.entries(agents).flatMap(([id, raw]) => {
    if (raw === undefined) {
      return [];
    }

    const adapter = adapterById.get(id);

    if (!adapter) {
      return [`${id}: unknown agent adapter`];
    }

    const parsed = z.record(z.string(), JsonValue).safeParse(raw);

    if (!parsed.success) {
      return [`${id}: expected a configuration object`];
    }

    const check = adapter.validateConfig(parsed.data);

    return check.ok ? [] : check.problems.map((p) => `${id}: ${p}`);
  });

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
};
