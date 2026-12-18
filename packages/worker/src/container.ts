import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { LocalModel } from "@kado/agents";
import { HOST_ALIAS } from "@kado/agents";
import type { ContainerStatus } from "@kado/protocol";
import { z } from "zod";
import type { LocalModelConfig, WorkerConfig } from "./config";

const execFileAsync = promisify(execFile);

/**
 * The image a self-hosted worker runs tasks in when the role names none:
 * Kado's worker image, built on the machine from infra/worker/Dockerfile
 * and tagged this, unless its config names another.
 */
export const DEFAULT_LOCAL_IMAGE = "kado-worker:local";

/**
 * The published multi-arch worker image on GHCR, pulled automatically by
 * `kado worker setup` when no local build is present.
 */
export const PUBLISHED_WORKER_IMAGE =
  "ghcr.io/openhi-foundation/kado-worker:latest";

/** Whether `image` is Kado's own worker image (local build or published). */
export const isKadoWorkerImage = (image: string): boolean =>
  image === DEFAULT_LOCAL_IMAGE ||
  image === PUBLISHED_WORKER_IMAGE ||
  image.startsWith("ghcr.io/openhi-foundation/kado-worker:") ||
  image.startsWith("ghcr.io/openhi-foundation/kado-worker@");

/**
 * Whether the container runtime answers: `docker version` (or a
 * compatible runtime's, such as OrbStack's, which speaks to the same
 * socket) with its server's version.
 */
export const checkContainer = async (
  bin = "docker",
  timeoutMs = 30_000,
  signal?: AbortSignal,
  os: NodeJS.Platform = process.platform,
): Promise<ContainerStatus> => {
  try {
    // Docker Desktop can answer successfully while serving Windows images.
    const format =
      os === "win32"
        ? "{{.Server.Os}} {{.Server.Version}}"
        : "{{.Server.Version}}";
    const { stdout } = await execFileAsync(
      bin,
      ["version", "--format", format],
      { timeout: timeoutMs, ...(signal ? { signal } : {}) },
    );
    if (os === "win32" && !stdout.startsWith("linux ")) {
      return {
        available: false,
        runtime: bin,
        detail:
          "Kado requires Linux containers. Switch Docker Desktop to Linux containers.",
      };
    }
    const version = (
      os === "win32" ? stdout.slice("linux ".length) : stdout
    ).trim();
    const status: ContainerStatus = { available: true, runtime: bin };

    if (version) {
      return { ...status, version: version.slice(0, 64) };
    }

    return status;
  } catch (error) {
    const parsed = z.object({ stderr: z.string() }).safeParse(error);
    const stderr = parsed.success ? parsed.data.stderr.trim() : "";
    const detail =
      stderr || (error instanceof Error ? error.message : String(error));
    const firstLine = detail.trim().split("\n")[0] ?? "";

    return {
      available: false,
      runtime: bin,
      detail: `${bin} didn't answer: ${firstLine}`.slice(0, 500),
    };
  }
};

/**
 * Rewrite a host loopback URL (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`)
 * to `host.docker.internal` so a container can reach a service on the host.
 */
export const forContainerUrl = (url: string): string =>
  url.replace(
    /^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i,
    `$1${HOST_ALIAS}`,
  );

/**
 * A local model as a container reaches it: the server stays on the host,
 * so localhost becomes host.docker.internal.
 */
export const forContainer = (model: LocalModel): LocalModel => ({
  ...model,
  baseUrl: forContainerUrl(model.baseUrl),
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
  // The host and the Linux image must derive the same directory even when
  // they run on different platforms. Keep POSIX backslashes in POSIX names.
  const path = /^[a-z]:[\\/]/i.test(hostPath)
    ? hostPath.replaceAll("\\", "/")
    : hostPath;
  const trimmed = path.replace(/\/+$/, "") || "/";
  const rawName = trimmed.split("/").pop() || "clone";
  const name = rawName.replaceAll(/[^\w.-]/g, "_");
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 12);

  return `${IMAGE_CLONES_DIR}/${hash}-${name}`;
};

/** Model keys a laptop's worker container gets from the person's shell, by name. */
export const LAPTOP_MODEL_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
];

/** Valid shell environment variable name allowed in worker.env and local model keys. */
export const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROTECTED_ENV_PREFIX =
  /^(AWS_|KADO_|PATH$|HOME$|NODE_|BUN_|LD_|HTTPS?_PROXY$|NO_PROXY$)/i;

/**
 * Every name a laptop's worker container takes from the person's shell for
 * its model proxy: the model keys above, and the variable each local model
 * server's key is in (`--api-key-env`). None of them reach the agent.
 */
export const laptopKeyNames = (config: {
  readonly localModels?: Record<
    string,
    Partial<Pick<LocalModelConfig, "apiKeyEnv">>
  >;
}): Array<string> => {
  const custom = Object.values(config.localModels ?? {}).flatMap((m) =>
    m.apiKeyEnv &&
    SAFE_ENV_KEY.test(m.apiKeyEnv) &&
    !PROTECTED_ENV_PREFIX.test(m.apiKeyEnv)
      ? [m.apiKeyEnv]
      : [],
  );

  return [...new Set([...LAPTOP_MODEL_KEYS, ...custom])];
};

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

const proxyEnvArgs = (proxy: EgressProxy | undefined): string[] => {
  if (!proxy) {
    return [];
  }

  const noProxy = [
    "127.0.0.1",
    "localhost",
    ...(proxy.hostThroughProxy ? [] : [HOST_ALIAS]),
    ...(proxy.noProxy ? [proxy.noProxy] : []),
  ].join(",");
  const args = [
    "-e",
    `HTTPS_PROXY=${proxy.url}`,
    "-e",
    `HTTP_PROXY=${proxy.url}`,
    "-e",
    `NO_PROXY=${noProxy}`,
  ];

  if (proxy.enforce !== undefined) {
    args.push("-e", `KADO_EGRESS_ENFORCE=${proxy.enforce ? "1" : "0"}`);
  }

  return args;
};

/**
 * The runtime command that runs `kado worker start` on a laptop inside
 * Kado's worker image: only the worker's state folder, its work volume and
 * the person's configured clones are mounted (never their home), the model
 * keys go by name only, so values never reach the command line, and an
 * egress proxy when there is one. The agent inside runs as its own user.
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
  ...proxyEnvArgs(args.proxy),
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
  T extends Pick<WorkerConfig, "localModels" | "repositories">,
>(
  config: T,
): T => {
  const next: T = { ...config };

  if (config.localModels) {
    next.localModels = Object.fromEntries(
      Object.entries(config.localModels).map(([agent, model]) => [
        agent,
        { ...model, baseUrl: forContainerUrl(model.baseUrl) },
      ]),
    );
  }

  if (config.repositories) {
    next.repositories = Object.fromEntries(
      Object.entries(config.repositories).map(([name, repo]) => [
        name,
        repo.path ? { ...repo, path: containerClonePath(repo.path) } : repo,
      ]),
    );
  }

  return next;
};
