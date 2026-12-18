import { resolveHostAdapter } from "./platform/registry";
import type { HostOptions, HostSelection } from "./platform/types";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import {
  MODEL_SIZES,
  sizesUpTo,
  type ContainerStatus,
  type ModelSize,
} from "@kado/protocol";
import {
  checkContainer,
  DEFAULT_LOCAL_IMAGE,
  isKadoWorkerImage,
  listLocalModels,
  PUBLISHED_WORKER_IMAGE,
  type LocalModelConfig,
  type RepositoryConfig,
  type WorkerConfig,
} from "@kado/worker";
import { z } from "zod";

const execFileAsync = promisify(execFile);

/**
 * Local model servers on their usual ports. Each speaks OpenAI's API, so
 * each lists its models at `/v1/models`. Unsloth's server says which port
 * it took when it starts, typically 8000 or 8888
 * (https://unsloth.ai/docs/basics/api); 8000 is also vLLM's, so a server
 * there is named for both.
 */
export const MODEL_SERVERS: ReadonlyArray<{ name: string; port: number }> = [
  { name: "Ollama", port: 11434 },
  { name: "LM Studio", port: 1234 },
  { name: "vLLM or Unsloth", port: 8000 },
  { name: "Unsloth", port: 8888 },
];

export interface FoundServer {
  readonly name: string;
  /** The OpenAI base URL, ending in /v1, as the worker config takes it. */
  readonly baseUrl: string;
  readonly models: ReadonlyArray<string>;
  /** True when the server returned 401/403 and requires an API key. */
  readonly needsAuth?: boolean;
  /** Why it listed no models, such as wanting a key. */
  readonly note?: string;
}

/** Human-readable list of usual local model servers and ports. */
export const formatModelServerList = (
  servers: ReadonlyArray<{ name: string; port: number }> = MODEL_SERVERS,
): string => servers.map((s) => `${s.name} (${s.port})`).join(", ");

/** Scan anonymously. A challenge on a usual port does not identify the intended server. */
export const findModelServers = async (
  options: {
    readonly fetcher?: typeof fetch;
    readonly host?: string;
    readonly servers?: ReadonlyArray<{ name: string; port: number }>;
    readonly timeoutMs?: number;
  } = {},
): Promise<Array<FoundServer>> => {
  const fetcher = options.fetcher ?? fetch;
  const host = options.host ?? "127.0.0.1";
  const found = await Promise.all(
    (options.servers ?? MODEL_SERVERS).map(async ({ name, port }) => {
      const baseUrl = `http://${host}:${port}/v1`;
      return probeServer(name, baseUrl, fetcher, options.timeoutMs);
    }),
  );
  return found.filter((s): s is FoundServer => Boolean(s));
};

/**
 * Normalizes an OpenAI-compatible server base URL so omitting `/v1`
 * (e.g. `http://127.0.0.1:1234`) probes and stores `.../v1`.
 */
export const normalizeModelServerUrl = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.pathname === "" || parsed.pathname === "/") {
    parsed.pathname = "/v1";
  }
  return parsed.toString().replace(/\/+$/, "");
};

/** One server's models, from `/v1/models`; undefined when nothing answers. */
export const probeServer = async (
  name: string,
  baseUrl: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 1_500,
  apiKey?: string,
): Promise<FoundServer | undefined> => {
  let base: string;
  try {
    base = normalizeModelServerUrl(baseUrl);
  } catch {
    return undefined;
  }
  const listed = await listLocalModels(`${base}/models`, {
    apiKey,
    fetcher,
    timeoutMs,
  });
  if (!listed.ok) {
    if (listed.unauthorized) {
      return {
        name,
        baseUrl: base,
        models: [],
        needsAuth: true,
        note: apiKey
          ? "rejected the API key in --api-key-env"
          : `requires a key. Use --local-model-url ${base} --api-key-env <name>`,
      };
    }
    return undefined;
  }
  return { name, baseUrl: base, models: listed.models };
};

/** A command's path on PATH, if it is there and runnable. */
export const findOnPath = async (
  command: string,
  path: string = process.env.PATH ?? "",
  os?: HostSelection,
): Promise<string | undefined> => {
  const paths = resolveHostAdapter(os).paths;
  const name = paths.executableName(command);

  for (const entry of path.split(paths.delimiter)) {
    const dir = paths.normalizePathEntry(entry);

    if (!dir) {
      continue;
    }

    const candidate = join(dir, name);

    try {
      await access(candidate, constants.X_OK);

      return candidate;
    } catch {
      // not here
    }
  }

  return undefined;
};

