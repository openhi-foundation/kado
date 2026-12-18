import { resolveHostAdapter } from "./platform/registry";
import type { HostOptions } from "./platform/types";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  MODEL_SIZES,
  parseSize,
  parseSizes,
  PROTOCOL_VERSION,
  sizesUpTo,
  type JoinResult,
  type ModelSize,
  type PoolChoice,
} from "@kado/protocol";
import {
  DEFAULT_LOCAL_IMAGE,
  kadoHome,
  LAPTOP_MODEL_KEYS,
  laptopKeyNames,
  PUBLISHED_WORKER_IMAGE,
  readWorkerConfig,
  WORKER_VERSION,
  writeWorkerConfig,
  type LocalModelConfig,
  type WorkerConfig,
} from "@kado/worker";
import type { Command } from "commander";
import { readWorkerEnv, workerEnvPath } from "./claude-login";
import {
  EGRESS_IMAGE,
  egressImageHint,
  PUBLISHED_EGRESS_IMAGE,
} from "./egress-sidecar";
import { renderGuide } from "./guide";
import { writeHostSettings } from "./host-settings";
import {
  ask,
  choose,
  confirm,
  PromptCancelledError,
  withPromptSession,
} from "./prompts";
import { WorkerService, servicePath } from "./service";
import {
  HttpError,
  readPendingJoin,
  readSession,
  removePendingJoin,
  UserClient,
  writePendingJoin,
  type PendingJoin,
  type StoredSession,
} from "./session";
import {
  checkContainerRuntime,
  defaultMaxSize,
  defaultSizes,
  detectTooling,
  ensureContainerImage,
  findModelServers,
  formatModelServerList,
  highestSize,
  MODEL_SIZE_GUIDE,
  normalizeModelServerUrl,
  parseRepoSpecs,
  parseTooling,
  probeServer,
  workerConfigFor,
  type FoundServer,
} from "./setup";
import { cliUi, type KeyValueRow } from "./ui";

const say = (line: string) => console.log(line);

export interface SetupOptions {
  url?: string;
  profile?: string;
  name: string;
  pool?: string;
  sizes?: string;
  /** Unset: ask (or yes when a model is found); false from --no-local. */
  local?: boolean;
  localModel?: string;
  localModelUrl?: string;
  apiKeyEnv?: string;
  agent?: string;
  docker?: string;
  image?: string;
  egressImage?: string;
  egress: boolean;
  pull: boolean;
  tooling?: string;
  repo: Array<string>;
  claudeLogin?: boolean;
  acceleratorLock: boolean | string;
  service: boolean;
  yes?: boolean;
}

export interface WorkerSetupDeps extends HostOptions {
  readonly withProfile: (command: Command) => Command;
  readonly runLoginFlow: (opts: {
    readonly url?: string;
    readonly profile?: string;
  }) => Promise<StoredSession>;
  readonly serviceProgram: (opts?: {
    readonly claudeLogin?: boolean;
  }) => Array<string>;
  readonly shellEnvEntries: (
    allowedKeyNames: ReadonlyArray<string>,
  ) => Record<string, string>;
  readonly persistWorkerEnvKeys: (
    allowedKeyNames: ReadonlyArray<string>,
    saveShellKeys: boolean,
  ) => Promise<boolean>;
}

type SetupServer = FoundServer & { readonly apiKeyEnv?: string };

