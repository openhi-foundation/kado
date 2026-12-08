import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { LocalModel } from "@kado/agents";
import { HOST_ALIAS } from "@kado/agents";
import type { ContainerStatus } from "@kado/protocol";

/**
 * The image a self-hosted worker runs tasks in when the role names none:
 * Kado's worker image, built on the machine from infra/worker/Dockerfile
 * and tagged this, unless its config names another.
 */
export const DEFAULT_LOCAL_IMAGE = "kado-worker:local";

/**
 * Whether the container runtime answers: `docker version` (or a
 * compatible runtime's, such as OrbStack's, which speaks to the same
 * socket) with its server's version.
 */
export const checkContainer = (
  bin = "docker",
  timeoutMs = 10_000,
): Promise<ContainerStatus> =>
  new Promise((resolve) => {
    execFile(
      bin,
      ["version", "--format", "{{.Server.Version}}"],
      { timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            available: false,
            runtime: bin,
            detail:
              `${bin} didn't answer: ${(stderr || error.message).trim().split("\n")[0]}`.slice(
                0,
                500,
              ),
          });
          return;
        }
        const version = stdout.trim();
        resolve({
          available: true,
          runtime: bin,
          ...(version ? { version: version.slice(0, 64) } : {}),
        });
      },
    );
  });

/**
 * A local model as a container reaches it: the server stays on the host,
 * so localhost becomes host.docker.internal.
 */
export const forContainer = (model: LocalModel): LocalModel => ({
  ...model,
  baseUrl: model.baseUrl.replace(
    /^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i,
    `$1${HOST_ALIAS}`,
  ),
});

/**
 * Inside Kado's worker image: where the worker's own config and journal
 * live (under a home only the worker can enter), and where clones,
 * worktrees and scratch live (which the agent user can reach).
 */
export const IMAGE_STATE_DIR = "/home/node/.kado";
export const IMAGE_WORK_DIR = "/work";

/**
 * Where a laptop's clones are mounted in the worker container: under the
 * worker's own home, which the agent user can't enter. The worker reads
 * them to make its copies; the agent never sees the person's clone, its
 * `.env` files or a token in its `.git/config`.
 */
export const IMAGE_CLONES_DIR = "/home/node/clones";

/**
 * A clone's path inside the worker container: the same on both sides,
 * so the launcher's mount and the worker's config agree.
 */
export const containerClonePath = (hostPath: string): string => {
  const trimmed = hostPath.replace(/\/+$/, "") || "/";
  const name = (trimmed.split("/").pop() || "clone").replace(/[^\w.-]/g, "_");
  return `${IMAGE_CLONES_DIR}/${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}-${name}`;
};

/** Model keys a laptop's worker container gets from the person's shell, by name. */
export const LAPTOP_MODEL_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
];

/**
 * Every name a laptop's worker container takes from the person's shell for
 * its model proxy: the model keys above, and the variable each local model
 * server's key is in (`--api-key-env`). None of them reach the agent.
 */
export const laptopKeyNames = (config: {
  readonly localModels?: Record<string, { readonly apiKeyEnv?: string }>;
}): Array<string> => [
  ...new Set([
    ...LAPTOP_MODEL_KEYS,
    ...Object.values(config.localModels ?? {}).flatMap((m) =>
      // Never a name that would change the worker itself.
      m.apiKeyEnv &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(m.apiKeyEnv) &&
      !/^(AWS_|KADO_|PATH$|HOME$|NODE_|BUN_|LD_|HTTPS?_PROXY$|NO_PROXY$)/i.test(
        m.apiKeyEnv,
      )
        ? [m.apiKeyEnv]
        : [],
    ),
  ]),
];

/**
 * An egress proxy for a laptop's worker container: Phase 3's Squid
 * sidecar. The container joins its network and the worker and agent get
 * the proxy settings.
 */
export interface EgressProxy {
  readonly url: string;
  readonly noProxy?: string;
  /** The container network the proxy is on, such as a compose network. */
  readonly network?: string;
  /**
   * The host's own services (a local model server) are reached through
   * the proxy too: on an internal network there's no other way out.
   */
  readonly hostThroughProxy?: boolean;
  /**
   * Whether the proxy refuses off-list hosts. The worker's guard follows
   * it: while the proxy only logs, so does the guard's egress check.
   * Unset (a proxy the person configured) leaves the guard refusing.
   */
  readonly enforce?: boolean;
}

