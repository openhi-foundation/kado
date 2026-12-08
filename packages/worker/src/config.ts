import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentsConfig } from "@kado/agents";
import type { ModelTier, TierModels } from "@kado/protocol";

export const WORKER_VERSION = "0.1.0";

export interface RepositoryConfig {
  /**
   * A local clone the worker reads from; Kado never pushes from here. A
   * cloud worker leaves it out and clones from the claim's checkout.
   */
  readonly path?: string;
}

export interface WorkerConfig {
  /** Laptops use their owner's clones; cloud workers use checkouts. */
  readonly kind?: "laptop" | "cloud";
  readonly coordinatorUrl: string;
  readonly workerId: string;
  readonly token: string;
  readonly machineName: string;
  readonly repositories: Record<string, RepositoryConfig>;
  readonly capabilities?: ReadonlyArray<string>;
  readonly commitAuthor?: { name: string; email: string };
  readonly maxRunMs?: number;
  /**
   * Run each repository's own setup (.kado/setup.sh, or its devcontainer's
   * postCreateCommand) before the agent. Cloud workers always do; a laptop
   * already has its owner's setup, so only when asked.
   */
  readonly runSetup?: boolean;
  /**
   * How long a run that asked a question keeps its machine waiting for the
   * answer before saving its work and letting the machine go. Ten minutes
   * unless set.
   */
  readonly questionHoldMs?: number;
  /** Per-agent settings: binary path, model, permission mode or sandbox. */
  readonly agents?: AgentsConfig;
  /**
   * Each agent's model per tier (small, standard, large), so a request's
   * tier picks a model this machine's agent has. Cloud pools get theirs
   * from the pool.
   */
  readonly models?: Record<string, TierModels>;
  /** The largest tier this machine runs. */
  readonly maxTier?: ModelTier;
  /** Organizations whose Slack conversations this laptop answers. */
  readonly conversationsFor?: ReadonlyArray<string>;
  /**
   * Tooling this machine has for roles that need it, such as browser or
   * figma, said in each claim.
   */
  readonly tooling?: ReadonlyArray<string>;
  /**
   * The organization models (by name or id) this machine offers to run,
   * when it narrows them; left out, any whose agent it has. Its local
   * model is offered on its own.
   */
  readonly offers?: ReadonlyArray<string>;
  /**
   * A cloud container started for a role's own image: that image
   * (KADO_IMAGE), so it takes only that role's work.
   */
  readonly image?: string;
  /**
   * How a pool member runs tasks in containers: the runtime's command
   * (docker unless set; OrbStack's docker works too) and the default
   * image when a role names none (kado-worker:local, built from Kado's
   * worker Dockerfile, unless set). `false` turns containers off, and a
   * pool member then takes no work.
   */
  readonly container?:
    | false
    | {
        readonly runtime?: string;
        readonly image?: string;
        /**
         * An egress proxy the laptop's worker container goes through, such
         * as a Squid sidecar on the same container network.
         */
        readonly proxy?: {
          readonly url: string;
          readonly noProxy?: string;
          readonly network?: string;
        };
        /**
         * Kado's egress proxy sidecar, started next to the worker container
         * with the Kado org's allowlist when no `proxy` is set. On unless
         * `false`; it only logs until `enforce` is true. `image` is the
         * sidecar's (kado-egress:local unless set).
         */
        readonly egress?:
          false | { readonly enforce?: boolean; readonly image?: string };
      };
  /**
   * Models served on this machine, per agent, for local work in a pool:
   * `{ "opencode": { "baseUrl": "http://localhost:11434/v1", "model":
   * "qwen3.8:27b" } }`. Any OpenAI-compatible server works for OpenCode
   * (Ollama, Unsloth, LM Studio, vLLM); Claude Code takes an
   * Anthropic-compatible one with `"api": "anthropic"`.
   */
  readonly localModels?: Record<string, LocalModelConfig>;
  /** The agent local work runs with; OpenCode when it has a model here. */
  readonly localAgent?: string;
  /**
   * The machine-wide lock on this computer's accelerator, shared with other
   * jobs such as model training: held by someone else, the worker takes
   * nothing; while a local-model run goes, the worker holds it. `false`
   * turns it off. Only for machines with `localModels`.
   */
  readonly accelerator?: false | { readonly lock?: string };
  /** More lock files that pause the worker while someone holds them. */
  readonly pause?: { readonly whileLocked?: ReadonlyArray<string> };
}

export interface LocalModelConfig {
  readonly baseUrl: string;
  readonly model: string;
  /** What the server speaks; OpenAI's API unless the agent is Claude Code. */
  readonly api?: "openai" | "anthropic";
  /** An environment variable holding a key, for a server that wants one. */
  readonly apiKeyEnv?: string;
}

export const kadoHome = (): string =>
  process.env.KADO_HOME ?? join(homedir(), ".kado");

/**
 * Kado was called Kanbot: move a machine's ~/.kanbot to ~/.kado once, so
 * its enrolment and settings carry over. Returns whether it moved.
 */
export const moveOldHome = async (): Promise<boolean> => {
  if (process.env.KADO_HOME) return false;
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  const old = join(homedir(), ".kanbot");
  const home = kadoHome();
  if ((await exists(home)) || !(await exists(old))) return false;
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
    return JSON.parse(await readFile(path, "utf8")) as WorkerConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `this computer is not enrolled (no ${path}); run kado worker enroll`,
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
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(path, 0o600);
  return path;
};