/** Only an explicitly selected endpoint may receive a key or save its name. */
const probeSelectedServer = async (
  baseUrl: string,
  opts: Pick<SetupOptions, "apiKeyEnv" | "yes"> = {},
): Promise<SetupServer | undefined> => {
  const anonymous = opts.apiKeyEnv
    ? undefined
    : await probeServer("custom server", baseUrl);
  if (!opts.apiKeyEnv && (!anonymous?.needsAuth || opts.yes)) return anonymous;

  for (;;) {
    const apiKeyEnv =
      opts.apiKeyEnv ??
      (await ask(
        `Environment variable holding the API key for ${baseUrl} (leave blank to skip):`,
      ));
    if (!apiKeyEnv) return anonymous;

    const allowed = laptopKeyNames({ localModels: { local: { apiKeyEnv } } });
    const valid = allowed.includes(apiKeyEnv);
    const apiKey = valid ? process.env[apiKeyEnv] : undefined;
    if (apiKey) {
      const server = await probeServer(
        "custom server",
        baseUrl,
        fetch,
        1_500,
        apiKey,
      );
      return server && !server.needsAuth ? { ...server, apiKeyEnv } : server;
    }

    const message = valid
      ? "The model key variable is not set in this shell. Export it and try again."
      : "Choose a valid, non-reserved environment variable for the model key.";
    if (opts.apiKeyEnv) throw new Error(`--api-key-env: ${message}`);
    say(`  ${message}`);
  }
};

const discoverLocalServers = async (
  opts: SetupOptions,
): Promise<SetupServer[]> => {
  let url = opts.localModelUrl;
  if (opts.apiKeyEnv && !url && !opts.yes) {
    url = await ask("Local server URL for --api-key-env:");
  }
  if (opts.apiKeyEnv && !url) {
    throw new Error(
      "--api-key-env requires --local-model-url so the key goes only to the intended server",
    );
  }
  if (!url) return findModelServers();

  const baseUrl = normalizeModelServerUrl(url);
  const server = await probeSelectedServer(baseUrl, opts);
  if (!server) throw new Error(`nothing answered at ${baseUrl}/models`);
  if (opts.yes && server.needsAuth)
    throw new Error(`${baseUrl} ${server.note}`);
  return [server];
};

/** Choose the local model: flag, --yes default, or explicit interactive prompt. */
const chooseModel = async (
  opts: SetupOptions,
): Promise<LocalModelConfig | undefined> => {
  if (opts.localModel === "none" || opts.local === false) return undefined;

  const toChoices = (list: ReadonlyArray<SetupServer>) => {
    for (const server of list) {
      if (server.note) {
        say(`  ${server.name} at ${server.baseUrl}: ${server.note}`);
      }
    }
    return list.flatMap((server) =>
      server.models.map((model) => ({ server, model })),
    );
  };
  const toConfig = (c: { server: SetupServer; model: string }) => ({
    baseUrl: c.server.baseUrl,
    model: c.model,
    ...(c.server.apiKeyEnv ? { apiKeyEnv: c.server.apiKeyEnv } : {}),
  });

  let choices = toChoices(await discoverLocalServers(opts));

  if (opts.localModel) {
    const found = choices.find((c) => c.model === opts.localModel);
    if (!found) {
      throw new Error(
        `no local server has ${opts.localModel}; found ${choices.map((c) => c.model).join(", ") || "none"}`,
      );
    }
    return toConfig(found);
  }

  if (opts.local === true && choices.length === 0) {
    throw new Error(
      `--local, but no local model server answered with a model (checked ${formatModelServerList()}); start one, or pass --local-model-url`,
    );
  }

  if (opts.yes) {
    if (choices.length === 0) {
      say(
        `local model: none found (checked ${formatModelServerList()}); work uses paid models`,
      );
      return undefined;
    }
    return toConfig(choices[0]);
  }

  for (;;) {
    if (choices.length > 0) {
      const options = [
        ...choices.map((c) => ({ kind: "model" as const, choice: c })),
        { kind: "custom" as const },
        { kind: "none" as const },
      ];
      const picked = await choose(
        "Which local model should free work run on?",
        options,
        (opt) =>
          opt.kind === "model"
            ? `${opt.choice.model} (${opt.choice.server.name}, ${opt.choice.server.baseUrl})`
            : opt.kind === "custom"
              ? "enter a custom local model server URL"
              : "no local model (use paid models)",
        "models",
      );
      if (picked.kind === "model") return toConfig(picked.choice);
      if (picked.kind === "none") return undefined;
    } else {
      say(`No local model server found (checked ${formatModelServerList()}).`);
      const action = await choose(
        "How should this computer run models?",
        ["none", "custom", "rescan"] as const,
        (opt) =>
          opt === "none"
            ? "no local model (use paid models)"
            : opt === "custom"
              ? "enter a custom local model server URL (e.g. http://127.0.0.1:1234/v1)"
              : "re-scan local ports",
        "models",
      );
      if (action === "none") return undefined;
      if (action === "rescan") {
        choices = toChoices(await findModelServers());
        continue;
      }
    }

    const rawUrl = await ask(
      "Local server URL (OpenAI-compatible, e.g. http://127.0.0.1:1234/v1):",
    );
    if (!rawUrl) continue;
    let normalized: string;
    try {
      normalized = normalizeModelServerUrl(rawUrl);
    } catch {
      say(`  "${rawUrl}" is not a valid URL`);
      continue;
    }
    const probed = await probeSelectedServer(normalized);
    if (!probed) {
      say(`  nothing answered at ${normalized}/models`);
      continue;
    }
    choices = toChoices([probed]);
  }
};

