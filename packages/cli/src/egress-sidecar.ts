import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOST_ALIAS } from "@kado/agents";
import {
  EGRESS_PROXY_PORT,
  egressAllowlist,
  renderSquidRules,
} from "@kado/protocol";
import type { EgressProxy, WorkerConfig } from "@kado/worker";

/** The egress proxy's image on a laptop, built from infra/egress. */
export const EGRESS_IMAGE = "kado-egress:local";

/** The published multi-arch egress proxy image on GHCR. */
export const PUBLISHED_EGRESS_IMAGE =
  "ghcr.io/openhi-foundation/kado-egress:latest";

/** How to put the egress proxy's image on this computer. */
export const egressImageHint = (image: string): string =>
  image === EGRESS_IMAGE
    ? `Pull Kado's egress proxy (docker pull ${PUBLISHED_EGRESS_IMAGE}) or build it from a kado checkout with: docker build -t ${image} infra/egress`
    : `Pull Kado's egress proxy: docker pull ${image}`;

/**
 * What `kado worker start` does when the egress sidecar image is missing:
 * fail closed when egress is enforced, or emit a loud warning otherwise.
 */
export const resolveMissingEgressImage = (args: {
  readonly image: string;
  readonly enforce: boolean;
}): { readonly action: "throw" | "warn"; readonly message: string } => {
  const hint = egressImageHint(args.image);
  if (args.enforce) {
    return {
      action: "throw",
      message: `egress proxy is enforced, but ${args.image} isn't on this computer. ${hint}`,
    };
  }
  return {
    action: "warn",
    message: `WARNING: starting without egress proxy because ${args.image} isn't on this computer (off-list traffic will not be logged). ${hint} Pass --no-egress or set "container": { "egress": false } in worker.json to opt out explicitly.`,
  };
};

/** The sidecar's settings from the worker's config; undefined when it's off. */
export const egressSidecarSettings = (
  config: Pick<WorkerConfig, "container">,
  options?: { readonly disable?: boolean },
): { enforce: boolean; image: string } | undefined => {
  const container = config.container;
  if (container === false || container?.proxy || container?.egress === false) {
    return undefined;
  }
  const enforce = container?.egress?.enforce ?? false;
  if (options?.disable) {
    if (enforce) {
      throw new Error(
        "--no-egress cannot be used when worker.json enforces egress",
      );
    }
    return undefined;
  }
  return {
    enforce,
    image: container?.egress?.image ?? EGRESS_IMAGE,
  };
};

/**
 * The sidecar's rules for one worker: no credentials (it serves only this
 * worker, on a network of their own), the Kado org's list, and the host's
 * own services over plain HTTP, such as a local model server.
 */
export const sidecarRules = (
  hosts: ReadonlyArray<string>,
  enforce: boolean,
  localPorts: ReadonlyArray<number> = [],
): string =>
  renderSquidRules({
    enforce,
    base: hosts,
    pools: [],
    auth: false,
    local: localPorts.length ? [HOST_ALIAS] : [],
    localPorts,
  });

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/i;

/**
 * The host ports the worker may reach through the sidecar: its local model
 * servers' and, under `kado local`, the coordinator's. Without them the
 * sidecar would pass any service on the host.
 */
export const hostPorts = (config: WorkerConfig): Array<number> => {
  const urls = [
    config.coordinatorUrl,
    ...Object.values(config.localModels ?? {}).map((m) => m.baseUrl),
  ];
  const ports = new Set<number>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (!LOOPBACK.test(url.hostname) && url.hostname !== HOST_ALIAS) continue;
    ports.add(Number(url.port || (url.protocol === "https:" ? 443 : 80)));
  }
  return [...ports];
};

/**
 * The commands that start the sidecar, and the proxy settings the worker
 * container gets. Enforcing, the worker's network is internal: the
 * sidecar, which is on the default network too, is its only way out.
 */
export const egressSidecarPlan = (args: {
  readonly workerId: string;
  readonly dir: string;
  readonly image: string;
  readonly enforce: boolean;
}): {
  readonly name: string;
  readonly network: string;
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  readonly proxy: EgressProxy;
} => {
  const id = args.workerId.replace(/[^\w.-]/g, "-");
  const name = `kado-egress-${id}`;
  const network = `${name}${args.enforce ? "-enforced" : ""}`;
  return {
    name,
    network,
    commands: [
      ["rm", "-f", name],
      ["network", "create", ...(args.enforce ? ["--internal"] : []), network],
      [
        "run",
        "-d",
        // Back after a crash or the runtime restarting, so the worker's
        // proxy isn't gone for the rest of its run. Removed by name at the
        // next start (above) and when the worker stops.
        "--restart",
        "unless-stopped",
        "--name",
        name,
        `--add-host=${HOST_ALIAS}:host-gateway`,
        "-e",
        "KADO_EGRESS_DIR=/kado-egress",
        "-e",
        `KADO_EGRESS_ENFORCE=${args.enforce ? "1" : "0"}`,
        "-v",
        `${args.dir}:/kado-egress:ro`,
        args.image,
      ],
      ["network", "connect", network, name],
    ],
    proxy: {
      url: `http://${name}:${EGRESS_PROXY_PORT}`,
      network,
      hostThroughProxy: args.enforce,
      enforce: args.enforce,
    },
  };
};

