import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRegistry, type AdapterRegistry } from "@kado/agents";
import { checkCompatibility, PROTOCOL_VERSION } from "@kado/protocol";
import {
  assertOwnerOnlyMode,
  CoordinatorClient,
  kadoHome,
  LAPTOP_MODEL_KEYS,
  laptopKeyNames,
  PUBLISHED_WORKER_IMAGE,
  readWorkerConfig,
  workerConfigPath,
  type WorkerConfig,
} from "@kado/worker";
import { readWorkerEnv } from "./claude-login";
import {
  EGRESS_IMAGE,
  egressImageHint,
  egressSidecarSettings,
  PUBLISHED_EGRESS_IMAGE,
} from "./egress-sidecar";
import { readInstallation } from "./installation";
import { readPendingJoin, readSession } from "./session";
import { checkContainerRuntime, hasImage, resolveLocalImage } from "./setup";
import { isCompiledBinary } from "./version";

const exec = promisify(execFile);

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly warn?: boolean;
  readonly detail: string;
}

const check = async (
  name: string,
  run: () => Promise<string>,
): Promise<Check> => {
  try {
    return { name, ok: true, detail: await run() };
  } catch (error) {
    return {
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

const verifyWorkerConfig = async (config: WorkerConfig): Promise<string> => {
  await assertOwnerOnlyMode(workerConfigPath());
  return `${config.machineName} (${config.workerId}) in ${kadoHome()}`;
};

const checkCoordinatorHealth = (
  url: string,
  includeProtocolRange = false,
): Promise<Check> =>
  check("coordinator", async () => {
    const health = await new CoordinatorClient(url).health();
    const compatible = checkCompatibility(PROTOCOL_VERSION, health.protocol);
    if (!compatible.compatible) throw new Error(compatible.message);
    const range = includeProtocolRange
      ? `, protocol ${health.protocol.min} to ${health.protocol.max}`
      : "";
    return `${url} (coordinator ${health.coordinatorVersion}${range})`;
  });

/**
 * Diagnose this computer's setup without printing any secret.
 */
export const runDoctor = async (
  registry?: AdapterRegistry,
  options: { readonly compiled?: boolean } = {},
): Promise<Array<Check>> => {
  const checks: Array<Check> = [];
  const compiled = options.compiled ?? isCompiledBinary();

  checks.push(
    compiled
      ? {
          name: "node",
          ok: true,
          detail: "not required (standalone binary)",
        }
      : await check("node", async () => {
          const major = Number(process.versions.node.split(".")[0]);
          if (major < 24) {
            throw new Error(`node ${process.versions.node}; need 24 or newer`);
          }
          return process.versions.node;
        }),
  );
  checks.push(
    await check("git", async () =>
      (await exec("git", ["--version"])).stdout.trim(),
    ),
  );

  const installation = await readInstallation();
  const pending = await readPendingJoin().catch(() => undefined);
  let config: WorkerConfig | undefined;
  let configError: Error | undefined;
  try {
    config = await readWorkerConfig();
  } catch (error) {
    configError = error instanceof Error ? error : new Error(String(error));
  }

  checks.push(
    await check("installation", async () => {
      if (!installation) {
        if (config || pending) {
          return "none configured on this computer (worker-only machine)";
        }
        throw new Error(
          "none configured on this computer; run kado init/attach (operator) or kado worker setup (worker)",
        );
      }
      return `${installation.name}${installation.url ? ` at ${installation.url}` : " (not deployed)"}`;
    }),
  );

  checks.push(
    await check("worker enrollment", async () => {
      if (config) {
        return verifyWorkerConfig(config);
      }
      if (pending) {
        return `pending admin approval for pool ${pending.pool} (request ${pending.requestId})`;
      }
      throw configError ?? new Error("not enrolled; run kado worker setup");
    }),
  );

  if (config) {
    const enrolled = config;
    checks.push(await checkCoordinatorHealth(enrolled.coordinatorUrl, true));
    checks.push(
      await check("worker identity", async () => {
        const me = await new CoordinatorClient(
          enrolled.coordinatorUrl,
          enrolled.token,
        ).whoami();
        return `accepted as ${me.machineName}`;
      }),
    );
    for (const [name, repo] of Object.entries(enrolled.repositories)) {
      checks.push(
        await check(`repository ${name}`, async () => {
          const top = (
            await exec("git", ["rev-parse", "--show-toplevel"], {
              cwd: repo.path,
            })
          ).stdout.trim();
          return top;
        }),
      );
    }
  }

  const agents = registry ?? createRegistry(config?.agents);
  const workerSettings = config ?? pending?.config;
  const containerWorker = Boolean(
    workerSettings && workerSettings.container !== false,
  );
  for (const { adapter, discovery } of await agents.discoverAll()) {
    const ok = discovery.installed || containerWorker;
    checks.push({
      name: `agent ${adapter.id}`,
      ok,
      detail: discovery.installed
        ? `version ${discovery.version ?? "unknown"}${adapter.capabilities.resume ? ", can resume" : ", cannot resume"}`
        : containerWorker
          ? "not on host (runs inside worker container)"
          : (discovery.detail ?? "not installed"),
    });
  }

  return checks;
};

/**
 * Verify that this computer is signed in, enrolled, able to reach the
 * coordinator, and ready to run worker + egress containers.
 */
export const runWorkerCheck = async (
  deps: {
    readonly checkContainer?: typeof checkContainerRuntime;
    readonly inspectImage?: typeof hasImage;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<Array<Check>> => {
  const checks: Array<Check> = [];
  const env = deps.env ?? process.env;
  const session = await readSession().catch(() => undefined);
  const pending = await readPendingJoin().catch(() => undefined);
  let config: WorkerConfig | undefined;
  let configError: Error | undefined;
  try {
    config = await readWorkerConfig();
  } catch (error) {
    configError = error instanceof Error ? error : new Error(String(error));
  }

  checks.push({
    name: "sign-in",
    ok: Boolean(config || session),
    detail: session
      ? `${session.url} as ${session.login}`
      : config
        ? `enrolled with ${config.coordinatorUrl}`
        : "not signed in; run kado login",
  });

  if (config) {
    const enrolled = config;
    checks.push(
      await check("worker enrollment", async () =>
        verifyWorkerConfig(enrolled),
      ),
    );
    checks.push(await checkCoordinatorHealth(enrolled.coordinatorUrl));
    checks.push(
      await check("worker identity", async () => {
        const me = await new CoordinatorClient(
          enrolled.coordinatorUrl,
          enrolled.token,
        ).whoami();
        return `accepted as ${me.machineName}`;
      }),
    );
  } else if (pending) {
    // Keep `kado worker check` strictly read-only: GET /v1/me/join-requests/:id
    // is one-shot and transitions approved requests to enrolled on first read.
    checks.push({
      name: "worker enrollment",
      ok: false,
      detail: `pending admin approval for pool ${pending.pool} (request ${pending.requestId}); run kado worker start to wait for approval and enroll`,
    });
    checks.push(await checkCoordinatorHealth(pending.config.coordinatorUrl));
  } else {
    checks.push({
      name: "worker enrollment",
      ok: false,
      detail: configError
        ? "not enrolled; run kado worker setup (or kado worker enroll)"
        : "not enrolled; run kado worker setup",
    });
  }

  const effectiveConfig = config ?? pending?.config;
  const container = effectiveConfig?.container || undefined;
  const runtimeCheck = await (deps.checkContainer ?? checkContainerRuntime)({
    ...(container?.runtime ? { runtime: container.runtime } : {}),
    ...(container?.image
      ? { image: container.image }
      : { fallbackImage: PUBLISHED_WORKER_IMAGE }),
  });
  checks.push({
    name: "container runtime",
    ok: runtimeCheck.status.available,
    detail: runtimeCheck.status.available
      ? `${runtimeCheck.runtime}${runtimeCheck.status.version ? ` (server ${runtimeCheck.status.version})` : ""}`
      : `${runtimeCheck.status.detail ?? "none found"}. Kado runs agents only inside its worker container. ${runtimeCheck.hints.join(" ")}`,
  });
  if (runtimeCheck.status.available && runtimeCheck.runtime) {
    checks.push({
      name: "worker image",
      ok: Boolean(runtimeCheck.imagePresent),
      detail: runtimeCheck.imagePresent
        ? runtimeCheck.image
        : runtimeCheck.hints.join(" "),
    });
    const egress = effectiveConfig
      ? egressSidecarSettings(effectiveConfig)
      : undefined;
    if (egress) {
      const resolvedEgress = await resolveLocalImage({
        runtime: runtimeCheck.runtime,
        image: egress.image,
        fallbackPublished:
          egress.image === EGRESS_IMAGE ? PUBLISHED_EGRESS_IMAGE : undefined,
        inspect: deps.inspectImage ?? hasImage,
      });
      checks.push({
        name: "egress image",
        ok: resolvedEgress.present || !egress.enforce,
        detail: resolvedEgress.present
          ? `${resolvedEgress.image}${egress.enforce ? " (enforced)" : " (logging)"}`
          : `missing ${egress.image}${egress.enforce ? " (enforced)" : " (unenforced; off-list traffic will not be logged)"}. ${egressImageHint(egress.image)}`,
      });
    }
  }

  checks.push({
    name: "containers on",
    ok: effectiveConfig?.container !== false,
    detail:
      effectiveConfig?.container === false
        ? 'worker.json has "container": false; remove it, since Kado runs agents only in its container'
        : "yes",
  });

  const allowedKeys = effectiveConfig
    ? laptopKeyNames(effectiveConfig)
    : LAPTOP_MODEL_KEYS;
  const shellKeys = allowedKeys.filter((n) => env[n]);
  let savedKeys: Array<string> = [];
  let envError: string | undefined;
  try {
    savedKeys = Object.keys(await readWorkerEnv(allowedKeys));
  } catch (error) {
    envError = error instanceof Error ? error.message : String(error);
  }
  const hasLocal = Boolean(
    effectiveConfig?.localModels &&
    Object.keys(effectiveConfig.localModels).length > 0,
  );
  const accessParts = [
    ...(shellKeys.length ? [`shell: ${shellKeys.join(", ")}`] : []),
    ...(savedKeys.length ? [`worker.env: ${savedKeys.join(", ")}`] : []),
    ...(effectiveConfig?.claudeLogin ? ["claude-login"] : []),
    ...(hasLocal ? ["local model"] : []),
  ];
  checks.push({
    name: "model access",
    ok: !envError,
    ...(!envError && accessParts.length === 0 ? { warn: true } : {}),
    detail: envError
      ? envError
      : accessParts.length
        ? `${accessParts.join("; ")} (given only to the worker's model proxy)`
        : `none configured; set ${LAPTOP_MODEL_KEYS.join(" or ")} (for a Claude subscription, claude setup-token gives one), pass --claude-login, or configure a local model`,
  });

  return checks;
};