/** The sizes of work this computer can run: a flag, the default under --yes, or a max-size prompt. */
const chooseSizes = async (
  opts: SetupOptions,
  hasLocalModel: boolean,
): Promise<Array<ModelSize>> => {
  if (opts.sizes) return parseSizes(opts.sizes);
  if (opts.yes) return defaultSizes(hasLocalModel);
  const ui = cliUi();
  const fallbackMax = defaultMaxSize(hasLocalModel);
  say("Work sizes (picking a maximum size covers all smaller sizes up to it):");
  for (const size of MODEL_SIZES) {
    say(
      ui.choice(size.padEnd(6), MODEL_SIZE_GUIDE[size], {
        selected: size === fallbackMax,
      }),
    );
  }
  for (;;) {
    try {
      const raw = await ask(
        `Maximum work size this computer should run (${MODEL_SIZES.join(", ")}) (? for help)?`,
        fallbackMax,
      );
      if (raw === "?") {
        say("");
        say(renderGuide("sizes", ui));
        say("");
        continue;
      }
      const single = parseSize(raw);
      return single ? sizesUpTo(single) : parseSizes(raw);
    } catch (error) {
      say(`  ${ui.ochre((error as Error).message)}`);
    }
  }
};

const choosePool = async (
  opts: SetupOptions,
  pools: ReadonlyArray<PoolChoice>,
): Promise<PoolChoice> => {
  if (pools.length === 0) {
    throw new Error(
      "no pool takes work for an organization you belong to; ask whoever runs Kado to set one up",
    );
  }
  if (opts.pool) {
    const found = pools.find((p) => p.pool === opts.pool);
    if (!found) {
      throw new Error(
        `no pool ${opts.pool} for you; yours: ${pools.map((p) => p.pool).join(", ")}`,
      );
    }
    return found;
  }
  if (pools.length === 1 || opts.yes) return pools[0];
  return choose(
    "Which pool should this computer join?",
    pools,
    (p) =>
      `${p.pool}, for ${p.owners.join(", ")}${p.admin ? "" : " (an admin approves)"}`,
  );
};

const localModelOfPending = (pending: PendingJoin): string | undefined => {
  const models = pending.config.localModels;
  if (!models) return undefined;
  const key = pending.config.localAgent ?? Object.keys(models)[0];
  return key ? models[key]?.model : undefined;
};

