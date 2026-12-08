import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { ContainerStatus, ModelSize } from "@kado/protocol";
import {
  checkContainer,
  DEFAULT_LOCAL_IMAGE,
  defaultAcceleratorLock,
  type LocalModelConfig,
  type WorkerConfig,
} from "@kado/worker";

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
  /** Why it listed no models, such as wanting a key. */
  readonly note?: string;
}

/** Ask each usual port for its models; servers that don't answer are left out. */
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

/** One server's models, from `/v1/models`; undefined when nothing answers. */
export const probeServer = async (
  name: string,
  baseUrl: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 1_500,
): Promise<FoundServer | undefined> => {
  const base = baseUrl.replace(/\/+$/, "");
  try {
    const response = await fetcher(`${base}/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        name,
        baseUrl: base,
        models: [],
        note: "it wants an API key: pass --api-key-env with the variable that holds it",
      };
    }
    if (!response.ok) return undefined;
    const body = (await response.json()) as {
      data?: Array<{ id?: unknown }>;
    };
    const models = (body.data ?? [])
      .map((m) => String(m.id ?? ""))
      .filter(Boolean);
    return { name, baseUrl: base, models };
  } catch {
    return undefined;
  }
};

/** A command's path on PATH, if it is there and runnable. */
export const findOnPath = async (
  command: string,
  path: string = process.env.PATH ?? "",
): Promise<string | undefined> => {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
};

/** The coding agents Kado runs, by adapter id, and their commands. */
export const AGENTS = [
  { id: "opencode", command: "opencode", name: "OpenCode" },
  { id: "claude", command: "claude", name: "Claude Code" },
  { id: "codex", command: "codex", name: "Codex" },
] as const;

export const findAgents = async (
  path?: string,
): Promise<Array<{ id: string; name: string; path: string }>> => {
  const found = [];
  for (const agent of AGENTS) {
    const at = await findOnPath(agent.command, path);
    if (at) found.push({ id: agent.id, name: agent.name, path: at });
  }
  return found;
};

/**
 * The agent local work runs with on a local model: OpenCode, which takes
 * any OpenAI-compatible server. Undefined when it isn't installed.
 */
export const pickLocalAgent = (
  installed: ReadonlyArray<{ id: string }>,
): string | undefined =>
  installed.some((a) => a.id === "opencode") ? "opencode" : undefined;

export interface ToolCheck {
  readonly tool: string;
  readonly found: boolean;
  /** How to install it, when missing. */
  readonly hint?: string;
}

/** git and gh, which every run needs; says how to install what's missing. */
export const checkTools = async (
  os: NodeJS.Platform = process.platform,
  path?: string,
): Promise<Array<ToolCheck>> => {
  const hints: Record<string, string> =
    os === "darwin"
      ? { git: "brew install git", gh: "brew install gh" }
      : {
          git: "install git with your package manager, such as sudo apt install git",
          gh: "install the GitHub CLI: https://github.com/cli/cli#installation",
        };
  const checks: Array<ToolCheck> = [];
  for (const tool of ["git", "gh"]) {
    const found = Boolean(await findOnPath(tool, path));
    checks.push({ tool, found, ...(found ? {} : { hint: hints[tool] }) });
  }
  return checks;
};

/**
 * Sizes of work a computer takes unless asked: small on a local model,
 * which is what local models run well; without one its agents use their
 * own models, so small to large.
 */
export const defaultSizes = (hasLocalModel: boolean): Array<ModelSize> =>
  hasLocalModel ? ["small"] : ["small", "medium", "large"];

/** Where Docker-compatible runtimes keep their socket, by platform. */
export const dockerSockets = (
  os: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Array<string> => [
  "/var/run/docker.sock",
  ...(os === "darwin"
    ? [
        join(home, ".orbstack", "run", "docker.sock"),
        join(home, ".docker", "run", "docker.sock"),
      ]
    : [join(home, ".docker", "desktop", "docker.sock")]),
];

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
export const hasImage = (
  bin: string,
  image: string,
  timeoutMs = 10_000,
): Promise<boolean> =>
  new Promise((resolve) =>
    execFile(bin, ["image", "inspect", image], { timeout: timeoutMs }, (e) =>
      resolve(!e),
    ),
  );

/** How to get a container runtime on this platform. */
export const runtimeHint = (os: NodeJS.Platform = process.platform): string =>
  os === "darwin"
    ? "install OrbStack (brew install --cask orbstack, https://orbstack.dev) or Docker Desktop (https://docs.docker.com/desktop/setup/install/mac-install/), start it, then run kado worker setup again"
    : "install Docker Engine (https://docs.docker.com/engine/install/), add yourself to the docker group, then run kado worker setup again";

/** How to put the default image on this computer. */
export const imageHint = (image: string): string =>
  image === DEFAULT_LOCAL_IMAGE
    ? `the image ${image} isn't on this computer yet. Build it from a kado checkout with: docker build --build-arg AGENTS=claude,codex,opencode -f infra/worker/Dockerfile -t ${image} . (or pull the image your operator publishes and tag it: docker pull <image> && docker tag <image> ${image}; or pass --image <image> to use that one instead)`
    : `the image ${image} isn't on this computer yet: docker pull ${image}`;

/**
 * Pool members run every task in a container (Docker, or OrbStack through
 * its docker command), so setup looks for one: the docker command given or
 * on PATH (OrbStack's own bin folder too), whether it answers, and whether
 * the task image is there. With no command it looks for a runtime's socket
 * to say what's missing.
 */
export const checkContainerRuntime = async (
  options: {
    readonly runtime?: string;
    readonly image?: string;
    readonly os?: NodeJS.Platform;
    readonly home?: string;
    readonly path?: string;
    /** Sockets to look for; the platform's usual ones unless given. */
    readonly sockets?: ReadonlyArray<string>;
    readonly check?: (bin: string) => Promise<ContainerStatus>;
    readonly inspect?: (bin: string, image: string) => Promise<boolean>;
  } = {},
): Promise<ContainerCheck> => {
  const os = options.os ?? process.platform;
  const home = options.home ?? homedir();
  const image = options.image ?? DEFAULT_LOCAL_IMAGE;
  const check = options.check ?? ((bin: string) => checkContainer(bin));
  const inspect = options.inspect ?? hasImage;
  const orbstack = join(home, ".orbstack", "bin", "docker");
  const runtime =
    options.runtime ??
    (await findOnPath("docker", options.path)) ??
    (os === "darwin" && (await exists(orbstack)) ? orbstack : undefined);
  if (!runtime) {
    let socket: string | undefined;
    for (const candidate of options.sockets ?? dockerSockets(os, home)) {
      if (await exists(candidate)) {
        socket = candidate;
        break;
      }
    }
    return {
      status: {
        available: false,
        detail: socket
          ? `a container runtime's socket is at ${socket}, but there's no docker command`
          : "no docker command and no Docker or OrbStack socket",
      },
      ...(socket ? { socket } : {}),
      image,
      hints: [
        socket
          ? os === "darwin"
            ? "install the docker command (brew install docker), or put OrbStack's or Docker Desktop's on PATH, then run kado worker setup again"
            : "install the docker command (your package manager's docker-ce-cli or docker.io), then run kado worker setup again"
          : runtimeHint(os),
      ],
    };
  }
  const status = await check(runtime);
  if (!status.available) {
    return {
      runtime,
      status,
      image,
      hints: [
        `${runtime} is installed but its runtime didn't answer: start Docker Desktop or OrbStack (or the docker service), then run kado worker setup again`,
      ],
    };
  }
  const imagePresent = await inspect(runtime, image);
  return {
    runtime,
    status,
    image,
    imagePresent,
    hints: imagePresent ? [] : [imageHint(image)],
  };
};

/**
 * Tooling this computer declares for roles that need it. Kado's own worker
 * image ships a headless Chromium, so a computer running tasks in it has a
 * browser; another image's tooling is the operator's to name.
 */
export const detectTooling = (
  container: Pick<ContainerCheck, "status" | "image">,
): Array<string> =>
  container.status.available && container.image === DEFAULT_LOCAL_IMAGE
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
  /**
   * The docker command tasks run with, when not plain `docker` on PATH,
   * and the image when not the default.
   */
  readonly container?: { readonly runtime?: string; readonly image?: string };
}

/**
 * The worker config for these answers, in the format the worker reads. A
 * pool member clones from checkouts, so it lists no repositories.
 */
export const workerConfigFor = (
  answers: SetupAnswers,
  previous?: Partial<WorkerConfig>,
  os: NodeJS.Platform = process.platform,
): Omit<WorkerConfig, "workerId" | "token"> => {
  const {
    workerId: _w,
    token: _t,
    localModels: _m,
    localAgent: _a,
    accelerator: _x,
    tooling: _tl,
    container: _c,
    ...kept
  } = previous ?? {};
  const local = answers.localModel && answers.localAgent;
  const container = {
    ...(answers.container?.runtime && answers.container.runtime !== "docker"
      ? { runtime: answers.container.runtime }
      : {}),
    ...(answers.container?.image &&
    answers.container.image !== DEFAULT_LOCAL_IMAGE
      ? { image: answers.container.image }
      : {}),
  };
  return {
    repositories: {},
    ...kept,
    kind: "laptop",
    coordinatorUrl: answers.coordinatorUrl,
    machineName: answers.machineName,
    ...(answers.tooling?.length ? { tooling: [...answers.tooling] } : {}),
    ...(Object.keys(container).length ? { container } : {}),
    ...(local
      ? {
          localAgent: answers.localAgent,
          localModels: { [answers.localAgent!]: answers.localModel! },
          accelerator:
            answers.acceleratorLock === false
              ? false
              : {
                  lock:
                    typeof answers.acceleratorLock === "string"
                      ? answers.acceleratorLock
                      : defaultAcceleratorLock(os),
                },
        }
      : {}),
  };
};
