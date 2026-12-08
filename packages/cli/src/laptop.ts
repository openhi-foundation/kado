import { spawn } from "node:child_process";
import {
  type EgressProxy,
  laptopKeyNames,
  workerContainerArgv,
  type WorkerConfig,
} from "@kado/worker";
import type { ContainerCheck } from "./setup";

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
      // Model keys and local servers' keys, for the model proxy only.
      passEnv: laptopKeyNames(config).filter((key) => env[key]),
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
export const runWorkerContainer = async (launch: {
  runtime: string;
  argv: ReadonlyArray<string>;
}): Promise<number> => {
  const child = spawn(launch.runtime, [...launch.argv], { stdio: "inherit" });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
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