/**
 * The runtime command that runs `kado worker start` on a laptop inside
 * Kado's worker image: only the worker's state folder, its work volume and
 * the person's configured clones are mounted (never their home), the model
 * keys go by name only, so values never reach the command line, and an
 * egress proxy when there is one. The agent inside runs as its own user.
 *
 * The clones are mounted read-only, under the worker's home where the
 * agent can't go (IMAGE_CLONES_DIR). The worker copies each into a clone
 * of its own in /work and works there (mirrorLocalClone), so nothing run
 * in the container can plant git config or hooks in the person's clone,
 * which their own git would then run on the host, or read files the
 * person keeps beside their code.
 *
 * /work is a named volume, not a host folder: a new volume takes the
 * image's /work (the worker's, shared with the agent's group), whatever
 * uid owns the person's files on the host, which on Linux the container's
 * users can't otherwise write to.
 */
export const workerContainerArgv = (args: {
  readonly image: string;
  /** The host's Kado home, holding worker.json and the journal. */
  readonly stateDir: string;
  /** The volume for clones, worktrees and scratch. */
  readonly workVolume: string;
  /** Configured clones, mounted read-only under IMAGE_CLONES_DIR. */
  readonly clones: ReadonlyArray<string>;
  /** Names set in the launcher's environment to pass on. */
  readonly passEnv: ReadonlyArray<string>;
  readonly proxy?: EgressProxy;
  readonly name?: string;
  /** Arguments after `worker start`, such as --once. */
  readonly startArgs?: ReadonlyArray<string>;
}): Array<string> => [
  "run",
  "--rm",
  "--init",
  ...(args.name ? ["--name", args.name] : []),
  `--add-host=${HOST_ALIAS}:host-gateway`,
  ...(args.proxy?.network ? ["--network", args.proxy.network] : []),
  "-v",
  `${args.stateDir}:${IMAGE_STATE_DIR}`,
  "-v",
  `${args.workVolume}:${IMAGE_WORK_DIR}`,
  ...[...new Set(args.clones)].flatMap((path) => [
    "-v",
    `${path}:${containerClonePath(path)}:ro`,
  ]),
  ...args.passEnv.flatMap((name) => ["-e", name]),
  ...(args.proxy
    ? [
        "-e",
        `HTTPS_PROXY=${args.proxy.url}`,
        "-e",
        `HTTP_PROXY=${args.proxy.url}`,
        "-e",
        `NO_PROXY=${["127.0.0.1", "localhost", ...(args.proxy.hostThroughProxy ? [] : [HOST_ALIAS]), ...(args.proxy.noProxy ? [args.proxy.noProxy] : [])].join(",")}`,
        ...(args.proxy.enforce !== undefined
          ? ["-e", `KADO_EGRESS_ENFORCE=${args.proxy.enforce ? "1" : "0"}`]
          : []),
      ]
    : []),
  "--entrypoint",
  "bun",
  args.image,
  "/app/packages/cli/lib/main.js",
  "worker",
  "start",
  ...(args.startArgs ?? []),
];

/**
 * A laptop's config as its worker sees it inside the image: local model
 * servers on the host are reached as host.docker.internal, and each clone
 * at the path it's mounted at.
 */
export const inContainerConfig = <
  T extends {
    readonly localModels?: Record<string, { readonly baseUrl: string }>;
    readonly repositories?: Record<string, { readonly path?: string }>;
  },
>(
  config: T,
): T => ({
  ...config,
  ...(config.localModels
    ? {
        localModels: Object.fromEntries(
          Object.entries(config.localModels).map(([agent, model]) => [
            agent,
            {
              ...model,
              baseUrl: forContainer({ ...model, model: "" }).baseUrl,
            },
          ]),
        ),
      }
    : {}),
  ...(config.repositories
    ? {
        repositories: Object.fromEntries(
          Object.entries(config.repositories).map(([name, repo]) => [
            name,
            repo.path ? { ...repo, path: containerClonePath(repo.path) } : repo,
          ]),
        ),
      }
    : {}),
});