/** Plain-language guide for each work size, keyed exhaustively by ModelSize. */
export const MODEL_SIZE_GUIDE: Readonly<Record<ModelSize, string>> = {
  tiny: "minimal single-step tasks and quick checks",
  small:
    "routine chores, lint, docs, and small fixes (best fit for local models)",
  medium: "standard multi-file features, reviews, and investigations",
  large:
    "complex architecture, debugging, and high-stakes tasks (recommended for paid models)",
  huge: "the heaviest long-context or frontier-model tasks",
};

/** Default maximum size of work for a computer. */
export const defaultMaxSize = (hasLocalModel: boolean): ModelSize =>
  hasLocalModel ? "small" : "large";

/**
 * Sizes of work a computer takes unless asked: derived directly from
 * `defaultMaxSize` so `--yes` and interactive defaults always agree.
 */
export const defaultSizes = (hasLocalModel: boolean): Array<ModelSize> =>
  sizesUpTo(defaultMaxSize(hasLocalModel));

/** Returns the largest size present in `sizes` according to `MODEL_SIZES` order. */
export const highestSize = (
  sizes: ReadonlyArray<ModelSize>,
): ModelSize | undefined => {
  let maxIndex = -1;
  for (const size of sizes) {
    const idx = MODEL_SIZES.indexOf(size);
    if (idx > maxIndex) maxIndex = idx;
  }
  return maxIndex >= 0 ? MODEL_SIZES[maxIndex] : undefined;
};

/** Where Docker-compatible runtimes keep their socket, by platform. */
export const dockerSockets = (
  os?: HostSelection,
  home: string = homedir(),
): Array<string> => resolveHostAdapter(os).containers.sockets(home);

/** What setup found for running tasks in containers. */
export interface ContainerCheck {
  /** The docker command that answered, or the one tried. */
  readonly runtime?: string;
  readonly status: ContainerStatus;
  /** A runtime's socket, when one is there but no docker command is. */
  readonly socket?: string;
  /** The image tasks run in when a role names none. */
  readonly image: string;
  /** Whether that image is on this computer; unknown without a runtime. */
  readonly imagePresent?: boolean;
  /** What to do next, when something is missing. */
  readonly hints: ReadonlyArray<string>;
}