const sameSizes = (
  a: ReadonlyArray<ModelSize> | undefined,
  b: ReadonlyArray<ModelSize>,
): boolean => {
  if (!a || a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((s) => setA.has(s));
};

/**
 * Checks a stored pending join request against the coordinator so setup can:
 * - persist credentials immediately if already approved,
 * - clear and retry if denied (or expired/gone), or
 * - keep reusing it if still pending.
 */
const reconcilePendingJoin = async (
  client: UserClient,
  pending: PendingJoin,
): Promise<
  | { readonly kind: "enrolled"; readonly config: WorkerConfig }
  | { readonly kind: "pending"; readonly pending: PendingJoin }
  | { readonly kind: "retry"; readonly reason: string }
> => {
  try {
    const status = await client.call<JoinResult>(
      "GET",
      `/v1/me/join-requests/${encodeURIComponent(pending.requestId)}`,
    );
    if (status.status === "enrolled") {
      const enrolled: WorkerConfig = {
        ...pending.config,
        workerId: status.workerId,
        token: status.token,
      };
      await writeWorkerConfig(enrolled);
      await removePendingJoin();
      return { kind: "enrolled", config: enrolled };
    }
    if (status.status === "denied") {
      await removePendingJoin();
      return {
        kind: "retry",
        reason: `previous request ${pending.requestId} was denied; starting a fresh join request`,
      };
    }
    return { kind: "pending", pending };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 409)
    ) {
      await removePendingJoin();
      return {
        kind: "retry",
        reason: `previous request ${pending.requestId} is no longer active; starting a fresh join request`,
      };
    }
    return { kind: "pending", pending };
  }
};

/** Whether any coordinator-side join field changed compared to `pending`. */
const pendingCoordinatorFieldsChanged = (
  pending: PendingJoin,
  opts: SetupOptions,
  localModel: LocalModelConfig | undefined,
): boolean => {
  if (opts.pool && opts.pool !== pending.pool) return true;
  if (opts.name !== pending.config.machineName) return true;
  const prevModel = localModelOfPending(pending);
  const nextModel = localModel?.model;
  if (prevModel !== nextModel) return true;
  if (opts.sizes) {
    const requested = parseSizes(opts.sizes);
    if (!sameSizes(pending.sizes, requested)) return true;
  }
  return false;
};