const run = (bin: string, argv: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(bin, [...argv], { timeout: 60_000 }, (error, stdout, stderr) =>
      error
        ? reject(new Error((stderr || error.message).trim().split("\n")[0]))
        : resolve(stdout),
    );
  });

/** The repositories' owners, for a worker in no pool. */
const ownersOf = (config: WorkerConfig): Array<string> => [
  ...new Set(
    Object.keys(config.repositories).map((r) => r.split("/")[0].toLowerCase()),
  ),
];

/**
 * Starts Kado's egress proxy next to a laptop's worker container, with the
 * Kado org's allowlist from the coordinator, and keeps the list fresh while
 * the worker runs: the sidecar reloads when the files change. Returns the
 * proxy settings for the worker container and a stop function.
 *
 * While it only logs, nothing depends on it: a list that can't be fetched
 * starts it with the base list and is fetched again on the next refresh,
 * and a sidecar that won't start leaves the worker without a proxy
 * (`proxy` undefined) instead of stopping it. Enforcing, either one stops
 * the start, since the worker would otherwise go out unfiltered.
 */
export const startEgressSidecar = async (args: {
  readonly runtime: string;
  readonly config: WorkerConfig;
  readonly home: string;
  readonly fetchHosts: (
    owners: ReadonlyArray<string>,
  ) => Promise<Array<string>>;
  readonly enforce: boolean;
  readonly image: string;
  readonly refreshMs?: number;
  readonly log?: (message: string) => void;
  readonly exec?: (bin: string, argv: ReadonlyArray<string>) => Promise<string>;
}): Promise<{ proxy?: EgressProxy; stop: () => Promise<void> }> => {
  const exec = args.exec ?? run;
  const dir = join(args.home, "egress");
  await mkdir(dir, { recursive: true });
  const owners = ownersOf(args.config);
  const write = async (fallback: boolean) => {
    let hosts: Array<string>;
    try {
      hosts = await args.fetchHosts(owners);
    } catch (error) {
      if (!fallback) throw error;
      // Logging only: the list just decides what's marked off-list.
      args.log?.(
        `egress allowlist not fetched (${error instanceof Error ? error.message : String(error)}); logging against the base list until the next refresh`,
      );
      hosts = egressAllowlist();
    }
    const rules = sidecarRules(hosts, args.enforce, hostPorts(args.config));
    const path = join(dir, "rules.conf");
    const before = await readFile(path, "utf8").catch(() => "");
    if (before !== rules) await writeFile(path, rules);
    await writeFile(join(dir, "users"), "");
  };
  await write(!args.enforce);
  const plan = egressSidecarPlan({
    workerId: args.config.workerId,
    dir,
    image: args.image,
    enforce: args.enforce,
  });
  for (const command of plan.commands) {
    try {
      await exec(args.runtime, command);
    } catch (error) {
      // A leftover container or network from an earlier start is fine.
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/already exists|No such container|is already connected/i.test(message)
      ) {
        if (args.enforce) {
          throw new Error(`could not start Kado's egress proxy: ${message}`, {
            cause: error,
          });
        }
        args.log?.(
          `egress proxy not started (${message}); egress only logs, so the worker goes without it`,
        );
        await exec(args.runtime, ["rm", "-f", plan.name]).catch(
          () => undefined,
        );
        return { stop: async () => undefined };
      }
    }
  }
  const timer = setInterval(
    () => {
      write(false).catch((error: unknown) =>
        args.log?.(
          `egress allowlist not refreshed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    },
    args.refreshMs ?? 5 * 60_000,
  );
  timer.unref?.();
  args.log?.(
    `egress proxy ${plan.name}${args.enforce ? "" : " (logging only)"}`,
  );
  return {
    proxy: plan.proxy,
    stop: async () => {
      clearInterval(timer);
      await exec(args.runtime, ["rm", "-f", plan.name]).catch(() => undefined);
    },
  };
};