const exists = async (path: string) => {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

/** Whether `image` is in the runtime's local images. */
export const hasImage = async (
  bin: string,
  image: string,
  timeoutMs = 10_000,
): Promise<boolean> => {
  try {
    await execFileAsync(bin, ["image", "inspect", image], {
      timeout: timeoutMs,
    });
    return true;
  } catch {
    return false;
  }
};

/** Pull `image` with the container runtime; never throws. */
export const pullImage = async (
  bin: string,
  image: string,
  timeoutMs = 300_000,
): Promise<{ ok: boolean; error?: string }> => {
  try {
    await execFileAsync(bin, ["pull", image], { timeout: timeoutMs });
    return { ok: true };
  } catch (error) {
    const parsed = z.object({ stderr: z.string() }).safeParse(error);
    const stderr = parsed.success ? parsed.data.stderr.trim() : "";
    const detail =
      stderr || (error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      error: detail.split("\n")[0] ?? "pull failed",
    };
  }
};

/**
 * Checks whether `image` (or `fallbackPublished` when the default local image
 * isn't built) is already cached in the container runtime without pulling.
 */
export const resolveLocalImage = async (args: {
  readonly runtime: string;
  readonly image: string;
  readonly fallbackPublished?: string;
  readonly inspect?: (bin: string, image: string) => Promise<boolean>;
}): Promise<{ readonly image: string; readonly present: boolean }> => {
  const inspect = args.inspect ?? hasImage;
  if (await inspect(args.runtime, args.image)) {
    return { image: args.image, present: true };
  }
  if (
    args.fallbackPublished &&
    (await inspect(args.runtime, args.fallbackPublished))
  ) {
    return { image: args.fallbackPublished, present: true };
  }
  return { image: args.image, present: false };
};

/**
 * Ensures `image` (or `fallbackPublished` when the local default isn't
 * built) is available in the container runtime, pulling it unless `pull` is false.
 */
export const ensureContainerImage = async (args: {
  readonly runtime: string;
  readonly image: string;
  readonly fallbackPublished?: string;
  readonly pull?: boolean;
  readonly inspect?: (bin: string, image: string) => Promise<boolean>;
  readonly puller?: (
    bin: string,
    image: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly onPullStart?: (image: string) => void;
  readonly hintFor?: (image: string) => string;
}): Promise<{
  readonly image: string;
  readonly present: boolean;
  readonly pulled: boolean;
  readonly hint?: string;
}> => {
  const puller = args.puller ?? pullImage;
  const hintFor = args.hintFor ?? imageHint;
  const cached = await resolveLocalImage({
    runtime: args.runtime,
    image: args.image,
    fallbackPublished: args.fallbackPublished,
    inspect: args.inspect,
  });
  if (cached.present) {
    return { image: cached.image, present: true, pulled: false };
  }
  if (args.pull === false) {
    return {
      image: args.image,
      present: false,
      pulled: false,
      hint: hintFor(args.image),
    };
  }
  const target = args.fallbackPublished ?? args.image;
  args.onPullStart?.(target);
  const pulled = await puller(args.runtime, target);
  if (pulled.ok) {
    return { image: target, present: true, pulled: true };
  }
  const label = args.fallbackPublished
    ? `pull ${args.fallbackPublished} failed`
    : "pull failed";
  return {
    image: args.image,
    present: false,
    pulled: false,
    hint: `${hintFor(args.image)} (${label}: ${pulled.error ?? "unknown error"})`,
  };
};

const firstExisting = async (candidates: readonly string[]) => {
  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }

  return undefined;
};

/** How to get a container runtime on this platform. */
export const runtimeHint = (os?: HostSelection): string =>
  resolveHostAdapter(os).containers.runtimeHint;

/** How to put the default image on this computer. */
export const imageHint = (image: string): string =>
  image === DEFAULT_LOCAL_IMAGE
    ? `the image ${image} isn't on this computer yet. Pull the published image (docker pull ${PUBLISHED_WORKER_IMAGE}), build it from a kado checkout with: docker build --build-arg AGENTS=claude,codex,opencode -f infra/worker/Dockerfile -t ${image} . (or pull the image your operator publishes and tag it: docker pull <image> && docker tag <image> ${image}; or pass --image <image> to use that one instead)`
    : `the image ${image} isn't on this computer yet: docker pull ${image}`;

/**
 * Probe the configured or discovered command, then check the task image.
 */
export const checkContainerRuntime = async (
  options: HostOptions & {
    readonly runtime?: string;
    readonly image?: string;
    /** Published image that also satisfies the default local image when cached. */
    readonly fallbackImage?: string;
    readonly path?: string;
    /** Sockets to look for; the platform's usual ones unless given. */
    readonly sockets?: ReadonlyArray<string>;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly check?: (bin: string) => Promise<ContainerStatus>;
    readonly inspect?: (bin: string, image: string) => Promise<boolean>;
  } = {},
): Promise<ContainerCheck> => {
  const adapter = resolveHostAdapter(options);
  const { os, containers } = adapter;
  const home = options.home ?? homedir();
  const image = options.image ?? DEFAULT_LOCAL_IMAGE;

  const check =
    options.check ??
    ((bin: string) =>
      checkContainer(bin, options.timeoutMs, options.signal, os));

  const runtime =
    options.runtime ??
    (await findOnPath("docker", options.path, adapter)) ??
    (await firstExisting(containers.extraBinaries(home)));

  if (!runtime) {
    const socket = await firstExisting(
      options.sockets ?? containers.sockets(home),
    );

    return {
      status: {
        available: false,
        detail: socket
          ? `a container runtime's socket is at ${socket}, but there's no docker command`
          : containers.missingBinaryDetail,
      },
      ...(socket ? { socket } : {}),
      image,
      hints: [socket ? containers.missingCliHint : containers.runtimeHint],
    };
  }

  const status = await check(runtime);

  if (!status.available) {
    return {
      runtime,
      status,
      image,
      hints: [containers.daemonStoppedHint(runtime)],
    };
  }

  const resolved = await resolveLocalImage({
    runtime,
    image,
    fallbackPublished: options.fallbackImage,
    inspect: options.inspect,
  });

  return {
    runtime,
    status,
    image: resolved.image,
    imagePresent: resolved.present,
    hints: resolved.present ? [] : [imageHint(image)],
  };
};

const DOCKER_WAIT_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;

const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((wake) => {
    if (signal?.aborted) {
      wake();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      wake();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      wake();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Waits with bounded backoff until a container runtime answers, or returns
 * undefined when cancelled by `shouldStop` or `signal`. Logs once when waiting starts.
 */
export const waitForContainerRuntime = async (
  options: HostOptions & {
    readonly runtime?: string;
    readonly image?: string;
    readonly fallbackImage?: string;
    readonly check?: () => Promise<ContainerCheck>;
    readonly backoffMs?: ReadonlyArray<number>;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly shouldStop?: () => boolean;
    readonly signal?: AbortSignal;
    readonly log?: (line: string) => void;
  },
): Promise<ContainerCheck | undefined> => {
  const stopped = () =>
    Boolean(options.shouldStop?.() || options.signal?.aborted);

  const probe =
    options.check ??
    (() =>
      checkContainerRuntime({
        adapter: resolveHostAdapter(options),
        ...(options.runtime ? { runtime: options.runtime } : {}),
        ...(options.image ? { image: options.image } : {}),
        ...(options.fallbackImage
          ? { fallbackImage: options.fallbackImage }
          : {}),
        timeoutMs: 5_000,
        signal: options.signal,
      }));

  const delays = options.backoffMs?.length
    ? options.backoffMs
    : DOCKER_WAIT_BACKOFF_MS;

  const sleep =
    options.sleep ?? ((ms: number) => abortableSleep(ms, options.signal));

  let attempt = 0;
  let waited = false;

  for (;;) {
    if (stopped()) {
      return undefined;
    }

    const result = await probe();

    if (result.status.available) {
      if (waited) {
        options.log?.(
          `container runtime ready: ${result.runtime}${result.status.version ? ` (server ${result.status.version})` : ""}`,
        );
      }

      return result;
    }

    if (stopped()) {
      return undefined;
    }

    if (!waited) {
      waited = true;
      options.log?.(
        `waiting for container runtime (${result.status.detail ?? "none found"}). ${result.hints[0] ?? resolveHostAdapter(options).containers.nextStepHint(true)} Checking again automatically.`,
      );
    }

    const waitMs = delays[Math.min(attempt, delays.length - 1)];
    attempt++;
    await sleep(waitMs);

    if (stopped()) {
      return undefined;
    }
  }
};

/**
 * Tooling this computer declares for roles that need it. Kado's own worker
 * image ships a headless Chromium, so a computer running tasks in it has a
 * browser; another image's tooling is the operator's to name.
 */
export const detectTooling = (
  container: Pick<ContainerCheck, "status" | "image">,
): Array<string> =>
  container.status.available && isKadoWorkerImage(container.image)
    ? ["browser"]
    : [];

/** Tooling from a comma list such as "browser,figma"; "none" for none. */
export const parseTooling = (value: string): Array<string> => {
  const words = value
    .split(",")
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  if (words.length === 1 && words[0] === "none") return [];
  const bad = words.filter((w) => !/^[a-z][a-z0-9-]{0,39}$/.test(w));
  if (bad.length) {
    throw new Error(
      `tooling is lowercase words such as browser or figma, not ${bad.join(", ")}`,
    );
  }
  return [...new Set(words)];
};

const gitTopLevel = async (dir: string): Promise<string> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: resolvePath(dir), timeout: 10_000 },
    );
    return stdout.trim();
  } catch (error) {
    const parsed = z.object({ stderr: z.string() }).safeParse(error);
    const stderr = parsed.success ? parsed.data.stderr.trim() : "";
    const detail =
      (
        stderr || (error instanceof Error ? error.message : String(error))
      ).split("\n")[0] ?? "git failed";
    throw new Error(`${dir} is not a git repository (${detail})`, {
      cause: error,
    });
  }
};