/** Register `kado worker setup` on `worker`. */
export const addWorkerSetupCommand = (
  worker: Command,
  deps: WorkerSetupDeps,
): void => {
  const adapter = resolveHostAdapter(deps);
  deps
    .withProfile(worker.command("setup"))
    .summary("Interactive guided setup to enroll this computer as a worker")
    .description(
      "Make this computer a worker: find its local model and container runtime, pick a pool and work sizes, enroll, and install a login service where supported",
    )
    .option(
      "--url <url>",
      "installation's API URL when signing in during setup (default: KADO_HOST, else https://api.kado.openhi.org)",
    )
    .option("--name <name>", "name for this computer", hostname())
    .option("--pool <pool>", "the pool to join")
    .option(
      "--sizes <sizes>",
      "sizes of work it can run, comma-separated: tiny, small, medium, large, huge",
    )
    .option(
      "--local",
      "it serves a local (free) model for work; the default when one is found",
    )
    .option("--no-local", "it serves no local model; work uses paid models")
    .option(
      "--local-model <model>",
      'the local model free work runs on, as its server lists it; "none" for no local model',
    )
    .option(
      "--local-model-url <url>",
      "the model server's OpenAI base URL (like http://127.0.0.1:9000/v1)",
    )
    .option(
      "--api-key-env <name>",
      "key variable for the selected server (requires --local-model-url with --yes)",
    )
    .option("--agent <id>", "the agent local work runs with (opencode)")
    .option(
      "--docker <command>",
      "the docker command tasks run with (auto-detected by default)",
    )
    .option(
      "--image <image>",
      `the image tasks run in when a role names none (${DEFAULT_LOCAL_IMAGE})`,
    )
    .option(
      "--egress-image <image>",
      `the egress proxy image (${EGRESS_IMAGE})`,
    )
    .option("--no-egress", "disable the local egress proxy sidecar")
    .option("--no-pull", "don't pull missing container images")
    .option(
      "--tooling <list>",
      'tooling it has for roles that need it, comma-separated such as browser; "none" for none (browser with Kado\'s image)',
    )
    .option(
      "--repo <name=path>",
      "repository name and local clone path (repeatable)",
      (value: string, previous: Array<string>) => [...previous, value],
      [],
    )
    .option(
      "--claude-login",
      "configure the worker and login service to use your current claude login when no model key is set",
    )
    .option(
      "--accelerator-lock <path>",
      "where the accelerator lock lives (on by default, at the platform's usual place)",
    )
    .option("--no-accelerator-lock", "don't share the accelerator lock")
    .option("--no-service", "don't install the login service")
    .option("-y, --yes", "take the defaults; ask nothing")
    .action(async (opts: SetupOptions) => {
      const runSetup = async () => {
        const ui = cliUi();
        const section = (index: number, title: string) => {
          say("");
          say(ui.section(index, title));
        };
        say(ui.banner("Worker setup"));
        say(
          ui.dim(
            `Type ? at prompts for help, or run ${ui.cmd("kado guide")} anytime.`,
          ),
        );

        section(1, "Account");
        let session = await readSession();
        if (!session) {
          if (opts.yes) {
            throw new Error("not signed in; run kado login");
          }
          say(ui.dim("Not signed in yet. Starting GitHub sign-in..."));
          session = await deps.runLoginFlow({
            url: opts.url,
            profile: opts.profile,
          });
        } else {
          say(
            ui.status(
              "ok",
              "signed in",
              `${session.url} as ${ui.bold(session.login)}`,
            ),
          );
        }
        const client = new UserClient(session);

        section(2, "Container runtime");
        const container = await checkContainerRuntime({
          adapter,
          ...(opts.docker ? { runtime: opts.docker } : {}),
          ...(opts.image ? { image: opts.image } : {}),
        });
        let resolvedWorkerImage = container.image;
        let resolvedEgressImage: string | undefined = opts.egressImage;
        const onPullStart = (image: string) =>
          say(
            ui.status(
              "info",
              "pulling",
              `${image} (this may take a few minutes)...`,
            ),
          );
        if (container.status.available && container.runtime) {
          say(
            ui.status(
              "ok",
              "containers",
              `${container.runtime}${container.status.version ? ` (server ${container.status.version})` : ""}`,
            ),
          );
          const workerImg = await ensureContainerImage({
            runtime: container.runtime,
            image: container.image,
            fallbackPublished: opts.image ? undefined : PUBLISHED_WORKER_IMAGE,
            pull: opts.pull,
            onPullStart,
          });
          resolvedWorkerImage = workerImg.image;
          say(
            workerImg.present
              ? ui.status(
                  "ok",
                  `${workerImg.pulled ? "pulled image" : "image"} ${workerImg.image}`,
                )
              : ui.status(
                  "missing",
                  "image",
                  workerImg.hint ?? container.hints.join("; "),
                ),
          );
          if (opts.egress !== false) {
            const egressTarget = opts.egressImage ?? EGRESS_IMAGE;
            const egressImg = await ensureContainerImage({
              runtime: container.runtime,
              image: egressTarget,
              fallbackPublished: opts.egressImage
                ? undefined
                : PUBLISHED_EGRESS_IMAGE,
              pull: opts.pull,
              onPullStart,
              hintFor: egressImageHint,
            });
            if (egressImg.present) {
              resolvedEgressImage = egressImg.image;
              say(
                ui.status(
                  "ok",
                  `${egressImg.pulled ? "pulled egress image" : "egress image"} ${egressImg.image}`,
                ),
              );
            } else {
              say(ui.status("missing", "egress image", egressImg.hint));
            }
          } else {
            say(ui.status("info", "egress", "disabled (--no-egress)"));
          }
        } else {
          say(
            ui.status(
              "missing",
              "container runtime",
              `${container.status.detail ?? "none found"}. Until a Linux container runtime is ready, this computer takes no work.`,
            ),
          );
          for (const hint of container.hints) say(`  ${ui.dim(hint)}`);
        }

        section(3, "Models");
        const localModel = await chooseModel(opts);

        let previous = await readWorkerConfig().catch(() => undefined);
        const storedPending = await readPendingJoin().catch(() => undefined);
        let livePending: PendingJoin | undefined;
        if (
          !previous?.workerId &&
          storedPending &&
          storedPending.config.coordinatorUrl === session.url
        ) {
          const checked = await reconcilePendingJoin(client, storedPending);
          if (checked.kind === "enrolled") {
            previous = checked.config;
            say(
              ui.status(
                "ok",
                "approved",
                `previous request ${storedPending.requestId} was approved; saved credentials as ${checked.config.workerId}`,
              ),
            );
          } else if (checked.kind === "retry") {
            say(ui.status("warn", "previous request", checked.reason));
          } else {
            livePending = checked.pending;
          }
        }

        say(
          ui.dim(
            `agents: inside ${resolvedWorkerImage} (host agent CLIs not required)`,
          ),
        );
        const localAgent = localModel ? (opts.agent ?? "opencode") : undefined;

        const repositories = opts.repo.length
          ? await parseRepoSpecs(opts.repo)
          : undefined;
        const tooling = opts.tooling
          ? parseTooling(opts.tooling)
          : detectTooling({
              status: container.status,
              image: resolvedWorkerImage,
            });
        if (tooling.length) say(ui.dim(`tooling: ${tooling.join(", ")}`));

        section(4, "Pool & work size");
        const alreadyEnrolled = Boolean(
          previous?.workerId && previous.coordinatorUrl === session.url,
        );
        const canReusePending =
          !alreadyEnrolled &&
          livePending !== undefined &&
          !pendingCoordinatorFieldsChanged(livePending, opts, localModel);
        const reusablePending = canReusePending ? livePending : undefined;
        if (!alreadyEnrolled && livePending && !canReusePending) {
          say(
            ui.status(
              "info",
              "enrollment",
              `updating pending request ${livePending.requestId} with new pool, size, or model settings`,
            ),
          );
        }

        let pool: PoolChoice | undefined;
        let sizes: Array<ModelSize> | undefined;
        if (alreadyEnrolled) {
          say(
            ui.status(
              "info",
              "enrollment",
              `already enrolled as ${previous!.workerId}; updating local settings (to change pool or sizes, an operator runs kado worker join)`,
            ),
          );
        } else if (reusablePending) {
          say(
            ui.status(
              "info",
              "enrollment",
              `reusing pending request ${reusablePending.requestId} for pool ${reusablePending.pool}; updating local settings`,
            ),
          );
        } else {
          pool = await choosePool(
            opts,
            await client
              .call<{ pools: Array<PoolChoice> }>("GET", "/v1/me/pools")
              .then((r) => r.pools),
          );
          say("");
          sizes = await chooseSizes(opts, Boolean(localModel));
        }

        const config = workerConfigFor(
          {
            coordinatorUrl: session.url,
            machineName: opts.name,
            ...(localAgent && localModel ? { localAgent, localModel } : {}),
            ...(repositories ? { repositories } : {}),
            ...(opts.claudeLogin !== undefined
              ? { claudeLogin: Boolean(opts.claudeLogin) }
              : {}),
            acceleratorLock: opts.acceleratorLock,
            tooling,
            container: {
              ...(container.runtime ? { runtime: container.runtime } : {}),
              image: resolvedWorkerImage,
              ...(opts.egress === false
                ? { egress: false as const }
                : resolvedEgressImage && resolvedEgressImage !== EGRESS_IMAGE
                  ? { egress: { image: resolvedEgressImage } }
                  : {}),
            },
          },
          previous ?? livePending?.config,
          adapter,
        );

        if (localModel) {
          say(
            ui.dim(
              config.accelerator
                ? `accelerator lock: on, at ${config.accelerator.lock}. While another job holds it, this computer takes no work; --no-accelerator-lock turns it off.`
                : "accelerator lock: off",
            ),
          );
        }

        const service = new WorkerService({ adapter });
        const installService = opts.service && service.supported();
        const allowedKeys = laptopKeyNames(config);

        const detectedShellKeys = Object.keys(
          deps.shellEnvEntries(allowedKeys),
        );

        const saveShellKeys =
          installService && detectedShellKeys.length > 0
            ? opts.yes
              ? true
              : await confirm(
                  `Save model keys from this shell (${detectedShellKeys.join(", ")}) to ${workerEnvPath()} (mode 0600) for the background service?`,
                  true,
                )
            : false;

        // A later service start may have only worker.env, not this shell.
        const keyName = localModel?.apiKeyEnv;

        if (keyName && !saveShellKeys) {
          const saved = await readWorkerEnv([keyName]);

          if (saved[keyName] && saved[keyName] !== process.env[keyName]) {
            throw new Error(
              `A different key is saved for ${keyName}. Use a distinct variable for this server or run kado worker service clear-keys ${keyName} before setup.`,
            );
          }
        }

        section(5, "Review");

        const enrollmentSummary = alreadyEnrolled
          ? `already enrolled as ${previous!.workerId}`
          : reusablePending
            ? `pending request ${reusablePending.requestId} in pool ${reusablePending.pool}`
            : `${pool!.pool}${pool!.admin ? "" : " (admin approval required)"}`;

        const maxSelectedSize = sizes ? highestSize(sizes) : undefined;

        const reviewRows: Array<KeyValueRow> = [
          { label: "Machine", value: ui.bold(opts.name) },
          { label: "Pool", value: enrollmentSummary },
          ...(sizes && maxSelectedSize
            ? [
                {
                  label: "Work size",
                  value: `up to ${ui.bold(maxSelectedSize)} ${ui.dim(`(${sizes.join(", ")})`)}`,
                },
              ]
            : []),
          {
            label: "Models",
            value: localModel
              ? `local free work with ${localAgent} on ${ui.bold(localModel.model)}`
              : "paid models via model proxy (no local model)",
          },
          {
            label: "Container",
            value: `${resolvedWorkerImage}${container.status.available ? "" : opts.pull ? ui.ochre(" (will pull published image once the runtime starts)") : ui.ochre(" (auto-pull disabled)")}`,
          },
          ...(saveShellKeys
            ? [
                {
                  label: "Saved keys",
                  value: `${detectedShellKeys.join(", ")} -> ${workerEnvPath()} (0600)`,
                },
              ]
            : []),
          {
            label: "Service",
            value: installService
              ? "install and start login service"
              : opts.service
                ? adapter.service.unsupportedMessage
                : "not installed (--no-service)",
          },
        ];

        say(ui.panel("Worker configuration", reviewRows));

        if (!opts.yes && !(await confirm("Go ahead?", true))) {
          say("nothing changed");

          return;
        }

        await writeHostSettings({ pull: opts.pull });
        let pendingRequestId: string | undefined = reusablePending?.requestId;

        if (alreadyEnrolled) {
          await writeWorkerConfig({
            ...config,
            workerId: previous!.workerId,
            token: previous!.token,
          });
          say(
            ui.status(
              "ok",
              "updated",
              `already enrolled as ${previous!.workerId}; its settings are updated. To change its pool, an operator runs kado worker join.`,
            ),
          );
        } else if (reusablePending) {
          await writePendingJoin({
            requestId: reusablePending.requestId,
            pool: reusablePending.pool,
            ...(reusablePending.sizes ? { sizes: reusablePending.sizes } : {}),
            config,
          });
          say(
            ui.status(
              "ok",
              "updated",
              `updated settings for pending request ${reusablePending.requestId} (pool ${reusablePending.pool}). The worker waits, and starts once an admin approves.`,
            ),
          );
        } else {
          const result = await client.call<JoinResult>(
            "POST",
            "/v1/me/workers",
            {
              pool: pool!.pool,
              sizes: sizes!,
              local: Boolean(localModel),
              ...(localModel ? { localModel: localModel.model } : {}),
              machineName: opts.name,
              platform: adapter.os,
              versions: {
                protocol: PROTOCOL_VERSION,
                worker: WORKER_VERSION,
                adapters: {},
              },
            },
          );

          if (result.status === "enrolled") {
            await removePendingJoin();

            const path = await writeWorkerConfig({
              ...config,
              workerId: result.workerId,
              token: result.token,
            });

            say(
              ui.status(
                "ok",
                "enrolled",
                `${result.workerId} in pool ${result.pool}; settings in ${path}`,
              ),
            );
          } else if (result.status === "pending") {
            pendingRequestId = result.requestId;
            await writePendingJoin({
              requestId: result.requestId,
              pool: pool!.pool,
              sizes: sizes!,
              config,
            });
            say(
              ui.status(
                "ok",
                "requested",
                `asked ${pool!.owners.join(", ")}'s admins to approve (request ${result.requestId}). The worker waits, and starts once one does.`,
              ),
            );
          } else {
            throw new Error(`request ${result.requestId} was denied`);
          }
        }

        const hasAnyKey =
          (!installService && detectedShellKeys.length > 0) ||
          (await deps.persistWorkerEnvKeys(allowedKeys, saveShellKeys));

        const needsCredentials =
          !localModel && !hasAnyKey && !config.claudeLogin;

        if (needsCredentials) {
          say(
            ui.status(
              "warn",
              "model credentials",
              !installService
                ? `Set ${LAPTOP_MODEL_KEYS.join(" or ")} in this shell before running kado worker start, or pass --claude-login`
                : `none configured for the background service; export ${LAPTOP_MODEL_KEYS.join(" or ")} and run kado worker service install, or pass --claude-login`,
            ),
          );
        }

        if (!installService) {
          say(ui.dim("no login service; run kado worker start to work"));
        } else {
          const file = await service.write({
            program: deps.serviceProgram({
              claudeLogin: Boolean(config.claudeLogin),
            }),
            home: homedir(),
            logDir: join(kadoHome(), "logs"),
            path: servicePath(homedir(), adapter),
          });

          service.start();
          say(
            ui.status(
              "ok",
              "service",
              `login service installed and started (${file}); logs in ${join(kadoHome(), "logs")}`,
            ),
          );
        }

        const nextSteps: Array<string> = [];

        if (!container.status.available) {
          nextSteps.push(adapter.containers.nextStepHint(opts.pull));
        }
        if (pendingRequestId) {
          nextSteps.push(
            `Ask an org admin to approve: ${ui.cmd(`kado worker approve ${pendingRequestId}`)}`,
          );
        }
        if (needsCredentials) {
          nextSteps.push(
            !installService
              ? `Set a model key in this shell (see ${ui.cmd("kado guide credentials")}) or pass ${ui.cmd("--claude-login")} when starting.`
              : `Add a model key for the background service: ${ui.cmd("export ANTHROPIC_API_KEY=... && kado worker service install")} (see ${ui.cmd("kado guide credentials")}).`,
          );
        }
        nextSteps.push(
          `Verify readiness anytime: ${ui.cmd("kado worker check")}`,
        );
        if (installService) {
          nextSteps.push(
            `Manage service: ${ui.cmd("kado worker pause")} | ${ui.cmd("kado worker service stop")}`,
          );
        } else {
          nextSteps.push(`Start working: ${ui.cmd("kado worker start")}`);
        }
        say("");
        say(ui.bold("Next steps:"));
        nextSteps.forEach((step, idx) =>
          say(`  ${ui.cerulean(`${idx + 1}.`)} ${step}`),
        );
      };

      try {
        if (opts.yes) {
          await runSetup();
        } else {
          await withPromptSession(runSetup);
        }
      } catch (error) {
        if (error instanceof PromptCancelledError) {
          say(`${error.message}; nothing changed`);
          process.exitCode = error.exitCode;
          return;
        }
        throw error;
      }
    });
};
