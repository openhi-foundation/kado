import { resolveHostAdapter } from "./platform/registry";
import type { HostOptions } from "./platform/types";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DECOY_KEY_ENV, MIN_DECOY_KEY_BYTES } from "@kado/protocol";
import {
  type EgressProxy,
  laptopKeyNames,
  workerContainerArgv,
  writePrivateFileSync,
  type WorkerConfig,
} from "@kado/worker";
import type { ContainerCheck } from "./setup";

const LAPTOP_DECOY_KEY_FILE = "decoy-key";

const readExistingDecoyKey = (path: string): string | undefined => {
  try {
    const key = readFileSync(path, "utf8").trim();

    if (Buffer.byteLength(key) >= MIN_DECOY_KEY_BYTES) {
      return key;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return undefined;
};

/**
 * Returns the decoy key for a laptop worker container: the host's
 * `KADO_DECOY_KEY` when set, otherwise a persisted owner-only random key in
 * `home` (reused across restarts). Never logs or places the value on argv.
 */
export const ensureLaptopDecoyKey = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const fromEnv = env[DECOY_KEY_ENV];

  if (fromEnv) {
    if (Buffer.byteLength(fromEnv) < MIN_DECOY_KEY_BYTES) {
      throw new Error(
        `${DECOY_KEY_ENV} must be at least ${MIN_DECOY_KEY_BYTES} bytes`,
      );
    }

    return fromEnv;
  }

  const keyPath = join(home, LAPTOP_DECOY_KEY_FILE);
  const existing = readExistingDecoyKey(keyPath);

  if (existing) {
    return existing;
  }

  const generated = randomBytes(MIN_DECOY_KEY_BYTES).toString("base64url");

  try {
    writePrivateFileSync(keyPath, `${generated}\n`, { exclusive: true });

    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const winner = readExistingDecoyKey(keyPath);

      if (winner) {
        return winner;
      }
    }

    throw error;
  }
};

/**
 * How a laptop runs `kado worker start`: never on the host, always inside
 * Kado's worker image, where the agent runs as its own user with a
 * stripped environment and reaches the model through the worker's proxy.
 * Throws, saying how to fix it, when there's no runtime or no image.
 */
export const laptopWorkerLaunch = (args: {
  readonly config: WorkerConfig;
  readonly check: ContainerCheck;
  /** The host's Kado home. */
  readonly home: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly once?: boolean;
  /** Kado's egress proxy sidecar, when one was started for this worker. */
  readonly proxy?: EgressProxy;
}): { runtime: string; argv: Array<string> } => {
  const { config, check } = args;
  const env = args.env ?? process.env;
  if (config.container === false) {
    throw new Error(
      'this computer\'s worker.json turns containers off ("container": false), and Kado runs agents only inside its worker container. Remove that setting, then run kado worker check.',
    );
  }
  if (!check.runtime || !check.status.available) {
    throw new Error(
      [
        `Kado runs agents only inside its worker container, and no container runtime answered here (${check.status.detail ?? "none found"}).`,
        ...check.hints,
      ].join(" "),
    );
  }
  if (!check.imagePresent) {
    throw new Error(
      [
        `Kado runs agents only inside its worker container, and the image ${check.image} isn't here.`,
        ...check.hints,
      ].join(" "),
    );
  }
  const passEnv = laptopKeyNames(config).filter((key) => env[key]);

  if (env[DECOY_KEY_ENV]) {
    passEnv.push(DECOY_KEY_ENV);
  }

  const name = `kado-worker-${config.workerId.replace(/[^\w.-]/g, "-")}`;
  return {
    runtime: check.runtime,
    argv: workerContainerArgv({
      image: check.image,
      stateDir: args.home,
      workVolume: `${name}-work`,
      clones: Object.values(config.repositories).flatMap((r) =>
        r.path ? [r.path] : [],
      ),
      // Model keys, local servers' keys, and KADO_DECOY_KEY by name only.
      passEnv,
      ...(args.proxy || config.container?.proxy
        ? { proxy: args.proxy ?? config.container?.proxy }
        : {}),
      name,
      ...(args.once ? { startArgs: ["--once"] } : {}),
    }),
  };
};

/**
 * Run the worker container in the foreground until it exits, passing a
 * stop on to it so a run under way is handed back. Resolves to its exit
 * code.
 */
export const runWorkerContainer = async (
  launch: HostOptions & {
    runtime: string;
    argv: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<number> => {
  const child = spawn(launch.runtime, [...launch.argv], {
    stdio: "inherit",
    ...(launch.env ? { env: launch.env } : {}),
  });

  const { runtime } = resolveHostAdapter(launch);

  const forward = (signal: NodeJS.Signals) => () =>
    runtime.forwardStopSignal(child, signal);

  const onInt = forward("SIGINT");
  const onTerm = forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);

  return new Promise((resolve) => {
    child.on("error", () => resolve(1));
    child.on("close", (code) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      resolve(code ?? 1);
    });
  });
};