/**
 * Parses repeatable `--repo <name=path>` flags and resolves each path to its
 * git repository top-level directory.
 */
export const parseRepoSpecs = async (
  entries: ReadonlyArray<string>,
  resolveTopLevel: (dir: string) => Promise<string> = gitTopLevel,
): Promise<Record<string, RepositoryConfig>> => {
  const repositories: Record<string, RepositoryConfig> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    const name = eq > 0 ? entry.slice(0, eq).trim() : "";
    const path = eq > 0 ? entry.slice(eq + 1).trim() : "";
    if (!name || !path) {
      throw new Error(`--repo expects name=path, got ${entry}`);
    }
    repositories[name] = { path: await resolveTopLevel(path) };
  }
  return repositories;
};

/** What `kado worker setup` decided, before the computer has credentials. */
export interface SetupAnswers {
  readonly coordinatorUrl: string;
  readonly machineName: string;
  readonly localAgent?: string;
  readonly localModel?: LocalModelConfig;
  /** On unless turned off; the platform's default path unless one is given. */
  readonly acceleratorLock: boolean | string;
  /** Tooling it declares, such as browser. */
  readonly tooling?: ReadonlyArray<string>;
  /** Local repository checkouts to mount read-only into the worker container. */
  readonly repositories?: Record<string, RepositoryConfig>;
  /** Whether the background worker service should pass `--claude-login`. */
  readonly claudeLogin?: boolean;
  /**
   * The docker command tasks run with, when not plain `docker` on PATH,
   * and the image when not the default.
   */
  readonly container?: {
    readonly runtime?: string;
    readonly image?: string;
    readonly egress?:
      false | { readonly image?: string; readonly enforce?: boolean };
  };
}

/**
 * The worker config for these answers, in the format the worker reads. A
 * pool member clones from checkouts, so it lists no repositories.
 */
export const workerConfigFor = (
  answers: SetupAnswers,
  previous?: Partial<WorkerConfig>,
  os?: HostSelection,
): Omit<WorkerConfig, "workerId" | "token"> => {
  const {
    workerId: _w,
    token: _t,
    localModels: _m,
    localAgent: _a,
    accelerator: _x,
    tooling: _tl,
    repositories: previousRepositories,
    claudeLogin: previousClaudeLogin,
    container: previousContainer,
    ...kept
  } = previous ?? {};

  const local = answers.localModel && answers.localAgent;

  const repositories = {
    ...previousRepositories,
    ...answers.repositories,
  };

  const claudeLogin = answers.claudeLogin ?? previousClaudeLogin;

  const keptEgress =
    previousContainer && previousContainer.egress
      ? previousContainer.egress
      : undefined;

  type ContainerConfig = Exclude<NonNullable<WorkerConfig["container"]>, false>;

  type EgressObjectConfig = Exclude<
    NonNullable<ContainerConfig["egress"]>,
    false
  >;

  let egress: ContainerConfig["egress"];

  if (answers.container?.egress === false) {
    egress = false;
  } else if (answers.container?.egress) {
    const nextEgress: EgressObjectConfig = {
      ...keptEgress,
    };

    if (answers.container.egress.enforce !== undefined) {
      nextEgress.enforce = answers.container.egress.enforce;
    }

    if (answers.container.egress.image) {
      nextEgress.image = answers.container.egress.image;
    }

    egress = nextEgress;
  } else {
    egress = keptEgress;
  }

  const container: ContainerConfig = {};

  if (answers.container?.runtime && answers.container.runtime !== "docker") {
    container.runtime = answers.container.runtime;
  }

  if (
    answers.container?.image &&
    answers.container.image !== DEFAULT_LOCAL_IMAGE
  ) {
    container.image = answers.container.image;
  }

  if (egress !== undefined) {
    container.egress = egress;
  }

  const result: Omit<WorkerConfig, "workerId" | "token"> = {
    ...kept,
    repositories,
    kind: "laptop",
    coordinatorUrl: answers.coordinatorUrl,
    machineName: answers.machineName,
  };

  if (answers.tooling?.length) {
    result.tooling = [...answers.tooling];
  }

  if (claudeLogin !== undefined) {
    result.claudeLogin = claudeLogin;
  }

  if (Object.keys(container).length) {
    result.container = container;
  }

  if (local) {
    result.localAgent = answers.localAgent;
    result.localModels = { [answers.localAgent]: answers.localModel };
    result.accelerator =
      answers.acceleratorLock === false
        ? false
        : {
            lock: resolveHostAdapter(os).paths.workerLockPath(
              answers.acceleratorLock ?? true,
            ),
          };
  }

  return result;
};
