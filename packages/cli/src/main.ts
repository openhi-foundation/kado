#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolveHostAdapter } from "./platform/registry";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  AdapterRegistry,
  createRegistry,
  discoverBinary,
  ensureClaudeCode,
  FakeAgent,
  instanceMetadataAnswers,
} from "@kado/agents";
import {
  checkAppSetup,
  configureAppWebhook,
  createTable,
  GitHubApp,
  type MigrationState,
  gitHubAppManifest,
  signInWithDevice,
  slackAppManifest,
  SlackAppSettings,
  slackInstallUrl,
  startDynamoDbLocal,
  startLocalCoordinator,
  StringFields,
} from "@kado/coordinator";
import {
  FigmaWriteScope,
  JsonValue,
  ModelCatalog,
  ModelSize,
  OrgSettings,
  parseRoleFile,
  parseSizes,
  PROTOCOL_VERSION,
  RepositorySettings,
  StoredOrgSettings,
  type ContainerStatus,
  type KadoOrgView,
  DECOY_KEY_ENV,
  type LocalModelStatus,
  type MigrationReport,
  type ModelOutcomes,
  type ModelReport,
  type OrgSpend,
} from "@kado/protocol";
import {
  CoordinatorClient,
  hardenGit,
  IMAGE_WORK_DIR,
  inContainerConfig,
  kadoHome,
  LAPTOP_MODEL_KEYS,
  laptopKeyNames,
  localModelOf,
  ModelProxy,
  GuardServer,
  googleAccessToken,
  moveOldHome,
  pauseWorker,
  PUBLISHED_WORKER_IMAGE,
  readWorkerConfig,
  resumeWorker,
  Worker,
  WORKER_VERSION,
  WorkerConfig,
  writeWorkerConfig,
} from "@kado/worker";
import { Command, Option } from "commander";
import { z } from "zod";
import { checkOwner, connectOwner } from "./app-owner";
import {
  WORKFLOW_CHECK_KINDS,
  checkWorkflowText,
  compileWorkflowText,
  type WorkflowCheckKind,
} from "./workflow-check";
import { attachInstallation } from "./attach";
import {
  mergeRepositorySettings,
  parseBoardFile,
  parseRepositoryFile,
  splitBoard,
  splitRepository,
} from "./board-file";
import {
  laptopModelCredentials,
  mergeWorkerEnv,
  readClaudeLogin,
  readWorkerEnv,
} from "./claude-login";
import {
  agentEnvironment,
  agentSandbox,
  awsCredentials,
  cloudEnvironment,
  cloudWorkerConfig,
  followEgressProxy,
  loadAgentCredentials,
  modelUpstreams,
  startEgress,
  workerLog,
} from "./cloud";
import {
  addAuthCommands,
  addChatCommands,
  addGuideCommand,
  addInstallationSelection,
  addSignInCommands,
  addUpdateCommand,
  addWorkerCommands,
  startConfig,
  commandPath,
} from "./commands";
import { connectNest, pruneNestKeys } from "./connect-nest";
import { runDoctor, runWorkerCheck } from "./doctor";
import { packSkillDirectory, packMessages, pushSkill } from "./skill-pack";
import {
  EGRESS_IMAGE,
  egressImageHint,
  egressSidecarSettings,
  PUBLISHED_EGRESS_IMAGE,
  resolveMissingEgressImage,
  startEgressSidecar,
} from "./egress-sidecar";
import { ghOwner, ghRepository, remoteRepository } from "./gh-owner";
import {
  loadAccountSecret,
  loadGitHubSettings,
  readLocalGitHub,
  storeAccountSecret,
  storeGitHubSettings,
} from "./github";
import { GUIDE_TOPIC_IDS } from "./guide";
import { configureKadoHelp } from "./help";
import { readHostSettings } from "./host-settings";
import { imageInput, saveImages } from "./images";
import {
  AdminClient,
  type Installation,
  readInstallation,
  writeInstallation,
} from "./installation";
import {
  BOOTSTRAP_COMMANDS,
  fetchAuthConfig,
  refuseOperatorOnCloud,
  requireFeature,
  USER_COMMANDS,
  visibleCommands,
} from "./installation-config";
import {
  ensureLaptopDecoyKey,
  laptopWorkerLaunch,
  runWorkerContainer,
} from "./laptop";
import { migrateInstallation } from "./migrate";
import { runDataMigrations } from "./migrate-run";
import { kadoUrl } from "./openhi-config";
import { pickProfile, readProfiles } from "./profiles";
import { hiddenPrompt, secretValues } from "./secret";
import { UserClient } from "./session";
import {
  checkContainerRuntime,
  ensureContainerImage,
  parseRepoSpecs,
  waitForContainerRuntime,
} from "./setup";
import { drainOnShutdown } from "./shutdown";
import {
  loadSlackInstalls,
  loadSlackSettings,
  storeSlackSettings,
} from "./slack";
import { cliUi } from "./ui";
import { CLI_VERSION, selfCommand } from "./version";

/** `cdk deploy --outputs-file`: each stack's outputs by name. */
const CdkOutputs = z.record(z.string(), z.record(z.string(), z.string()));

/** A model keys file, stored as it is: the coordinator reads the keys it knows. */
const KeysFile = z.record(z.string(), JsonValue);

const ToolResponse = z.object({
  message: z.string().optional(),
  result: JsonValue.optional(),
  tools: JsonValue.optional(),
});

const print = (value: unknown) =>
  console.log(
    typeof value === "string" ? value : JSON.stringify(value, null, 2),
  );

const confirm = async (question: string) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
};

const collect = (value: string, previous: Array<string>) => [
  ...previous,
  value,
];

const program = new Command()
  .name("kado")
  .description("Operate a Kado installation and the computers that work for it")
  .version(CLI_VERSION)
  .addHelpText("before", () => `${cliUi().banner("CLI reference")}\n`)
  .addHelpText("after", () => {
    const ui = cliUi();
    return `\n${ui.bold("Built-in guides:")}\n  Run ${ui.cmd("kado guide")} for built-in topics (${ui.dim(GUIDE_TOPIC_IDS.join(", "))}).\n`;
  });

program
  .command("init")
  .description("Create installation configuration and check prerequisites")
  .requiredOption("--name <name>", "installation name")
  .option("--region <region>", "AWS region to deploy into")
  .option("--profile <profile>", "AWS profile to deploy with")
  .action(async (opts: { name: string; region?: string; profile?: string }) => {
    const path = await writeInstallation({
      ...(await readInstallation()),
      name: opts.name,
      region: opts.region,
      profile: opts.profile,
    });
    print(`wrote ${path}`);
    for (const c of await runDoctor()) {
      if (["node", "git"].includes(c.name)) {
        print(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
      }
    }
  });

/** Pending data migrations, if the coordinator can be asked. */
const pendingMigrations = async (
  installation?: Installation & { url: string },
): Promise<{ ok: true; ids: Array<string> } | { ok: false }> => {
  try {
    const { migrations } = await (
      installation
        ? await AdminClient.forInstallation(installation)
        : await AdminClient.connect()
    ).call<{ migrations: Array<MigrationState> }>(
      "GET",
      "/v1/admin/migrations",
    );
    return {
      ok: true,
      ids: migrations.filter((m) => m.status !== "completed").map((m) => m.id),
    };
  } catch {
    return { ok: false };
  }
};

program
  .command("deploy")
  .description("Preview and deploy the coordinator into your AWS account")
  .option("--yes", "deploy without asking after the diff")
  .option(
    "--context <key=value>",
    "CDK context to set and remember for later deploys, e.g. kado:cloudWorker=fargate (repeatable)",
    collect,
    [],
  )
  .action(async (opts: { yes?: boolean; context: Array<string> }) => {
    let installation = await readInstallation();
    if (!installation?.region || !installation.profile) {
      throw new Error("run kado init with --region and --profile first");
    }
    if (opts.context.length > 0) {
      const context = { ...installation.context };
      for (const entry of opts.context) {
        const eq = entry.indexOf("=");
        if (eq <= 0 || !entry.startsWith("kado:")) {
          throw new Error(`--context expects kado:key=value, got ${entry}`);
        }
        context[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      installation = { ...installation, context };
      await writeInstallation(installation);
    }
    const remembered = Object.entries(installation.context ?? {}).flatMap(
      ([key, value]) => ["--context", `${key}=${value}`],
    );
    const appDir = resolve(__dirname, "../../../infra/cdk");
    if (!existsSync(join(appDir, "cdk.json"))) {
      throw new Error(
        "deploy runs from a Kado source checkout for now; infra/cdk was not found",
      );
    }
    const outputs = join(kadoHome(), "deploy-outputs.json");
    const cdk = (args: Array<string>) =>
      spawnSync(
        "bunx",
        [
          "cdk",
          ...args,
          "--profile",
          installation.profile!,
          "--context",
          `kado:installationName=${installation.name}`,
          ...remembered,
        ],
        {
          cwd: appDir,
          stdio: "inherit",
          env: { ...process.env, AWS_REGION: installation.region },
        },
      );

    if (cdk(["diff"]).status !== 0) {
      throw new Error("cdk diff failed");
    }
    if (!opts.yes && !(await confirm("Deploy these changes?"))) {
      print("nothing deployed");
      return;
    }
    if (cdk(["deploy", "--all", "--outputs-file", outputs]).status !== 0) {
      throw new Error("cdk deploy failed");
    }
    const stacks = CdkOutputs.parse(
      JSON.parse(await readFile(outputs, "utf8")),
    );
    const values = Object.assign({}, ...Object.values(stacks)) as Record<
      string,
      string
    >;
    const deployed = {
      ...installation,
      url: values.ApiUrl,
      adminSecretArn: values.AdminSecretArn,
      gitHubSecretArn: values.GitHubSecretArn,
      gitHubAccountSecretArn: values.GitHubAccountSecretArn,
      slackSecretArn: values.SlackSecretArn,
      slackInstallsSecretArn: values.SlackInstallsSecretArn,
      modelKeysSecretArn: values.ModelKeysSecretArn,
      figmaSecretArn: values.FigmaSecretArn,
      contextNestSecretArn: values.ContextNestSecretArn,
      agentCredentialsSecretArn: values.AgentCredentialsSecretArn,
    };
    await writeInstallation(deployed);
    print(`deployed ${installation.name}: ${values.ApiUrl}`);
    const pending = await pendingMigrations(deployed);
    if (!pending.ok) {
      print("could not check data migrations; run kado migrate status");
    } else if (pending.ids.length) {
      print(
        `${pending.ids.length} data migration(s) pending (${pending.ids.join(", ")}): run kado migrate run`,
      );
    }
  });

program
  .command("attach")
  .description(
    "Manage an installation deployed elsewhere (CI, another operator) by reading its stack outputs",
  )
  .requiredOption("--region <region>", "AWS region it runs in")
  .requiredOption("--profile <profile>", "AWS profile to manage it with")
  .option("--name <name>", "installation name", "kado")
  .action(async (opts: { name: string; region: string; profile: string }) => {
    const installation = await attachInstallation(opts);
    const path = await writeInstallation(installation);
    print(`attached ${installation.name}: ${installation.url}`);
    print(
      installation.agentCredentialsSecretArn
        ? "worker pools: deployed"
        : "worker pools: not deployed",
    );
    print(`wrote ${path}`);
  });

program
  .command("local")
  .description("Run a coordinator on this computer for development")
  .command("up")
  .option("--port <port>", "port to listen on", "7700")
  .action(async (opts: { port: string }) => {
    print("starting DynamoDB Local in Docker (data is kept in memory)");
    const dynamo = await startDynamoDbLocal();
    await createTable(dynamo.endpoint, "kado");
    const local = await startLocalCoordinator({
      dynamoEndpoint: dynamo.endpoint,
      tableName: "kado",
      dataDir: join(kadoHome(), "local"),
      port: Number(opts.port),
      recoveryIntervalMs: 30_000,
      log: (line) => print(line),
      github: await readLocalGitHub(),
    });
    await writeInstallation({
      name: "local",
      url: local.url,
      adminToken: local.adminToken,
    });
    print(`coordinator listening at ${local.url}`);
    print(
      "operator commands on this computer now use it; press Ctrl-C to stop",
    );
    const stop = async () => {
      await local.close();
      await dynamo.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
  });

const grant = program.command("grant").description("Enrollment codes");
grant
  .command("create")
  .description("Create a short-lived, single-use code to enroll one computer")
  .option("--ttl <minutes>", "minutes until the code expires", "15")
  .action(async (opts: { ttl: string }) => {
    const admin = await AdminClient.connect();
    const installation = await readInstallation();
    const { code, expiresAt } = await admin.call<{
      code: string;
      expiresAt: string;
    }>("POST", "/v1/admin/grants", { ttlMinutes: Number(opts.ttl) });
    print(`expires ${expiresAt}. On the computer to enroll, run:`);
    print(
      `kado worker enroll --url ${installation?.url} --code ${code} --repo <name>=<path to clone>`,
    );
  });

const worker = program
  .command("worker")
  .summary("Set up, check, start, pause, or manage this computer as a worker")
  .description("This computer as a Kado worker")
  .addHelpText("after", () => {
    const ui = cliUi();

    return [
      "",
      ui.bold("Common workflow:"),
      `  ${ui.cmd("kado worker setup")}                 Guided worker setup (Docker, models, pool, service)`,
      `  ${ui.cmd("kado worker check")}                 Verify readiness (read-only)`,
      `  ${ui.cmd("kado worker pause")} / ${ui.cmd("resume")}       Pause or resume taking new work`,
      resolveHostAdapter().guide.workerHelpServiceLine(ui),
      `  ${ui.cmd("kado guide sizes")}                  Explain work sizes, models, containers, or credentials`,
      "",
    ].join("\n");
  });

worker
  .command("enroll")
  .description("Enroll this computer with a code from kado grant create")
  .requiredOption("--url <url>", "installation URL")
  .requiredOption("--code <code>", "enrollment code")
  .option("--name <name>", "name for this computer", hostname())
  .option(
    "--repo <name=path>",
    "repository name and local clone path (repeatable)",
    collect,
    [],
  )
  .action(
    async (opts: {
      url: string;
      code: string;
      name: string;
      repo: Array<string>;
    }) => {
      const repositories = await parseRepoSpecs(opts.repo);
      const registry = createRegistry();
      const adapters = Object.fromEntries(
        (await registry.discoverAll())
          .filter((d) => d.discovery.installed)
          .map((d) => [d.adapter.id, d.discovery.version ?? "unknown"]),
      );
      const enrolled = await CoordinatorClient.enroll(opts.url, {
        grant: opts.code,
        machineName: opts.name,
        platform: resolveHostAdapter().os,
        versions: {
          protocol: PROTOCOL_VERSION,
          worker: WORKER_VERSION,
          adapters,
        },
      });
      const path = await writeWorkerConfig({
        coordinatorUrl: opts.url,
        workerId: enrolled.workerId,
        token: enrolled.token,
        machineName: opts.name,
        repositories,
      });
      print(`enrolled as ${enrolled.workerId}; configuration in ${path}`);
    },
  );

worker
  .command("start")
  .description("Poll for work and run it in the foreground")
  .option("--once", "run at most one assignment, then exit")
  .option(
    "--fake-agent",
    "run assignments with the scripted test agent only, never a real one (canaries)",
  )
  .option(
    "--cloud",
    "run as a cloud worker: identity and agent credentials from Secrets Manager, repositories from checkouts",
  )
  .option(
    "--claude-login",
    "give your current claude login to the worker container's model proxy (never the agent) when no model key is set; it lasts until it expires",
  )
  .option(
    "--no-egress",
    "start without Kado's egress proxy sidecar (refused when worker.json enforces egress)",
  )
  .action(
    async (opts: {
      once?: boolean;
      fakeAgent?: boolean;
      cloud?: boolean;
      claudeLogin?: boolean;
      egress?: boolean;
    }) => {
      // Inside Kado's worker image the agent runs as its own user. A
      // laptop never runs agents on the host: it starts that image.
      const sandbox = agentSandbox();
      if (!opts.cloud && !sandbox && !opts.fakeAgent) {
        const config = await startConfig();
        const containerConfig = config.container || undefined;
        const { pull: allowPull } = await readHostSettings();
        let check: Awaited<ReturnType<typeof checkContainerRuntime>>;
        if (opts.once) {
          check = await checkContainerRuntime({
            ...(containerConfig?.runtime
              ? { runtime: containerConfig.runtime }
              : {}),
            ...(containerConfig?.image
              ? { image: containerConfig.image }
              : { fallbackImage: PUBLISHED_WORKER_IMAGE }),
          });
        } else {
          const waitController = new AbortController();
          const onStop = () => {
            waitController.abort();
          };
          process.on("SIGINT", onStop);
          process.on("SIGTERM", onStop);
          try {
            const ready = await waitForContainerRuntime({
              ...(containerConfig?.runtime
                ? { runtime: containerConfig.runtime }
                : {}),
              ...(containerConfig?.image
                ? { image: containerConfig.image }
                : { fallbackImage: PUBLISHED_WORKER_IMAGE }),
              signal: waitController.signal,
              log: (message) => print(message),
            });
            if (!ready) return;
            check = ready;
          } finally {
            process.off("SIGINT", onStop);
            process.off("SIGTERM", onStop);
          }
        }
        if (check.runtime && check.status.available && !check.imagePresent) {
          const workerImg = await ensureContainerImage({
            runtime: check.runtime,
            image: check.image,
            fallbackPublished: containerConfig?.image
              ? undefined
              : PUBLISHED_WORKER_IMAGE,
            pull: allowPull,
            onPullStart: (img) => print(`pulling worker image ${img}...`),
          });
          if (workerImg.pulled) {
            print(`pulled worker image ${workerImg.image}`);
          }
          check = {
            ...check,
            image: workerImg.image,
            imagePresent: workerImg.present,
            hints: workerImg.present
              ? []
              : workerImg.hint
                ? [workerImg.hint]
                : check.hints,
          };
        }
        // Kado's egress proxy beside the worker container, with the Kado
        // org's allowlist, unless the config names its own proxy or turns
        // it off. Without its image the worker still starts, and says how
        // to build it.
        // The person's Claude subscription reaches only the container's
        // model proxy, by name like every key, and only when asked.
        const savedEnv = await readWorkerEnv(
          laptopKeyNames(config),
          kadoHome(),
        );
        const mergedSaved = mergeWorkerEnv(savedEnv, process.env);
        const effectiveEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...mergedSaved,
        };
        const useLogin = Boolean(opts.claudeLogin || config.claudeLogin);
        const models = laptopModelCredentials({
          env: effectiveEnv,
          names: LAPTOP_MODEL_KEYS,
          useLogin,
          ...(useLogin && !LAPTOP_MODEL_KEYS.some((name) => effectiveEnv[name])
            ? await readClaudeLogin().then((login) => (login ? { login } : {}))
            : {}),
        });
        if (models.notice) print(models.notice);
        Object.assign(process.env, mergedSaved, models.env);
        const egress = egressSidecarSettings(config, {
          disable: opts.egress === false,
        });
        let sidecar: Awaited<ReturnType<typeof startEgressSidecar>> | undefined;
        if (egress && check.runtime && check.status.available) {
          const egressImg = await ensureContainerImage({
            runtime: check.runtime,
            image: egress.image,
            fallbackPublished:
              egress.image === EGRESS_IMAGE
                ? PUBLISHED_EGRESS_IMAGE
                : undefined,
            pull: allowPull,
            onPullStart: (img) => print(`pulling egress image ${img}...`),
            hintFor: egressImageHint,
          });
          if (egressImg.present) {
            if (egressImg.pulled) {
              print(`pulled egress image ${egressImg.image}`);
            }
            const client = new CoordinatorClient(
              config.coordinatorUrl,
              config.token,
            );
            sidecar = await startEgressSidecar({
              runtime: check.runtime,
              config,
              home: kadoHome(),
              fetchHosts: async (owners) => (await client.egress(owners)).hosts,
              enforce: egress.enforce,
              image: egressImg.image,
              log: (message) => print(message),
            });
          } else {
            const missing = resolveMissingEgressImage({
              image: egress.image,
              enforce: egress.enforce,
            });
            if (missing.action === "throw") {
              throw new Error(missing.message);
            }
            console.error(missing.message);
          }
        }
        try {
          const home = kadoHome();
          const workerEnv: NodeJS.ProcessEnv = {
            ...process.env,
            [DECOY_KEY_ENV]: ensureLaptopDecoyKey(home, process.env),
          };
          const launch = laptopWorkerLaunch({
            config,
            check,
            home,
            env: workerEnv,
            once: opts.once,
            ...(sidecar?.proxy ? { proxy: sidecar.proxy } : {}),
          });
          print(`${config.machineName} runs in Kado's worker container`);
          process.exitCode = await runWorkerContainer({
            ...launch,
            env: workerEnv,
          });
        } finally {
          await sidecar?.stop();
        }
        return;
      }
      // Files the worker makes for a run stay writable by the agent's
      // group; its own config and journal sit where the agent can't go.
      if (sandbox) {
        process.umask(0o002);
        hardenGit();
      }
      // A laptop's sidecar that only logs: while it's down the worker and
      // its runs go direct, as a pool's do, instead of failing on a proxy
      // that doesn't answer.
      const proxyUrl = process.env.HTTPS_PROXY;
      if (
        sandbox &&
        !opts.cloud &&
        proxyUrl &&
        process.env.KADO_EGRESS_ENFORCE === "0"
      ) {
        await followEgressProxy({
          url: proxyUrl,
          env: process.env,
          log: (message) => print(message),
        });
      }
      const cloud = opts.cloud ? await startCloud() : undefined;
      // The published image doesn't carry Claude Code (Anthropic's terms):
      // install the pinned version onto the worker's own disk (root's, the
      // agent only runs it) without holding up the other agents. Off with KADO_CLAUDE_CODE_INSTALL=0.
      const claudeVersion = process.env.KADO_CLAUDE_CODE_VERSION;
      if (
        (cloud || sandbox) &&
        !opts.fakeAgent &&
        claudeVersion &&
        process.env.KADO_CLAUDE_CODE_INSTALL !== "0" &&
        !(await discoverBinary("claude")).installed
      ) {
        // A failed try (no network, a slot mid-install) is tried again
        // every few minutes, so the worker picks Claude up once it can.
        const tryInstall = async () => {
          const status = await ensureClaudeCode({
            version: claudeVersion,
            log: (message) => print(message),
          });
          if (status.state === "failed") {
            setTimeout(() => void tryInstall(), 5 * 60_000).unref();
          }
        };
        void tryInstall();
      }
      const enrolled = cloud ? undefined : await startConfig();
      const config =
        cloud?.config ?? (sandbox ? inContainerConfig(enrolled!) : enrolled!);
      // Model keys stay in this process, for the model proxy. A laptop's
      // container gets the person's own by name from their shell.
      const credentials =
        cloud?.credentials ??
        Object.fromEntries(
          LAPTOP_MODEL_KEYS.flatMap((name) =>
            process.env[name] ? [[name, process.env[name]!]] : [],
          ),
        );
      const proxy =
        cloud || sandbox
          ? new ModelProxy(
              modelUpstreams({
                credentials,
                aws: awsCredentials(),
                // On GCP the worker's own identity mints Gemini's token.
                ...(cloud ? { google: googleAccessToken() } : {}),
                // A keyed local server: its key (from --api-key-env, passed
                // into the container by name) stays here.
                ...(() => {
                  const local = localModelOf(config)?.model;
                  return local?.apiKey ? { local } : {};
                })(),
              }),
              {
                log: (message, data) => print({ msg: message, ...data }),
                // Anthropic's and OpenAI's APIs through the egress proxy,
                // set explicitly, once it enforces; while it only logs they
                // go direct, so a Squid restart can't stop model calls.
                // Bedrock goes to its VPC endpoint.
                ...(cloud?.proxyUrl && cloud.environment.egressEnforce
                  ? { proxy: cloud.proxyUrl }
                  : {}),
              },
            )
          : undefined;
      if (proxy) {
        await proxy.start();
        print(
          `model proxy: ${proxy.serves.length ? proxy.serves.join(", ") : "no model credentials"}`,
        );
      }
      // Kado's guard checks each of the agent's own tool calls first. On by
      // default wherever the agent runs apart from the worker.
      const guard =
        cloud || sandbox
          ? new GuardServer(workerLog(cloud?.environment.poolId))
          : undefined;
      await guard?.start();
      // An instance role's credentials are one request away for anything
      // that can reach instance metadata, whatever the guard reads in a
      // command. Where the agent's user gets an answer, don't start.
      if (sandbox) {
        const answered = await instanceMetadataAnswers(sandbox);
        if (answered) {
          throw new Error(
            `the agent's user (${sandbox.user}) can reach instance metadata at ${answered}, so it could get this machine's cloud credentials. Block it for the agent before starting the worker: see "Cloud credentials" in docs/security.md.`,
          );
        }
      }
      const stateRoot = process.env.KADO_STATE_DIR || undefined;
      const instance = new Worker({
        config,
        home: kadoHome(),
        // Each slot keeps its own journal, so only its own replacement
        // reconciles what it started.
        stateDir:
          stateRoot && cloud?.environment.slot
            ? join(stateRoot, `slot-${cloud.environment.slot}`)
            : stateRoot,
        idleExitMs: cloud?.environment.idleExitMs,
        // Tool versions and package caches, shared by the pool's slots and
        // kept across tasks and containers: their own mount, which the
        // agent may write to, apart from the journals.
        ...(cloud && (process.env.KADO_TOOLS_DIR || stateRoot)
          ? {
              toolCacheDir:
                process.env.KADO_TOOLS_DIR || join(stateRoot!, "tools"),
            }
          : {}),
        ...(sandbox
          ? {
              sandbox,
              workDir: process.env.KADO_WORK_DIR || IMAGE_WORK_DIR,
            }
          : {}),
        ...(proxy ? { modelProxy: proxy } : {}),
        ...(guard ? { guard } : {}),
        // The guard follows the installation's egress setting: a pool's
        // KADO_EGRESS_ENFORCE, or a laptop container's from its sidecar.
        // Fails closed (enforced) unless explicitly set to "0".
        ...(process.env.KADO_EGRESS_ENFORCE
          ? { egressEnforce: process.env.KADO_EGRESS_ENFORCE !== "0" }
          : {}),
        registry: opts.fakeAgent
          ? new AdapterRegistry([new FakeAgent()])
          : createRegistry(config.agents),
        log: workerLog(cloud?.environment.poolId),
        // This same CLI, so agents can run `kado-notes`.
        notesCommand: selfCommand(),
      });
      if (opts.once) {
        await instance.reconcilePending();
        print(await instance.runOnce());
        await proxy?.close();
        await guard?.close();
        return;
      }
      drainOnShutdown(instance, print);
      print(`${config.machineName} is polling ${config.coordinatorUrl}`);
      await instance.run();
      // Exit as soon as the loop ends; idle connections must not hold the
      // process open into a container's stop timeout.
      process.exit(0);
    },
  );

worker
  .command("check")
  .description(
    "Check this computer can run Kado's worker: sign-in, enrollment, coordinator, container runtime, and images. Exits 1 if not.",
  )
  .action(async () => {
    const checks = await runWorkerCheck();
    printChecks(checks);
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
  });

addAuthCommands(program);
addSignInCommands(program);
addChatCommands(program);
addWorkerCommands(worker);
addGuideCommand(program);
addUpdateCommand(program);

/** A worker as `worker list` shows it: its pool, sizes, pause, local model and containers. */
const workerRow = (w: {
  workerId: string;
  machineName: string;
  kind?: string;
  poolId?: string;
  memberOf?: string;
  levels?: Array<string>;
  local?: boolean;
  paused?: boolean;
  pausedReason?: string;
  localModel?: LocalModelStatus | null;
  container?: ContainerStatus | null;
  polledAt?: string;
  revokedAt?: string;
}) => ({
  workerId: w.workerId,
  machineName: w.machineName,
  kind: w.kind ?? "laptop",
  pool: w.poolId ?? w.memberOf ?? null,
  // A member's sizes are an operator's to set; a container's are its
  // pool's; a laptop outside a pool takes any size.
  sizes: w.memberOf ? (w.levels ?? ["small"]) : w.poolId ? "the pool's" : "all",
  ...(w.memberOf ? { member: true, local: w.local !== false } : {}),
  paused: w.paused ? w.pausedReason || true : false,
  localModel: w.localModel
    ? w.localModel.available
      ? `${w.localModel.model ?? "a model"} available`
      : `unavailable: ${w.localModel.detail ?? "not checked"}`
    : "none",
  ...(w.memberOf || w.container
    ? {
        containers: w.container
          ? w.container.available
            ? `${w.container.runtime ?? "docker"} ${w.container.version ?? ""}`.trim()
            : `unavailable: ${w.container.detail ?? "not checked"}`
          : "not reported",
      }
    : {}),
  ...(w.polledAt ? { polledAt: w.polledAt } : {}),
  ...(w.revokedAt ? { revokedAt: w.revokedAt } : {}),
});

worker
  .command("list")
  .description(
    "List enrolled computers: pool, sizes, whether paused, local model and container runtime",
  )
  .option("--json", "every field, as stored")
  .action(async (opts: { json?: boolean }) => {
    const result = await (
      await AdminClient.connect()
    ).call<{ workers: Array<Parameters<typeof workerRow>[0]> }>(
      "GET",
      "/v1/admin/workers",
    );
    print(opts.json ? result : { workers: result.workers.map(workerRow) });
  });

worker
  .command("join <workerId> <pool>")
  .description(
    "Add a computer to a pool (operator): it takes the pool's work for any of its owners' repositories, for roles of these sizes, in containers; never QA",
  )
  .option(
    "--sizes <sizes>",
    "model sizes of work it takes, comma-separated: tiny, small, medium, large, huge (default small)",
    "small",
  )
  .option("--no-local", "never run work on its own local model")
  .action(
    async (
      workerId: string,
      id: string,
      opts: { sizes: string; local: boolean },
    ) =>
      print(
        await (
          await AdminClient.connect()
        ).call("PUT", `/v1/admin/workers/${workerId}/membership`, {
          pool: id,
          levels: parseSizes(opts.sizes),
          local: opts.local,
        }),
      ),
  );

worker
  .command("leave <workerId>")
  .description("Take a computer out of its pool (operator)")
  .action(async (workerId: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("DELETE", `/v1/admin/workers/${workerId}/membership`),
    ),
  );

worker
  .command("pause")
  .description(
    "Stop this computer taking work until kado worker resume; a run under way finishes",
  )
  .option("--reason <text>", "why, shown in kado worker list")
  .action(async (opts: { reason?: string }) => {
    await pauseWorker(kadoHome(), opts.reason);
    print("paused; kado worker resume to take work again");
  });

worker
  .command("resume")
  .description("Take work again after kado worker pause")
  .action(async () => {
    print(
      (await resumeWorker(kadoHome()))
        ? "resumed"
        : "wasn't paused by hand (a held lock may still pause it)",
    );
  });

worker
  .command("set")
  .description(
    "Change this computer's settings: which organizations' Slack conversations it answers, and its models per tier",
  )
  .option(
    "--conversations <orgs>",
    "comma-separated organizations whose conversations this computer answers; empty to stop",
  )
  .option(
    "--models <file>",
    'JSON of each agent\'s model per tier, e.g. {"claude":{"small":"…","medium":"…","large":"…"}}',
  )
  .option(
    "--max-tier <tier>",
    "the largest size this computer runs: tiny, small, medium, large or huge",
  )
  .action(
    async (opts: {
      conversations?: string;
      models?: string;
      maxTier?: string;
    }) => {
      const config = await readWorkerConfig();
      const next = {
        ...config,
        ...(opts.conversations !== undefined
          ? {
              conversationsFor: opts.conversations
                .split(",")
                .map((o) => o.trim().toLowerCase())
                .filter(Boolean),
            }
          : {}),
        ...(opts.models
          ? {
              models: WorkerConfig.shape.models
                .unwrap()
                .parse(JSON.parse(await readFile(opts.models, "utf8"))),
            }
          : {}),
        ...(opts.maxTier ? { maxTier: ModelSize.parse(opts.maxTier) } : {}),
      };
      await writeWorkerConfig(next);
      print({
        conversationsFor: next.conversationsFor ?? [],
        models: next.models ?? {},
        maxTier: next.maxTier ?? "none",
      });
    },
  );

worker
  .command("revoke <workerId>")
  .description("Revoke a computer; it can no longer claim or report work")
  .action(async (workerId: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("POST", `/v1/admin/workers/${workerId}/revoke`),
    ),
  );

const repo = program
  .command("repo")
  .summary("Configure repository branch, PR, and check conventions")
  .description(
    "Repository conventions: target branch, branch names, when PRs go ready, notes for the agent",
  );

const readWorkflowFlags = async (
  agentLoopPath: string | undefined,
  hookWorkflowPaths: ReadonlyArray<string> | undefined,
) => ({
  agentLoop:
    agentLoopPath !== undefined
      ? compileWorkflowText(
          await readFile(agentLoopPath, "utf8"),
          "loop",
          agentLoopPath,
        )
      : undefined,
  hookWorkflows: hookWorkflowPaths?.length
    ? await Promise.all(
        hookWorkflowPaths.map(async (file) =>
          compileWorkflowText(await readFile(file, "utf8"), "hooks", file),
        ),
      )
    : undefined,
});

const RepositoryListResponse = z.object({
  repositories: z.array(
    z.looseObject({
      name: z.string(),
      settings: z.unknown(),
    }),
  ),
});

repo
  .command("set <owner/repo>")
  .description(
    "Set a repository's conventions from a markdown file with frontmatter",
  )
  .option("--file <path>", "the repository's process file (.md)")
  .option(
    "--agent-loop <path>",
    "GFL or JSON agent loop file overriding the organization default",
  )
  .option("--clear-agent-loop", "remove this repository's custom agent loop")
  .option(
    "--hook-workflow <path>",
    "GFL or JSON central hook policy file for this repository (repeatable)",
    collect,
    [],
  )
  .option(
    "--clear-hook-workflows",
    "remove this repository's custom hook workflows",
  )
  .action(
    async (
      name: string,
      opts: {
        file?: string;
        agentLoop?: string;
        clearAgentLoop?: boolean;
        hookWorkflow: Array<string>;
        clearHookWorkflows?: boolean;
      },
    ) => {
      if (
        opts.file === undefined &&
        opts.agentLoop === undefined &&
        !opts.clearAgentLoop &&
        opts.hookWorkflow.length === 0 &&
        !opts.clearHookWorkflows
      ) {
        throw new Error(
          "give --file or a workflow option (--agent-loop, --clear-agent-loop, --hook-workflow, --clear-hook-workflows)",
        );
      }
      if (opts.agentLoop !== undefined && opts.clearAgentLoop) {
        throw new Error("give --agent-loop or --clear-agent-loop, not both");
      }
      if (opts.hookWorkflow.length > 0 && opts.clearHookWorkflows) {
        throw new Error(
          "give --hook-workflow or --clear-hook-workflows, not both",
        );
      }
      const parsed =
        opts.file !== undefined
          ? parseRepositoryFile(await readFile(opts.file, "utf8"))
          : undefined;
      const { agentLoop, hookWorkflows } = await readWorkflowFlags(
        opts.agentLoop,
        opts.hookWorkflow,
      );
      const [owner, rest] = splitRepository(name);
      const admin = await AdminClient.connect();
      const { repositories } = RepositoryListResponse.parse(
        await admin.call("GET", "/v1/admin/repositories"),
      );
      const fullName = `${owner}/${rest}`.toLowerCase();
      const found = repositories.find((r) => r.name.toLowerCase() === fullName);
      const existing = found
        ? RepositorySettings.parse(found.settings)
        : undefined;
      const settings = mergeRepositorySettings({
        existing,
        parsed,
        agentLoop,
        hookWorkflows,
        clearAgentLoop: opts.clearAgentLoop,
        clearHookWorkflows: opts.clearHookWorkflows,
      });
      print(
        await admin.call(
          "PUT",
          `/v1/admin/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(rest)}`,
          settings,
        ),
      );
    },
  );

repo
  .command("list")
  .description("Repositories with conventions set")
  .action(async () => {
    const admin = await AdminClient.connect();
    print(await admin.call("GET", "/v1/admin/repositories"));
  });

repo
  .command("remove <owner/repo>")
  .description("Go back to the defaults: default branch, type/slug-id branches")
  .action(async (name: string) => {
    const [owner, rest] = splitRepository(name);
    const admin = await AdminClient.connect();
    print(
      await admin.call(
        "DELETE",
        `/v1/admin/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(rest)}`,
      ),
    );
  });

const board = program
  .command("board")
  .summary("Configure project boards and card movement rules")
  .description(
    "Project boards Kado follows: card moves, ticket rules and notes for the agent",
  );

board
  .command("set <owner/number>")
  .description(
    "Follow a board, from a markdown file whose frontmatter names the columns",
  )
  .requiredOption("--file <path>", "the board's process file (.md)")
  .action(async (name: string, opts: { file: string }) => {
    const settings = parseBoardFile(await readFile(opts.file, "utf8"));
    const [owner, number] = splitBoard(name);
    const admin = await AdminClient.connect();
    const result = await admin.call<{
      indexed: number;
      unreadable: number;
    }>(
      "PUT",
      `/v1/admin/boards/${encodeURIComponent(owner)}/${number}`,
      settings,
    );
    print(result);
    if (result.unreadable > 0) {
      print(
        `${result.unreadable} card(s) are issues the board's owner can't read; Kado records them the next time they change on the board`,
      );
    }
  });

board
  .command("list")
  .description("Boards Kado follows")
  .action(async () => {
    const admin = await AdminClient.connect();
    print(await admin.call("GET", "/v1/admin/boards"));
  });

board
  .command("remove <owner/number>")
  .description("Stop following a board; its cards stay where they are")
  .action(async (name: string) => {
    const [owner, number] = splitBoard(name);
    const admin = await AdminClient.connect();
    print(
      await admin.call(
        "DELETE",
        `/v1/admin/boards/${encodeURIComponent(owner)}/${number}`,
      ),
    );
  });

const org = program
  .command("org")
  .summary("Configure Kado orgs (budgets, roles, models, memory, Figma)")
  .description(
    "Kado orgs: one Slack workspace and its GitHub organizations, sharing a budget, hours, roles, models, QA logins and Figma. Every <org> is a Kado org id or one of its GitHub organizations",
  );

const kadoOrgPath = (ref: string, rest = "") =>
  `/v1/admin/kado-orgs/${encodeURIComponent(ref)}${rest}`;

/** A Kado org's connections, admins, cap and spend, for people. */
const kadoOrgLines = (view: KadoOrgView & { spend?: OrgSpend }) => [
  `${view.id}  ${view.name}${view.seeded ? "" : "  (a GitHub organization no Kado org claims yet)"}`,
  `  GitHub: ${view.githubOrgs.join(", ") || "none"}`,
  ...(view.slackTeam ? [`  Slack: ${view.slackTeam}`] : []),
  `  admins: ${view.admins.join(", ") || "none"} (and the owners of its GitHub organizations)`,
  ...view.connections.map(
    (c) =>
      `  ${c.provider} ${c.accountId}  ${c.status}  ${c.capabilities.join(",")}  by ${c.connectedBy} ${c.connectedAt.slice(0, 10)}${c.lastUsedAt ? `  used ${c.lastUsedAt.slice(0, 10)}` : ""}${c.lastError ? `  error: ${c.lastError}` : ""}${c.hasSecret ? "  secret set" : ""}${c.figmaWrite ? `  Designer writes (${c.figmaWrite.mode}) to ${[...c.figmaWrite.files.map((f) => `file ${f}`), ...c.figmaWrite.projects.map((p) => `project ${p}`)].join(", ")}` : ""}`,
  ),
  ...(view.spend ? spendLines(view.spend).map((l) => `  ${l}`) : []),
  ...(view.migratedAt
    ? []
    : view.seeded
      ? ["  not migrated: reads fall back to its GitHub organizations' records"]
      : []),
];

org
  .command("list")
  .description("Every Kado org, with its connections, cap and spend")
  .option("--json", "every field")
  .action(async (opts: { json?: boolean }) => {
    const { orgs } = await (
      await AdminClient.connect()
    ).call<{ orgs: Array<KadoOrgView & { spend?: OrgSpend }> }>(
      "GET",
      "/v1/admin/kado-orgs",
    );
    if (opts.json) return print(orgs);
    if (!orgs.length) {
      return print(
        "no Kado orgs yet; kado org migrate makes them from Slack links",
      );
    }
    for (const view of orgs) print(kadoOrgLines(view).join("\n"));
  });

org
  .command("show <org>")
  .description("A Kado org: its connections, admins, cap and spend")
  .option("--json", "every field")
  .action(async (ref: string, opts: { json?: boolean }) => {
    const view = await (
      await AdminClient.connect()
    ).call<KadoOrgView & { spend?: OrgSpend }>("GET", kadoOrgPath(ref));
    print(opts.json ? view : kadoOrgLines(view).join("\n"));
  });

org
  .command("create <id>")
  .description(
    "Make a Kado org, such as kado org create mercury --name Mercury; then connect its GitHub organizations and Slack workspace",
  )
  .requiredOption("--name <name>", "what people call it")
  .option(
    "--admin <login>",
    "a GitHub login who may change its settings (repeatable)",
    collect,
    [],
  )
  .action(async (id: string, opts: { name: string; admin: Array<string> }) => {
    print(
      await (
        await AdminClient.connect()
      ).call("POST", "/v1/admin/kado-orgs", {
        id,
        name: opts.name,
        ...(opts.admin.length ? { admins: opts.admin } : {}),
      }),
    );
  });

/**
 * The ContextNest secret's ARN and a client for it: nest keys by
 * `<kado org>/<label>`. Installations attached before ContextNest was added
 * find the ARN on the stack.
 */
const nestSecret = async () => {
  const installation = await readInstallation();
  if (!installation) throw new Error("deploy or attach first");
  const arn =
    installation.contextNestSecretArn ??
    (installation.region && installation.profile
      ? (
          await attachInstallation({
            name: installation.name,
            region: installation.region,
            profile: installation.profile,
          })
        ).contextNestSecretArn
      : undefined);
  if (!arn) {
    throw new Error(
      "this installation has no ContextNest secret yet; deploy the latest version first",
    );
  }
  const client = new SecretsManagerClient({
    region: installation.region,
    profile: installation.profile,
  });
  const read = async () =>
    StringFields.parse(
      JSON.parse(
        (await client.send(new GetSecretValueCommand({ SecretId: arn })))
          .SecretString ?? "{}",
      ),
    );
  const write = (keys: Record<string, string>) =>
    client.send(
      new PutSecretValueCommand({
        SecretId: arn,
        SecretString: JSON.stringify(keys),
      }),
    );
  // Secrets Manager has no conditional write, so a concurrent update by
  // another admin could overwrite this one. Set or remove one entry, then
  // read back. Redo it only when the entry still holds the value it had
  // before (our write was lost); any other value means someone else changed
  // this nest's key meanwhile, and redoing would clobber theirs.
  const change = async (
    id: string,
    key: string | undefined,
  ): Promise<string | undefined> => {
    const first = (await read())[id];
    for (let attempt = 0; attempt < 5; attempt++) {
      const keys = await read();
      const before = keys[id];
      if (key === undefined) delete keys[id];
      else keys[id] = key;
      await write(keys);
      const after = (await read())[id];
      if (after === key) return first;
      if (after !== before) {
        throw new Error(
          `the nest key for ${id} was changed by someone else while this ran; check it and run the command again`,
        );
      }
    }
    throw new Error(
      `couldn't confirm the nest key change for ${id}; another update kept overwriting it. Run the command again`,
    );
  };
  // Remove every key of one nest label but `keep`: what an earlier URL
  // left behind, or all of them when the nest is disconnected.
  const prune = async (prefix: string, keep?: string): Promise<void> => {
    // `org/label` alone is where keys were kept before they were per URL.
    const stale = (keys: Record<string, string>) =>
      Object.keys(keys).filter(
        (id) =>
          (id.startsWith(prefix) || id === prefix.slice(0, -1)) && id !== keep,
      );
    for (let attempt = 0; attempt < 5; attempt++) {
      const keys = await read();
      const gone = stale(keys);
      if (!gone.length) return;
      for (const id of gone) delete keys[id];
      await write(keys);
    }
    throw new Error(
      `couldn't remove old nest keys under ${prefix}; another update kept overwriting them. Run the command again`,
    );
  };
  return { change, prune };
};

org
  .command("connect <org> <provider> <account>")
  .description(
    "Connect an account: github <login>, slack <team id>, figma <label>, contextnest <label>, mcp <name> or openhi <label>. A GitHub organization or Slack workspace in another Kado org is refused; one Slack workspace per Kado org. A ContextNest nest is read-only memory unless connected with --capability memory --capability memory-write, which also lets Kado write its own notes into the nest's kado/ folder (the key then needs write access there): give its MCP endpoint with --url and pipe its key in with --key-stdin (kado org connect <org> contextnest main --url https://<server>/nests/<id>/mcp --key-stdin < key.txt). Kado opens the nest and reads its structure right away, and marks the connection failed with the reason if it can't. An organization on ContextNest doesn't get Kado's learned notes. An mcp connector is an HTTP MCP server of your own that Kado's assistant may call from the coordinator: kado org connect <org> mcp crm --url https://<server>/mcp --key-stdin --tool search:read --tool create_ticket:write < key.txt. Only the listed tools are ever called; a write tool runs only after a person approves it, and the key never leaves the coordinator. openhi syncs the org's durable OHIR records to an OpenHI API, hosted or your own, in the background, after Kado's outbound secret scan: kado org connect <org> openhi main --url https://api.openhi.org --key-stdin < key.txt",
  )
  .option("--capability <name>", "what it's used for (repeatable)", collect, [])
  .option(
    "--url <url>",
    "contextnest: the nest's MCP endpoint; mcp: the server's; openhi: the OpenHI API's base URL",
  )
  .option("--key-stdin", "contextnest, mcp, openhi: read the key from stdin")
  .option(
    "--tool <name:read|write>",
    "mcp: a tool Kado may call, as read or write (repeatable; at least one)",
    collect,
    [],
  )
  .action(
    async (
      ref: string,
      provider: string,
      account: string,
      opts: {
        capability: Array<string>;
        url?: string;
        keyStdin?: boolean;
        tool: Array<string>;
      },
    ) => {
      const admin = await AdminClient.connect();
      if (
        provider !== "contextnest" &&
        provider !== "mcp" &&
        provider !== "openhi"
      ) {
        print(
          await admin.call("PUT", kadoOrgPath(ref, "/connections"), {
            provider,
            accountId: account,
            ...(opts.capability.length
              ? { capabilities: opts.capability }
              : {}),
          }),
        );
        return;
      }
      if (!opts.url) throw new Error("give the MCP endpoint with --url");
      const mcpTools =
        provider === "mcp"
          ? opts.tool.map((t) => {
              const [name, access, ...rest] = t.split(":");
              if (!name || rest.length || !["read", "write"].includes(access)) {
                throw new Error(`--tool ${t}: use <name>:read or <name>:write`);
              }
              return { name, access };
            })
          : undefined;
      if (provider === "mcp" && !mcpTools?.length) {
        throw new Error(
          "list the tools Kado may call with --tool <name>:read or <name>:write",
        );
      }
      if (!opts.keyStdin) {
        throw new Error("give the key on stdin with --key-stdin");
      }
      if (process.stdin.isTTY) {
        throw new Error(
          "pipe the key in: kado org connect ... --key-stdin < key.txt",
        );
      }
      let key = "";
      for await (const chunk of process.stdin) key += String(chunk);
      key = key.trim();
      if (!key) throw new Error("the key on stdin was empty");
      await connectNest(
        { admin, secret: await nestSecret(), print, path: kadoOrgPath },
        {
          ref,
          provider,
          account,
          url: opts.url,
          key,
          mcpTools,
          capabilities: opts.capability,
        },
      );
    },
  );

org
  .command("disconnect <org> <provider> <account>")
  .description("Disconnect an account; it can then join another Kado org")
  .action(async (ref: string, provider: string, account: string) => {
    const admin = await AdminClient.connect();
    await admin.call(
      "DELETE",
      kadoOrgPath(
        ref,
        `/connections/${encodeURIComponent(provider)}/${encodeURIComponent(account)}`,
      ),
    );
    if (
      provider === "contextnest" ||
      provider === "mcp" ||
      provider === "openhi"
    ) {
      // The nest key goes with the connection; the coordinator has put an
      // org with no nest left back on Kado's own notes.
      await pruneNestKeys(
        { admin, secret: await nestSecret(), print, path: kadoOrgPath },
        ref,
        provider,
        account,
      );
    }
    print(`disconnected ${provider} ${account}`);
  });

const admins = org
  .command("admins")
  .description(
    "Who may change a Kado org's settings, besides its GitHub organizations' owners",
  );

admins
  .command("add <org> <logins...>")
  .description("Add admins by GitHub login")
  .action(async (ref: string, logins: Array<string>) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", kadoOrgPath(ref, "/admins"), { add: logins }),
    );
  });

admins
  .command("remove <org> <logins...>")
  .description("Remove admins by GitHub login")
  .action(async (ref: string, logins: Array<string>) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", kadoOrgPath(ref, "/admins"), { remove: logins }),
    );
  });

const egress = org
  .command("egress")
  .description(
    "Hosts a Kado org's runs may reach beyond Kado's base allowlist, such as a QA environment or an API its tests call",
  );

egress
  .command("add <org> <hosts...>")
  .description("Allow hosts, such as staging.example.com or *.example.com")
  .action(async (ref: string, hosts: Array<string>) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", kadoOrgPath(ref, "/egress"), { add: hosts }),
    );
  });

egress
  .command("remove <org> <hosts...>")
  .description("Stop allowing hosts")
  .action(async (ref: string, hosts: Array<string>) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", kadoOrgPath(ref, "/egress"), { remove: hosts }),
    );
  });

org
  .command("migrate")
  .description(
    "Make Kado orgs from each Slack workspace and the GitHub organizations linked to it, and copy each GitHub organization's hours, cap, roles, models, QA logins and organization notes in. A dry run unless --apply; old records stay, and applying again changes nothing",
  )
  .option("--apply", "do it")
  .option("--json", "every field")
  .action(async (opts: { apply?: boolean; json?: boolean }) => {
    const report = await (
      await AdminClient.connect()
    ).call<MigrationReport>("POST", "/v1/admin/kado-orgs/migrate", {
      apply: opts.apply === true,
    });
    if (opts.json) return print(report);
    print(
      report.applied
        ? "applied:"
        : "dry run (nothing changed; --apply to do it):",
    );
    if (!report.steps.length) print("  nothing to do");
    for (const step of report.steps) print(`  ${step.kadoOrg}: ${step.detail}`);
    if (report.conflicts.length) {
      print(
        "conflicts (the kept one is used; the others are left where they are):",
      );
      for (const c of report.conflicts) {
        print(`  ${c.kadoOrg} ${c.item}: kept ${c.kept}`);
        for (const other of c.others) {
          print(`    not ${other.from}: ${other.value}`);
        }
      }
    }
  });

org
  .command("figma <org>")
  .description(
    "Give Kado a read-only Figma token for a Kado org, piped in so it stays out of your shell history: pbpaste | kado org figma <org>. Use a personal access token with only file_content:read, from an account that can view the team's files. It's kept under the Kado org, and every GitHub organization in it uses it.",
  )
  .option("--remove", "forget the Kado org's token")
  .option("--label <label>", "the Figma connection's name", "figma")
  .action(async (owner: string, opts: { remove?: boolean; label: string }) => {
    const installation = await readInstallation();
    if (!installation) throw new Error("deploy or attach first");
    // Installations attached before Figma was added find it on the stack.
    const arn =
      installation.figmaSecretArn ??
      (installation.region && installation.profile
        ? (
            await attachInstallation({
              name: installation.name,
              region: installation.region,
              profile: installation.profile,
            })
          ).figmaSecretArn
        : undefined);
    if (!arn) {
      throw new Error(
        "this installation has no Figma secret yet; deploy the latest version first",
      );
    }
    const client = new SecretsManagerClient({
      region: installation.region,
      profile: installation.profile,
    });
    const current = StringFields.parse(
      JSON.parse(
        (await client.send(new GetSecretValueCommand({ SecretId: arn })))
          .SecretString ?? "{}",
      ),
    );
    // Kept under the Kado org's id; Kado reads that first, then the GitHub
    // organization's login, where tokens were kept before Kado orgs.
    const admin = await AdminClient.connect();
    const view = await admin.call<KadoOrgView>("GET", kadoOrgPath(owner));
    const key = view.id;
    if (opts.remove) {
      delete current[key];
      delete current[owner.toLowerCase()];
    } else {
      if (process.stdin.isTTY) {
        throw new Error(
          "pipe the token in, such as: pbpaste | kado org figma " + owner,
        );
      }
      let token = "";
      for await (const chunk of process.stdin) token += String(chunk);
      token = token.trim();
      if (!/^figd_[\w-]+$/.test(token)) {
        throw new Error(
          "that isn't a Figma personal access token (they start with figd_)",
        );
      }
      // Checked before it's kept: Figma says whose it is.
      const me = await fetch("https://api.figma.com/v1/me", {
        headers: { "x-figma-token": token },
      });
      if (!me.ok) {
        throw new Error(`Figma refused the token: ${me.status}`);
      }
      const { handle, email } = (await me.json()) as {
        handle?: string;
        email?: string;
      };
      current[key] = token;
      print(`token belongs to ${handle ?? "?"} (${email ?? "no email"})`);
    }
    await client.send(
      new PutSecretValueCommand({
        SecretId: arn,
        SecretString: JSON.stringify(current),
      }),
    );
    if (view.seeded) {
      if (opts.remove) {
        await admin
          .call(
            "DELETE",
            kadoOrgPath(
              key,
              `/connections/figma/${encodeURIComponent(opts.label)}`,
            ),
          )
          .catch(() => undefined);
      } else {
        await admin.call("PUT", kadoOrgPath(key, "/connections"), {
          provider: "figma",
          accountId: opts.label,
          status: "active",
          hasSecret: true,
        });
      }
    }
    print(
      opts.remove
        ? `forgot ${key}'s Figma token`
        : `stored ${key}'s Figma token; Kado reads it within five minutes`,
    );
  });

org
  .command("figma-write <org>")
  .description(
    "Let the Designer write to a Kado org's Figma, in the files or projects you name (the org's Figma connection comes first: kado org figma). By default it only adds new pages and frames; --mode edit also lets it update frames Kado made itself, never ones people made. --remove stops writes.",
  )
  .option("--file <key...>", "a file key, from figma.com/design/<key>")
  .option(
    "--project <id...>",
    "a project id, from figma.com/files/project/<id>",
  )
  .option("--mode <mode>", "add (default) or edit", "add")
  .option("--remove", "stop writes; the Designer only reads again")
  .action(
    async (
      owner: string,
      opts: {
        file?: Array<string>;
        project?: Array<string>;
        mode: string;
        remove?: boolean;
      },
    ) => {
      const admin = await AdminClient.connect();
      const scope = opts.remove
        ? null
        : FigmaWriteScope.parse({
            files: opts.file ?? [],
            projects: opts.project ?? [],
            mode: opts.mode,
          });
      await admin.call("PUT", kadoOrgPath(owner, "/figma-write"), { scope });
      print(
        scope
          ? `${owner}'s Designer may ${scope.mode === "edit" ? "add to, and edit its own frames in," : "add new pages and frames to"} ${[...scope.files.map((f) => `file ${f}`), ...scope.projects.map((p) => `project ${p}`)].join(", ")}`
          : `${owner}'s Designer only reads Figma now`,
      );
    },
  );

org
  .command("hours <owner>")
  .description("An organization's working hours (the defaults until set)")
  .action(async (owner: string) => {
    const admin = await AdminClient.connect();
    print(
      await admin.call(
        "GET",
        `/v1/admin/orgs/${encodeURIComponent(owner)}/settings`,
      ),
    );
  });

org
  .command("set-hours <owner>")
  .description(
    "Change an organization's working hours, when Kado checks in and nudges; anything left out stays",
  )
  .option("--time-zone <zone>", "an IANA time zone, such as America/New_York")
  .option("--days <days>", "working days, such as mon,tue,wed,thu,fri")
  .option("--start <HH:MM>", "when the working day starts")
  .option("--end <HH:MM>", "when it ends")
  .option("--checkin-every <hours>", "hours between check-ins on a board")
  .action(
    async (
      owner: string,
      opts: {
        timeZone?: string;
        days?: string;
        start?: string;
        end?: string;
        checkinEvery?: string;
      },
    ) => {
      const admin = await AdminClient.connect();
      const path = `/v1/admin/orgs/${encodeURIComponent(owner)}/settings`;
      const current = (await admin.call("GET", path)) as Record<
        string,
        unknown
      >;
      print(
        await admin.call("PUT", path, {
          ...current,
          ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
          ...(opts.days
            ? { days: opts.days.split(",").map((d) => d.trim().toLowerCase()) }
            : {}),
          ...(opts.start ? { start: opts.start } : {}),
          ...(opts.end ? { end: opts.end } : {}),
          ...(opts.checkinEvery
            ? { checkinEveryHours: Number(opts.checkinEvery) }
            : {}),
        }),
      );
    },
  );

org
  .command("set <owner>")
  .description(
    "Change an organization's general settings; anything left out stays",
  )
  .option(
    "--qa-people-cards <on|off>",
    "also QA cards people built when they enter Testing, when a merged PR changes more than docs, CI or tests (off by default)",
  )
  .option(
    "--memory-provider <dynamodb|contextnest>",
    "where agents' notes come from: dynamodb is Kado's own (learned notes, proposals, digests); contextnest reads the org's nest: a connected one (read-only, no learned notes) or, in Kado Cloud, its built-in nest (see 'kado org nest')",
  )
  .option(
    "--clear-memory-selector",
    "contextnest: go back to the default selector (published documents)",
  )
  .option(
    "--memory-selector <selector>",
    "contextnest: the selector for the notes every run reads, such as '#engineering' (published documents when unset); a repository's own is set in its settings file as memorySelector",
  )
  .option(
    "--ooda-default <on|off>",
    "enable the built-in OODA agent loop by default for unconfigured code runs (off by default)",
  )
  .option(
    "--agent-loop <path>",
    "default GFL or JSON agent loop file for runs in this organization",
  )
  .option("--clear-agent-loop", "remove the organization's default agent loop")
  .option(
    "--hook-workflow <path>",
    "default GFL or JSON central hook policy file applied across this organization (repeatable)",
    collect,
    [],
  )
  .option(
    "--clear-hook-workflows",
    "remove the organization's default hook workflows",
  )
  .action(
    async (
      owner: string,
      opts: {
        qaPeopleCards?: string;
        memoryProvider?: string;
        memorySelector?: string;
        clearMemorySelector?: boolean;
        oodaDefault?: string;
        agentLoop?: string;
        clearAgentLoop?: boolean;
        hookWorkflow: Array<string>;
        clearHookWorkflows?: boolean;
      },
    ) => {
      if (opts.memorySelector !== undefined && opts.clearMemorySelector) {
        throw new Error(
          "give --memory-selector or --clear-memory-selector, not both",
        );
      }
      if (opts.agentLoop !== undefined && opts.clearAgentLoop) {
        throw new Error("give --agent-loop or --clear-agent-loop, not both");
      }
      if (opts.hookWorkflow.length > 0 && opts.clearHookWorkflows) {
        throw new Error(
          "give --hook-workflow or --clear-hook-workflows, not both",
        );
      }
      const enableOodaDefault =
        opts.oodaDefault !== undefined
          ? onOff(opts.oodaDefault, "--ooda-default")
          : undefined;
      const {
        agentLoop: defaultAgentLoop,
        hookWorkflows: defaultHookWorkflows,
      } = await readWorkflowFlags(opts.agentLoop, opts.hookWorkflow);
      const admin = await AdminClient.connect();
      const path = `/v1/admin/orgs/${encodeURIComponent(owner)}/settings`;
      const current = StoredOrgSettings.parse(await admin.call("GET", path));
      const {
        memorySelector: _ms,
        defaultAgentLoop: _al,
        defaultHookWorkflows: _hw,
        ...rest
      } = current;
      const next = OrgSettings.parse({
        ...rest,
        ...(!opts.clearMemorySelector && current.memorySelector !== undefined
          ? { memorySelector: current.memorySelector }
          : {}),
        ...(!opts.clearAgentLoop && current.defaultAgentLoop !== undefined
          ? { defaultAgentLoop: current.defaultAgentLoop }
          : {}),
        ...(!opts.clearHookWorkflows &&
        current.defaultHookWorkflows !== undefined
          ? { defaultHookWorkflows: current.defaultHookWorkflows }
          : {}),
        ...(opts.qaPeopleCards !== undefined
          ? { qaPeopleCards: onOff(opts.qaPeopleCards, "--qa-people-cards") }
          : {}),
        ...(opts.memoryProvider !== undefined
          ? { memoryProvider: opts.memoryProvider }
          : {}),
        ...(opts.memorySelector !== undefined
          ? { memorySelector: opts.memorySelector }
          : {}),
        ...(enableOodaDefault !== undefined ? { enableOodaDefault } : {}),
        ...(defaultAgentLoop ? { defaultAgentLoop } : {}),
        ...(defaultHookWorkflows ? { defaultHookWorkflows } : {}),
      });
      print(await admin.call("PUT", path, next));
    },
  );

const orgPath = (owner: string, rest = "") =>
  `/v1/admin/orgs/${encodeURIComponent(owner)}${rest}`;

/** The person-facing skill library route (owners write; members read). */
const orgSkillsPath = (owner: string, name?: string) =>
  `/v1/me/orgs/${encodeURIComponent(owner)}/skills${
    name === undefined ? "" : `/${encodeURIComponent(name)}`
  }`;

const orgSkills = org
  .command("skills")
  .alias("skill")
  .summary("Pack and publish an org's Agent Skills")
  .description(
    "An org's skill library: pack a local Agent Skill folder (SKILL.md plus scripts/, references/, assets/) and publish it, or read and remove what is there. Anyone in the org reads; its owners write",
  );

orgSkills
  .command("add <owner> <folder>")
  .alias("push")
  .summary("Pack a skill folder and put it in an org's library")
  .description(
    "Packs a local Agent Skill folder, normalizes what is lossless (BOM, CRLF, ./ paths, OS junk), warns about quality and budget, refuses secrets, symlinks, harness escape hatches and collisions, then puts it in the org's library. owner is a Kado org id or one of its GitHub organizations",
  )
  .option(
    "--name <name>",
    "the skill's name (else its SKILL.md frontmatter name)",
  )
  .option("--json", "print the packed skill and the stored reply")
  .action(
    async (
      owner: string,
      folder: string,
      opts: {
        name?: string;
        json?: boolean;
      },
    ) => {
      const packed = await packSkillDirectory(folder, {
        ...(opts.name !== undefined ? { name: opts.name } : {}),
      });
      if (!packed.ok) throw new Error(packed.reason);
      const client = await UserClient.connect();
      const stored = await pushSkill(client, owner, packed.skill);
      if (opts.json) {
        print({
          ...packed.skill,
          fixes: packed.fixes,
          warnings: packed.warnings,
          stored,
        });
        return;
      }
      for (const message of packMessages(packed)) print(message);
      print(
        `stored ${packed.skill.name} in ${owner}'s skill library (${packed.skill.source.files.length} files)`,
      );
    },
  );

orgSkills
  .command("list <owner>")
  .description("List an org's skills")
  .option("--json", "every field")
  .action(async (owner: string, opts: { json?: boolean }) => {
    const client = await UserClient.connect();
    const listing = await client.call<{
      owner: string;
      skills: Array<{ name: string; description: string }>;
    }>("GET", orgSkillsPath(owner));
    if (opts.json) return print(listing);
    if (!listing.skills.length) return print(`${owner} has no skills`);
    for (const skill of listing.skills) {
      print(`${skill.name}  ${skill.description}`);
    }
  });

orgSkills
  .command("show <owner> <name>")
  .description("Show one org skill, including its bundle")
  .action(async (owner: string, name: string) => {
    const client = await UserClient.connect();
    print(await client.call("GET", orgSkillsPath(owner, name)));
  });

orgSkills
  .command("remove <owner> <name>")
  .alias("rm")
  .description("Remove an org skill")
  .action(async (owner: string, name: string) => {
    const client = await UserClient.connect();
    print(await client.call("DELETE", orgSkillsPath(owner, name)));
  });

const nest = org
  .command("nest")
  .description(
    "An org's built-in ContextNest, in the hosted Kado Cloud: upload a vault, download it, read a document's history, forget one",
  );

/** Every file of a vault folder worth uploading, as paths inside it. */
const vaultFiles = async (
  root: string,
  dir = "",
): Promise<Array<{ path: string; content: string }>> => {
  const out: Array<{ path: string; content: string }> = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      out.push(...(await vaultFiles(root, rel)));
    } else if (/\.(md|ya?ml)$/i.test(entry.name)) {
      out.push({ path: rel, content: await readFile(join(root, rel), "utf8") });
    }
  }
  return out;
};

nest
  .command("upload <owner> <folder>")
  .description(
    "Add a local vault (CONTEXT.md, context.yaml, packs/, nodes/*.md with front matter) to the org's nest. Changed documents get a new version; nothing in the nest is removed, and forgotten content is refused",
  )
  .action(async (owner: string, folder: string) => {
    const admin = await AdminClient.connect();
    const files = await vaultFiles(resolve(folder));
    if (!files.length) throw new Error(`no vault files in ${folder}`);
    // Index files first, then documents in batches the API takes.
    const index = files.filter((f) => !f.path.startsWith("nodes/"));
    const nodes = files.filter((f) => f.path.startsWith("nodes/"));
    const batches: Array<typeof files> = index.length ? [index] : [];
    let batch: typeof files = [];
    let size = 0;
    for (const f of nodes) {
      if (batch.length && size + f.content.length > 2_000_000) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(f);
      size += f.content.length;
    }
    if (batch.length) batches.push(batch);
    const total = {
      created: [] as Array<string>,
      updated: [] as Array<string>,
      unchanged: [] as Array<string>,
      rejected: [] as Array<unknown>,
      packs: [] as Array<string>,
    };
    for (const part of batches) {
      const report = (await admin.call("PUT", orgPath(owner, "/nest/vault"), {
        files: part,
      })) as typeof total;
      for (const k of Object.keys(total) as Array<keyof typeof total>) {
        (total[k] as Array<unknown>).push(...report[k]);
      }
    }
    print(total);
  });

nest
  .command("download <owner> <folder>")
  .description(
    "Write the org's nest to a folder in the vault layout, with each document's history under .versions/",
  )
  .action(async (owner: string, folder: string) => {
    const admin = await AdminClient.connect();
    const { files } = (await admin.call(
      "GET",
      orgPath(owner, "/nest/vault"),
    )) as { files: Array<{ path: string; content: string }> };
    const root = resolve(folder);
    for (const f of files) {
      const target = resolve(root, f.path);
      if (
        relative(root, target).startsWith("..") ||
        relative(root, target).split(sep).includes("..")
      ) {
        throw new Error(`refusing to write outside ${folder}: ${f.path}`);
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, f.content);
    }
    print({ files: files.length, folder: root });
  });

nest
  .command("history <owner> <path>")
  .description(
    "A document's versions, who wrote each (the run and source for Kado's), and whether its checksums and history chain hold",
  )
  .action(async (owner: string, path: string) => {
    const admin = await AdminClient.connect();
    print(
      await admin.call(
        "GET",
        `${orgPath(owner, "/nest/history")}?path=${encodeURIComponent(path)}`,
      ),
    );
  });

nest
  .command("forget <owner> <path>")
  .description(
    "Forget a document for good: its content and history are erased, and the same content can't be written back",
  )
  .action(async (owner: string, path: string) => {
    const admin = await AdminClient.connect();
    print(await admin.call("POST", orgPath(owner, "/nest/forget"), { path }));
  });

/** One Kado org's month so far, on one line. */
const spendLine = (s: OrgSpend) =>
  `${s.org.padEnd(24)} $${s.costUsd.toFixed(2).padStart(8)} of $${s.capUsd}${s.defaultCap ? " (default)" : ""}  ${String(s.percent).padStart(3)}%  ${s.runs} run${s.runs === 1 ? "" : "s"}${s.percent >= 100 ? "  holding new work" : ""}${s.reconciledUsd ? `  (incl. $${s.reconciledUsd.toFixed(2)} from the provider's bill)` : ""}`;

/** A Kado org's month, then each GitHub organization's share when it has several. */
const spendLines = (s: OrgSpend) => [
  spendLine(s),
  ...(s.githubOrgs &&
  (s.githubOrgs.length > 1 || s.githubOrgs[0]?.org !== s.org)
    ? s.githubOrgs.map(
        (g) =>
          `  ${g.org.padEnd(22)} $${g.costUsd.toFixed(2).padStart(8)}  ${g.runs} run${g.runs === 1 ? "" : "s"}`,
      )
    : []),
];

org
  .command("cap <org> <usd>")
  .description(
    "Set a Kado org's monthly budget in dollars (UTC calendar month), shared by all its GitHub organizations. At the cap, new work in any of them waits until the cap is raised or the month turns; conversations keep going on the smallest model",
  )
  .action(async (owner: string, usd: string) => {
    const value = Number(usd.startsWith("$") ? usd.slice(1) : usd);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error("the cap is a dollar amount, such as 100 or 250.50");
    }
    const spend = await (
      await AdminClient.connect()
    ).call<OrgSpend>("PUT", orgPath(owner, "/cap"), { usd: value });
    for (const line of spendLines(spend)) print(line);
  });

org
  .command("spend [org]")
  .description(
    "What each Kado org's runs have cost this month against its cap, with each GitHub organization's share",
  )
  .action(async (owner?: string) => {
    const admin = await AdminClient.connect();
    const spend = owner
      ? [await admin.call<OrgSpend>("GET", orgPath(owner, "/spend"))]
      : (await admin.call<{ spend: Array<OrgSpend> }>("GET", "/v1/admin/spend"))
          .spend;
    if (spend.length === 0) return print("no spend this month");
    print(`month ${spend[0].month} (UTC)`);
    for (const s of spend) for (const line of spendLines(s)) print(line);
  });

/** A model's outcomes as one row of the comparison table. */
const outcomeRow = (m: ModelOutcomes) =>
  [
    m.model,
    `${m.finished}/${m.cards}`,
    m.runsPerCard.toFixed(2),
    m.humanTouchesPerPr.toFixed(2),
    m.checksFirstTry.of
      ? `${m.checksFirstTry.passed}/${m.checksFirstTry.of}`
      : "-",
    m.costPerMergedPrUsd === undefined
      ? "-"
      : `$${m.costPerMergedPrUsd.toFixed(2)}`,
  ].map((cell, i) =>
    i === 0 ? cell.padEnd(20) : cell.padStart(i === 5 ? 12 : 14),
  );

org
  .command("compare <org>")
  .description(
    "The org's models side by side: cards finished, runs per card, human touches per PR, checks passed on the first try, and cost per merged PR. Turn the comparison on with settings.comparison in `kado org models set`",
  )
  .action(async (owner: string) => {
    const report = await (
      await AdminClient.connect()
    ).call<ModelReport>("GET", orgPath(owner, "/model-report"));
    if (report.models.length === 0) return print("no pull requests yet");
    print(
      [
        "model".padEnd(20),
        "finished".padStart(14),
        "runs/card".padStart(14),
        "touches/PR".padStart(14),
        "checks 1st try".padStart(14),
        "$/merged PR".padStart(12),
      ].join(""),
    );
    for (const m of report.models) print(outcomeRow(m).join(""));
  });

org
  .command("notes <owner>")
  .description("Every note on an organization, proposals included")
  .option(
    "--repo <repo>",
    "only notes for this repository and the whole organization",
  )
  .option("--digest", "show what an agent working in --repo gets instead")
  .action(async (owner: string, opts: { repo?: string; digest?: boolean }) => {
    if (opts.digest && !opts.repo) throw new Error("--digest needs --repo");
    const query = new URLSearchParams({
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(opts.digest ? { digest: "1" } : {}),
    }).toString();
    const result = await (
      await AdminClient.connect()
    ).call<{ notes?: unknown; instructions?: string }>(
      "GET",
      orgPath(owner, `/notes${query ? `?${query}` : ""}`),
    );
    print(result.instructions ?? result);
  });

org
  .command("local-runs <owner/repo>")
  .description(
    "How runs on local models went in a repository, and whether it still gets them; --reset trusts them again",
  )
  .option("--reset", "forget the record and send work to local models again")
  .action(async (name: string, opts: { reset?: boolean }) => {
    const [owner, repoName] = name.split("/");
    if (!owner || !repoName) throw new Error("expected owner/repo");
    const path = `/v1/admin/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/local-runs`;
    const admin = await AdminClient.connect();
    print(await admin.call(opts.reset ? "DELETE" : "GET", path));
  });

/** An organization's roles as the coordinator keeps them. */
interface RolesListing {
  owner: string;
  roles: Array<{
    name: string;
    displayName: string;
    description: string;
    size: string;
    prefer?: string;
    cost?: string;
    agents: Array<string>;
    needs: Array<string>;
    machine: boolean;
    image?: string;
    source: string;
    instructions: number;
  }>;
  models: Array<{ name: string; size: string; cost: string; agent: string }>;
  settings: Record<string, unknown>;
  errors: Array<{ path: string; error: string }>;
  unreadable?: string;
}

const rolePath = (owner: string, name: string) =>
  orgPath(owner, `/roles/${encodeURIComponent(name)}`);

/** A role's name from its file, such as designer from designer.md. */
const roleNameOf = (file: string) =>
  basename(file).replace(/\.md$/i, "").toLowerCase();

const roles = program
  .command("roles")
  .summary("Inspect or customize an organization's worker roles")
  .description(
    "An organization's roles: Kado's built-ins and its own, kept by Kado. A role is markdown: frontmatter (description, size, prefer, cost, agents, needs, image, title) and the instructions added to the agent's prompt",
  );

roles
  .command("list <org>")
  .description("Built-in and organization roles, with where each comes from")
  .option("--json", "every field")
  .action(async (owner: string, opts: { json?: boolean }) => {
    const found = await (
      await AdminClient.connect()
    ).call<RolesListing>("GET", orgPath(owner, "/roles"));
    if (opts.json) return print(found);
    for (const r of found.roles) {
      print(
        `${r.name.padEnd(16)} ${r.displayName.padEnd(14)} ${(r.machine ? r.size : "no machine").padEnd(10)} ${(r.source === "built-in" ? "built in" : r.source).padEnd(9)} ${r.description}`,
      );
    }
    if (found.unreadable) {
      print(`couldn't read ${owner}'s roles: ${found.unreadable}`);
    }
    for (const e of found.errors) print(`refused ${e.path}: ${e.error}`);
  });

roles
  .command("show <org> <name>")
  .description(
    "One role: what it needs, its image and its instructions, and the markdown it was set from",
  )
  .action(async (owner: string, name: string) =>
    print(
      await (await AdminClient.connect()).call("GET", rolePath(owner, name)),
    ),
  );

roles
  .command("set <org> <name>")
  .description(
    "Set one of an organization's roles from a markdown file; one named after a built-in replaces it",
  )
  .requiredOption("--file <path>", "the role's markdown")
  .action(async (owner: string, name: string, opts: { file: string }) => {
    const text = await readFile(opts.file, "utf8");
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", rolePath(owner, name), { text }),
    );
  });

roles
  .command("remove <org> <name>")
  .description(
    "Remove one of an organization's roles; a built-in of the same name is used again",
  )
  .action(async (owner: string, name: string) =>
    print(
      await (await AdminClient.connect()).call("DELETE", rolePath(owner, name)),
    ),
  );

roles
  .command("check")
  .description(
    "Check a role's markdown here, without setting it; exits 1 and says what's wrong if Kado would refuse it",
  )
  .requiredOption("--file <path>", "the role's markdown")
  .option("--name <name>", "the role's name; the file's name without .md")
  .action(async (opts: { file: string; name?: string }) => {
    const name = opts.name ?? roleNameOf(opts.file);
    try {
      const role = parseRoleFile(name, await readFile(opts.file, "utf8"));
      print(
        `ok ${role.name} (${role.displayName}): ${role.machine ? `size ${role.size}, agents ${role.agents.join(", ") || "any"}, needs ${role.needs.join(", ") || "nothing extra"}` : "no machine"}`,
      );
    } catch (error) {
      print(
        `refused ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
  });

const orgModels = org
  .command("models")
  .description(
    "An organization's models and their settings (label prefix, size defaults, free-first head start, role images), kept by Kado and written as YAML",
  );

orgModels
  .command("show <org>")
  .description(
    "The models Kado uses for an organization, and the YAML it was set from; the built-ins until set",
  )
  .action(async (owner: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("GET", orgPath(owner, "/models")),
    ),
  );

orgModels
  .command("set <org>")
  .description(
    "Set an organization's models and settings from a YAML file; it replaces what's set, and an empty file goes back to the built-ins",
  )
  .requiredOption("--file <path>", "the models YAML")
  .action(async (owner: string, opts: { file: string }) => {
    const text = await readFile(opts.file, "utf8");
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", orgPath(owner, "/models"), { text }),
    );
  });

const note = org.command("note").description("Write or remove a note");

note
  .command("add <owner>")
  .description("Add a note agents read with every task in its repository")
  .requiredOption(
    "--kind <kind>",
    "person, area, flaky, testing, goal, constraint, decision or owner",
  )
  .requiredOption(
    "--subject <subject>",
    "a login for a person, a path or area name, or a check name",
  )
  .requiredOption("--text <text>", "one or two sentences")
  .option(
    "--repo <repo>",
    "the repository it's about; the whole organization when left out",
  )
  .option("--by <login>", "who said it, for a goal, constraint or decision")
  .option("--said <url>", "a link to where they said it")
  .option("--supersedes <id>", "the decision this one replaces")
  .action(
    async (
      owner: string,
      opts: {
        kind: string;
        subject: string;
        text: string;
        repo?: string;
        by?: string;
        said?: string;
        supersedes?: string;
      },
    ) => {
      if (opts.supersedes && opts.kind !== "decision") {
        throw new Error("--supersedes is only for a decision note");
      }
      print(
        await (
          await AdminClient.connect()
        ).call("POST", orgPath(owner, "/notes"), {
          kind: opts.kind,
          subject: opts.subject,
          text: opts.text,
          ...(opts.repo ? { repository: opts.repo } : {}),
          ...(opts.by ? { by: opts.by.replace(/^@/, "") } : {}),
          ...(opts.said ? { said: opts.said } : {}),
          ...(opts.supersedes ? { supersedes: opts.supersedes } : {}),
        }),
      );
    },
  );

note
  .command("remove <owner> <id>")
  .description("Remove a note; a learned one comes back if Kado sees it again")
  .action(async (owner: string, id: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("DELETE", orgPath(owner, `/notes/${encodeURIComponent(id)}`)),
    );
  });

org
  .command("accept <owner> <id>")
  .description("Accept a note an agent proposed, so agents read it")
  .option(
    "--by <login>",
    "the person accepting it, who is accountable for it (recorded as 'operator' when left out)",
  )
  .action(async (owner: string, id: string, opts: { by?: string }) => {
    print(
      await (
        await AdminClient.connect()
      ).call(
        "POST",
        orgPath(owner, `/notes/${encodeURIComponent(id)}/accept`),
        opts.by ? { by: opts.by.replace(/^@/, "") } : undefined,
      ),
    );
  });

org
  .command("reject <owner> <id>")
  .description("Turn down a note an agent proposed")
  .action(async (owner: string, id: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("POST", orgPath(owner, `/notes/${encodeURIComponent(id)}/reject`)),
    );
  });

const memory = org
  .command("memory")
  .description("Move memory in and out as Open Memory Protocol objects");

memory
  .command("export <owner>")
  .description(
    "Write the organization's active notes as Open Memory Protocol (v0.6) JSON with a manifest (intent copy) and tombstones; credentials are left out",
  )
  .option("--repo <repo>", "only this repository's notes")
  .option("--out <file>", "write to this file instead of printing")
  .action(async (owner: string, opts: { repo?: string; out?: string }) => {
    const exchange = await (
      await AdminClient.connect()
    ).call(
      "GET",
      orgPath(
        owner,
        `/memory/export${opts.repo ? `?repo=${encodeURIComponent(opts.repo)}` : ""}`,
      ),
    );
    if (opts.out) {
      await writeFile(opts.out, `${JSON.stringify(exchange, null, 2)}\n`);
      print(`Wrote ${opts.out}`);
    } else {
      print(exchange);
    }
  });

memory
  .command("import <owner> <file>")
  .description(
    "Bring memories from an Open Memory Protocol file in as proposals; accept each with 'kado org accept' before any worker sees it. Importing the same origin, identifier and version again adds nothing. Prints a receipt of what was accepted, transformed or rejected",
  )
  .action(async (owner: string, file: string) => {
    let exchange: unknown;
    try {
      exchange = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      throw new Error(
        `can't read ${file} as JSON: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    print(
      await (
        await AdminClient.connect()
      ).call("POST", orgPath(owner, "/memory/import"), exchange),
    );
  });

org
  .command("forget <owner> <login>")
  .description("Drop every note about one person")
  .action(async (owner: string, login: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("POST", orgPath(owner, `/forget/${encodeURIComponent(login)}`)),
    );
  });

org
  .command("digest")
  .description("The summaries of older notes")
  .command("revert <owner> <repo>")
  .description("Go back to a repository's previous digest")
  .action(async (owner: string, name: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call(
        "POST",
        orgPath(owner, `/digests/${encodeURIComponent(name)}/revert`),
      ),
    );
  });

const secretCommand = program
  .command("secret")
  .summary("Manage organization QA/staging secrets")
  .description(
    "Logins an organization's QA runs may use, such as a staging account. Values go straight to the secret store; Kado shows names and fields only.",
  );

const secretPath = (owner: string, name = "") =>
  orgPath(owner, `/secrets${name ? `/${encodeURIComponent(name)}` : ""}`);

secretCommand
  .command("set <org> <name>")
  .description(
    "Add or replace a login. Each value is typed at a prompt that doesn't echo, or piped in one line per field, in --field order.",
  )
  .requiredOption(
    "--field <key>",
    "a field to set, such as username or password; repeat for each",
    collect,
    [],
  )
  .option("--description <text>", "what it's for, such as admin on staging")
  .action(
    async (
      owner: string,
      name: string,
      opts: { field: Array<string>; description?: string },
    ) => {
      let piped: string | undefined;
      if (!process.stdin.isTTY) {
        piped = "";
        for await (const chunk of process.stdin) piped += String(chunk);
      }
      const fields = await secretValues({
        name,
        fields: opts.field,
        ...(piped !== undefined ? { piped } : {}),
        prompt: hiddenPrompt,
      });
      const saved = await (
        await AdminClient.connect()
      ).call<{ name: string; fields: Array<string> }>(
        "PUT",
        secretPath(owner, name),
        {
          fields,
          ...(opts.description ? { description: opts.description } : {}),
        },
      );
      print(`saved ${saved.name} (${saved.fields.join(", ")}) for ${owner}`);
    },
  );

secretCommand
  .command("list <org>")
  .description("An organization's logins: names, fields and dates, no values")
  .action(async (owner: string) => {
    print(await (await AdminClient.connect()).call("GET", secretPath(owner)));
  });

secretCommand
  .command("delete <org> <name>")
  .description("Delete a login; QA runs can't use it from then on")
  .action(async (owner: string, name: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("DELETE", secretPath(owner, name)),
    );
  });

program
  .command("notes")
  .summary("Agent helper: read organization operational notes")
  .description(
    "For agents: read the notes on the organization you're working for (needs the token your worker sets)",
  )
  .option("--repo <repo>", "another repository in the same organization")
  .option("--subject <subject>", "one person or check, by login or name")
  .action(async (opts: { repo?: string; subject?: string }) => {
    const url = kadoUrl();
    const token = process.env.KADO_NOTES_TOKEN;
    if (!url || !token) {
      throw new Error(
        "kado notes runs inside a Kado assignment, which sets KADO_URL and KADO_NOTES_TOKEN",
      );
    }
    const query = new URLSearchParams({
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(opts.subject ? { subject: opts.subject } : {}),
    }).toString();
    const response = await fetch(
      new URL(`/v1/notes${query ? `?${query}` : ""}`, url),
      { headers: { authorization: `Bearer ${token}` } },
    );
    const json = (await response.json()) as {
      message?: string;
      notes?: Array<{ line: string; repository?: string }>;
    };
    if (!response.ok) throw new Error(json.message ?? response.statusText);
    const notes = json.notes ?? [];
    print(
      notes.length
        ? notes
            .map(
              (n) =>
                `- ${n.repository ? `[${n.repository}] ` : ""}${n.line.split("\n").join("\n  ")}`,
            )
            .join("\n")
        : "No notes.",
    );
  });

program
  .command("github-token [gh-args...]")
  .summary("Agent helper: print a scoped read-only GitHub token")
  .description(
    "For agents: print a read-only GitHub token for the organization a gh command reads (needs the token your worker sets)",
  )
  .action(async (args: Array<string> = []) => {
    const url = kadoUrl();
    const token = process.env.KADO_NOTES_TOKEN;
    if (!url || !token) {
      throw new Error(
        "kado github-token runs inside a Kado assignment, which sets KADO_URL and KADO_NOTES_TOKEN",
      );
    }
    // The coordinator gives a token only for this run's own repositories,
    // and refuses any other; asking by repository says which one.
    const ask = async (which: { repo?: string; owner?: string }) => {
      const query = new URLSearchParams(
        Object.entries(which).filter((e): e is [string, string] =>
          Boolean(e[1]),
        ),
      ).toString();
      const response = await fetch(
        new URL(`/v1/github/token${query ? `?${query}` : ""}`, url),
        { headers: { authorization: `Bearer ${token}` } },
      );
      const json = (await response.json()) as {
        message?: string;
        token?: string;
      };
      return response.ok && json.token
        ? { token: json.token }
        : { error: json.message ?? response.statusText };
    };
    const repository = ghRepository(args);
    const owner = repository ? undefined : ghOwner(args);
    const named = repository || owner ? { repo: repository, owner } : undefined;
    // Otherwise the repository it runs in, falling back to the task's.
    const remote = named
      ? undefined
      : remoteRepository(
          spawnSync("git", ["remote", "get-url", "origin"], {
            encoding: "utf8",
          }).stdout ?? "",
        );
    let got = await ask(named ?? { repo: remote });
    if ("error" in got && !named && remote) got = await ask({});
    if ("error" in got) throw new Error(got.error);
    process.stdout.write(`${got.token}\n`);
  });

program
  .command("assistant [tool] [input]")
  .summary("Agent helper: run Kado conversation tools")
  .description(
    "For agents answering a Kado conversation: list Kado's tools, or run one with JSON input (needs the token your worker sets)",
  )
  .action(async (tool: string | undefined, input: string | undefined) => {
    const url = kadoUrl();
    const token = process.env.KADO_NOTES_TOKEN;
    if (!url || !token) {
      throw new Error(
        "kado assistant runs inside a Kado conversation, which sets KADO_URL and KADO_NOTES_TOKEN",
      );
    }
    // The image tool reads a picture from the workspace and saves what it
    // makes there; the coordinator, which calls the model, sees neither.
    const body =
      tool === "image"
        ? await imageInput(input, process.cwd())
        : (input ?? "{}");
    const response = tool
      ? await fetch(
          new URL(`/v1/assistant/tools/${encodeURIComponent(tool)}`, url),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body,
          },
        )
      : await fetch(new URL("/v1/assistant/tools", url), {
          headers: { authorization: `Bearer ${token}` },
        });
    const json = ToolResponse.parse(await response.json());
    if (!response.ok) throw new Error(json.message ?? response.statusText);
    print(
      tool === "image"
        ? await saveImages(json.result, process.cwd())
        : tool
          ? json.result
          : json.tools,
    );
  });

const models = program
  .command("models")
  .summary("Configure the installation's model router and defaults")
  .description(
    "The installation's models: the router that picks each request's tier, from any provider",
  );

models
  .command("show")
  .description("Show the model catalog")
  .action(async () =>
    print(await (await AdminClient.connect()).call("GET", "/v1/admin/models")),
  );

models
  .command("set")
  .description(
    'Set the model catalog from a JSON file, e.g. {"router":{"provider":"bedrock","model":"us.anthropic.claude-haiku-5-5"}}; provider is bedrock, anthropic or openai (any OpenAI-compatible server, with baseUrl). Optional "assistant":{"small":"…","medium":"…"} names the Bedrock models for turns Kado answers without a machine',
  )
  .requiredOption("--file <file>", "the catalog as JSON")
  .action(async (opts: { file: string }) => {
    const catalog = ModelCatalog.parse(
      JSON.parse(await readFile(opts.file, "utf8")),
    );
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", "/v1/admin/models", catalog),
    );
  });

models
  .command("keys")
  .description(
    'Store API keys for model providers other than Bedrock, from a JSON file like {"anthropic":"…","openai":"…"}',
  )
  .requiredOption("--file <file>", "the keys as JSON")
  .action(async (opts: { file: string }) => {
    const installation = await readInstallation();
    if (!installation?.modelKeysSecretArn) {
      throw new Error(
        "this installation has no model keys secret; deploy (or attach) again first",
      );
    }
    const keys = KeysFile.parse(JSON.parse(await readFile(opts.file, "utf8")));
    await new SecretsManagerClient({
      region: installation.region,
      profile: installation.profile,
    }).send(
      new PutSecretValueCommand({
        SecretId: installation.modelKeysSecretArn,
        SecretString: JSON.stringify(keys),
      }),
    );
    print(`stored keys for ${Object.keys(keys).join(", ") || "nothing"}`);
  });

const workflows = program
  .command("workflows")
  .summary("Inspect or validate organization GFL workflows")
  .description(
    "Organization workflow registry: inspect or edit Kado's GFL delivery lifecycle and custom workflows",
  );

workflows
  .command("show")
  .description(
    "Show an organization's workflow registry (or pass --default to print the editable built-in software-delivery GFL JSON)",
  )
  .argument("<owner>", "GitHub organization login")
  .option(
    "--default",
    "print the built-in software-delivery workflow JSON ready to edit and upload",
  )
  .action(async (owner: string, opts: { default?: boolean }) => {
    const res = (await (
      await AdminClient.connect()
    ).call(
      "GET",
      `/v1/admin/orgs/${encodeURIComponent(owner)}/workflows`,
    )) as Record<string, unknown>;
    if (opts.default) {
      print(res.defaultConfig ?? res);
      return;
    }
    print(res);
  });

workflows
  .command("set")
  .description(
    "Set an organization's workflow registry from a JSON or YAML file",
  )
  .argument("<owner>", "GitHub organization login")
  .requiredOption("--file <file>", "workflow registry file (JSON or YAML)")
  .action(async (owner: string, opts: { file: string }) => {
    const text = await readFile(opts.file, "utf8");
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", `/v1/admin/orgs/${encodeURIComponent(owner)}/workflows`, {
        text,
      }),
    );
  });

workflows
  .command("reset")
  .description(
    "Reset an organization's workflow registry back to the built-in default",
  )
  .argument("<owner>", "GitHub organization login")
  .action(async (owner: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", `/v1/admin/orgs/${encodeURIComponent(owner)}/workflows`, {
        text: "",
      }),
    );
  });

workflows
  .command("check")
  .description(
    "Validate a local GFL or JSON file offline as a delivery workflow, agent loop, or central hook policy",
  )
  .requiredOption("--file <file>", "path to the GFL or JSON file to validate")
  .addOption(
    new Option("--kind <kind>", "schema kind: delivery, loop, or hooks")
      .choices(WORKFLOW_CHECK_KINDS)
      .default("delivery"),
  )
  .action(async (opts: { file: string; kind: WorkflowCheckKind }) => {
    let text: string;
    try {
      text = await readFile(opts.file, "utf8");
    } catch (error) {
      print({
        ok: false,
        kind: opts.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
      return;
    }
    const result = checkWorkflowText(text, opts.kind, opts.file);
    print(result);
    if (!result.ok) {
      process.exitCode = 1;
    }
  });

const pool = program
  .command("pool")
  .summary("Manage cloud and self-hosted worker pools")
  .description(
    "Worker pools: isolated containers per organization; changes apply without a deploy",
  );

const poolOptions = (command: Command) =>
  command
    .option(
      "--mode <mode>",
      "on-demand (start containers when work arrives, stop when idle) or dedicated (always running)",
    )
    .option("--cpu <units>", "1024, 2048, 4096, 8192 or 16384 (1024 = 1 vCPU)")
    .option(
      "--memory <mib>",
      "memory in MiB, within what Fargate allows for the cpu",
    )
    .option(
      "--slots <n>",
      "on-demand: most containers at once; dedicated: how many always run",
    )
    .option("--idle-exit <minutes>", "on-demand: stop after this long idle")
    .option(
      "--warm <n>",
      "on-demand: containers kept running even when idle, so work starts at once (0 costs nothing idle)",
    )
    .option(
      "--conversation-slots <n>",
      "slots only conversations may use, so code, QA and review runs never take the last one (default 1, 0 for none; less than --slots)",
    )
    .option(
      "--role-image <role=image...>",
      "a role's own container image, such as designer=123456789012.dkr.ecr.us-east-1.amazonaws.com/kado-pool-figma:1 (role= with no image removes it)",
    )
    .option(
      "--org-images <on|off>",
      "use an organization's own image for a role (its model settings or the role's image) when it's in a kado-pool-* repository",
    )
    .option(
      "--local-head-start <minutes>",
      "how long work that prefers free models waits for a member with a local model before a container starts for it (default 2)",
    );

/** `role=image` pairs over a pool's map; `role=` takes one out. */
const roleImages = (
  pairs: ReadonlyArray<string>,
  base: Record<string, string> = {},
): Record<string, string> | undefined => {
  const map = { ...base };
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`--role-image wants role=image, not ${pair}`);
    const role = pair.slice(0, at).trim();
    const image = pair.slice(at + 1).trim();
    if (image) map[role] = image;
    else delete map[role];
  }
  return Object.keys(map).length ? map : undefined;
};

const onOff = (value: string, name: string): boolean => {
  if (/^(on|true|yes)$/i.test(value)) return true;
  if (/^(off|false|no)$/i.test(value)) return false;
  throw new Error(`${name} is on or off, not ${value}`);
};

const poolBody = (
  opts: {
    mode?: string;
    cpu?: string;
    memory?: string;
    slots?: string;
    idleExit?: string;
    warm?: string;
    conversationSlots?: string;
    roleImage?: Array<string>;
    orgImages?: string;
    localHeadStart?: string;
  },
  base: Record<string, unknown> = {},
) => {
  const number = (value: string | undefined, name: string) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) {
      throw new Error(`${name} must be a whole number`);
    }
    return parsed;
  };
  const idle = number(opts.idleExit, "--idle-exit");
  return Object.fromEntries(
    Object.entries({
      mode: opts.mode ?? base.mode,
      cpu: number(opts.cpu, "--cpu") ?? base.cpu,
      memory: number(opts.memory, "--memory") ?? base.memory,
      slots: number(opts.slots, "--slots") ?? base.slots,
      idleExitMs: idle !== undefined ? idle * 60_000 : base.idleExitMs,
      warm: number(opts.warm, "--warm") ?? base.warm,
      conversationSlots:
        number(opts.conversationSlots, "--conversation-slots") ??
        base.conversationSlots,
      roleImages: opts.roleImage?.length
        ? roleImages(
            opts.roleImage,
            base.roleImages as Record<string, string> | undefined,
          )
        : base.roleImages,
      orgImages:
        opts.orgImages !== undefined
          ? onOff(opts.orgImages, "--org-images")
          : base.orgImages,
      localHeadStartMs:
        opts.localHeadStart !== undefined
          ? Math.round(Number(opts.localHeadStart) * 60_000)
          : base.localHeadStartMs,
    }).filter(([, v]) => v !== undefined),
  );
};

poolOptions(
  pool.command("create <pool>").description("Create a worker pool"),
).action(async (id: string, opts: Parameters<typeof poolBody>[0]) => {
  if (!opts.mode) throw new Error("--mode is required: on-demand or dedicated");
  const admin = await AdminClient.connect();
  print(
    await admin.call(
      "PUT",
      `/v1/admin/pools/${encodeURIComponent(id)}`,
      poolBody(opts),
    ),
  );
});

poolOptions(
  pool
    .command("update <pool>")
    .description(
      "Change a pool's mode, size, slots or the slots kept for conversations",
    ),
).action(async (id: string, opts: Parameters<typeof poolBody>[0]) => {
  const admin = await AdminClient.connect();
  const { pools } = await admin.call<{
    pools: Array<Record<string, unknown> & { poolId: string }>;
  }>("GET", "/v1/admin/pools");
  const current = pools.find((p) => p.poolId === id);
  if (!current) throw new Error(`no pool ${id}`);
  print(
    await admin.call(
      "PUT",
      `/v1/admin/pools/${encodeURIComponent(id)}`,
      poolBody(opts, current),
    ),
  );
});

pool
  .command("list")
  .description("Pools, their containers, and which owners they serve")
  .action(async () => {
    print(await (await AdminClient.connect()).call("GET", "/v1/admin/pools"));
  });

pool
  .command("remove <pool>")
  .description(
    "Stop a pool's containers and delete its role, secret and EFS access point (files on EFS are kept)",
  )
  .action(async (id: string) => {
    if (
      !(await confirm(
        `Remove pool ${id}? Its containers stop and its AWS resources are deleted.`,
      ))
    ) {
      print("nothing removed");
      return;
    }
    print(
      await (
        await AdminClient.connect()
      ).call("DELETE", `/v1/admin/pools/${encodeURIComponent(id)}`),
    );
  });

pool
  .command("assign <owner> <pool>")
  .description(
    "Send an organization's new work to a pool: all of it, or with --size only jobs that size (the rest go to the next larger size it has, then its default pool)",
  )
  .option("--size <size>", "small, medium or large")
  .action(async (owner: string, id: string, opts: { size?: string }) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", `/v1/admin/owners/${encodeURIComponent(owner)}`, {
        pool: id,
        ...(opts.size ? { size: opts.size } : {}),
      }),
    );
  });

pool
  .command("unassign <owner>")
  .description(
    "Stop sending an organization's work to its pool, or with --size only that size's",
  )
  .option("--size <size>", "small, medium or large")
  .action(async (owner: string, opts: { size?: string }) => {
    print(
      await (
        await AdminClient.connect()
      ).call(
        "DELETE",
        `/v1/admin/owners/${encodeURIComponent(owner)}${opts.size ? `?size=${encodeURIComponent(opts.size)}` : ""}`,
      ),
    );
  });

const slack = program
  .command("slack")
  .description("The Kado Slack app and the workspaces it serves");

slack
  .command("manifest")
  .description("Print the Slack app manifest for this installation")
  .option("--name <name>", "App name", "Kado")
  .action(async (opts: { name: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) throw new Error("deploy or attach first");
    print(
      slackAppManifest({ name: opts.name, installationUrl: installation.url }),
    );
  });

slack
  .command("connect")
  .description(
    "Store the Slack app's signing secret and OAuth client, from a JSON file with signingSecret, clientId and clientSecret",
  )
  .requiredOption("--secret-file <file>", "the app's credentials as JSON")
  .action(async (opts: { secretFile: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) throw new Error("deploy or attach first");
    const parsed = SlackAppSettings.partial().parse(
      JSON.parse(await readFile(opts.secretFile, "utf8")),
    );
    if (!parsed.signingSecret || !parsed.clientId || !parsed.clientSecret) {
      throw new Error(
        "the file needs signingSecret, clientId and clientSecret",
      );
    }
    await storeSlackSettings(installation, {
      signingSecret: parsed.signingSecret,
      clientId: parsed.clientId,
      clientSecret: parsed.clientSecret,
    });
    print(
      `stored. Allow a workspace with kado slack allow, then install it from ${slackInstallUrl(parsed.clientId)}`,
    );
  });

slack
  .command("allow <team>")
  .description(
    "Serve a Slack workspace (its team id, T...) for the GitHub owners its members may direct",
  )
  .requiredOption("--owners <owners>", "comma-separated GitHub owners")
  .option("--name <name>", "a name to recognise it by")
  .action(async (team: string, opts: { owners: string; name?: string }) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", `/v1/admin/slack/workspaces/${encodeURIComponent(team)}`, {
        owners: opts.owners
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
        ...(opts.name ? { name: opts.name } : {}),
      }),
    );
  });

slack
  .command("admin <team> <channel>")
  .description(
    "Where the Kado team hears about help and access requests: a channel (C...) in the admin organization's workspace (T...)",
  )
  .action(async (team: string, channel: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call("PUT", "/v1/admin/slack/admin", { team, channel }),
    );
  });

slack
  .command("remove <team>")
  .description("Stop serving a Slack workspace")
  .action(async (team: string) => {
    print(
      await (
        await AdminClient.connect()
      ).call(
        "DELETE",
        `/v1/admin/slack/workspaces/${encodeURIComponent(team)}`,
      ),
    );
  });

slack
  .command("channel <team> <channel>")
  .description(
    "Set the repository a channel's requests go to when they don't name one (channel id, C...)",
  )
  .option("--repo <owner/repo>", "the default repository")
  .option("--clear", "remove the channel's default")
  .action(
    async (
      team: string,
      channel: string,
      opts: { repo?: string; clear?: boolean },
    ) => {
      const path = `/v1/admin/slack/workspaces/${encodeURIComponent(team)}/channels/${encodeURIComponent(channel)}`;
      const admin = await AdminClient.connect();
      if (opts.clear) {
        print(await admin.call("DELETE", path));
        return;
      }
      if (!opts.repo) throw new Error("give --repo owner/repo, or --clear");
      print(await admin.call("PUT", path, { repository: opts.repo }));
    },
  );

slack
  .command("check")
  .description("Show whether Slack is connected and which workspaces it serves")
  .action(async () => {
    const installation = await readInstallation();
    if (!installation?.url) throw new Error("deploy or attach first");
    const settings = await loadSlackSettings(installation);
    const installs = await loadSlackInstalls(installation);
    const { workspaces } = (await (
      await AdminClient.connect()
    ).call("GET", "/v1/admin/slack/workspaces")) as {
      workspaces: Array<{
        team: string;
        name?: string;
        owners: Array<string>;
        channels: Array<{ channel: string; repository: string }>;
      }>;
    };
    const checks = [
      {
        name: "app",
        ok: Boolean(settings),
        detail: settings
          ? `connected; install link ${slackInstallUrl(settings.clientId)}`
          : "not connected (kado slack connect)",
      },
      {
        name: "request URL",
        ok: true,
        detail: `${installation.url}/v1/ingress/slack (redirect ${installation.url}/v1/oauth/slack)`,
      },
      ...workspaces.map((w) => {
        const installed = installs.find((i) => i.team === w.team);
        const channels = w.channels
          .map((c) => `${c.channel} -> ${c.repository}`)
          .join(", ");
        return {
          name: `workspace ${w.name ?? w.team} (${w.team})`,
          ok: Boolean(installed),
          detail: `may direct ${w.owners.join(", ")}; ${installed ? `installed ${installed.installedAt.slice(0, 10)}` : "not installed yet"}${channels ? `; channel defaults ${channels}` : ""}`,
        };
      }),
      ...installs
        .filter((i) => !workspaces.some((w) => w.team === i.team))
        .map((i) => ({
          name: `workspace ${i.teamName ?? i.team} (${i.team})`,
          ok: false,
          detail:
            "installed but no longer served; requests from it are ignored",
        })),
    ];
    printChecks(checks);
  });

const task = program.command("task").description("Operator task commands");

task
  .command("create")
  .description("Queue a task directly, without an integration")
  .requiredOption("--repo <name>", "repository name workers know it by")
  .requiredOption("--title <title>", "short title")
  .requiredOption("--instructions <text>", "what to do")
  .option("--base <ref>", "base ref", "HEAD")
  .option("--agent <profile>", "agent or profile to use")
  .option(
    "--delivery-id <id>",
    "idempotency key; repeat it to avoid a duplicate",
  )
  .action(
    async (opts: {
      repo: string;
      title: string;
      instructions: string;
      base: string;
      agent?: string;
      deliveryId?: string;
    }) => {
      print(
        await (
          await AdminClient.connect()
        ).call("POST", "/v1/admin/tasks", {
          deliveryId: opts.deliveryId ?? `cli-${Date.now()}`,
          title: opts.title,
          instructions: opts.instructions,
          repository: opts.repo,
          baseRef: opts.base,
          agentProfile: opts.agent,
        }),
      );
    },
  );

task
  .command("show <assignmentId>")
  .description("Show an assignment with its attempts and events")
  .action(async (id: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("GET", `/v1/admin/assignments/${id}`),
    ),
  );

task
  .command("cancel <assignmentId>")
  .action(async (id: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("POST", `/v1/admin/assignments/${id}/cancel`),
    ),
  );

task
  .command("requeue <assignmentId>")
  .description("Reassign work whose computer went away")
  .action(async (id: string) =>
    print(
      await (
        await AdminClient.connect()
      ).call("POST", `/v1/admin/assignments/${id}/requeue`),
    ),
  );

program
  .command("status")
  .description("List assignments")
  .option("--state <state>", "only this state")
  .action(async (opts: { state?: string }) => {
    const { assignments } = await (
      await AdminClient.connect()
    ).call<{
      assignments: Array<
        Record<string, string> & {
          costUsd?: number;
          heldAt?: string;
          role?: { displayName?: string };
          leaseModel?: string | null;
        }
      >;
    }>(
      "GET",
      `/v1/admin/assignments${opts.state ? `?state=${opts.state}` : ""}`,
    );
    if (assignments.length === 0) return print("no assignments");
    for (const a of assignments) {
      // What its runs cost, when they said.
      const cost =
        typeof a.costUsd === "number" ? `$${a.costUsd.toFixed(2)}` : "";
      // Who runs it: "Jr Engineer on qwen3.8:27b".
      const by = a.role?.displayName
        ? `${a.role.displayName}${a.leaseModel ? ` on ${a.leaseModel}` : ""}`
        : "";
      print(
        `${a.assignmentId}  ${a.state.padEnd(24)} ${cost.padStart(8)}  ${a.repository.padEnd(16)} ${by ? `[${by}] ` : ""}${a.title}${a.heldAt ? "  (held: monthly cap reached)" : a.reason ? `  (${a.reason})` : ""}`,
      );
    }
  });

program
  .command("agents")
  .description("Agents on this computer")
  .command("list")
  .action(async () => {
    for (const { adapter, discovery } of await createRegistry(
      (await readWorkerConfig().catch(() => undefined))?.agents,
    ).discoverAll()) {
      print(
        `${adapter.id.padEnd(12)} ${discovery.installed ? `installed ${discovery.version ?? ""}` : "not installed"}`,
      );
    }
  });

/**
 * Read this container's slot identity from its pool's secret (the provisioner
 * writes it before starting the container), then load Kado's agent
 * credentials into the environment.
 */
const startCloud = async () => {
  const environment = cloudEnvironment();
  if (environment.slot === undefined) {
    throw new Error("cloud workers run in a pool slot (KADO_SLOT)");
  }
  // From here on this process and the agents it starts use the egress
  // proxy, when the pool has one, with the pool's credentials.
  const { identity, proxyUrl } = await startEgress({
    environment,
    slot: environment.slot,
    log: (message) => print(message),
  });
  if (!identity) {
    throw new Error(
      `pool ${environment.poolId ?? "?"} has no identity for slot ${environment.slot} yet`,
    );
  }
  // Kept in this process for the model proxy, never in the environment
  // agents start from.
  const credentials = await loadAgentCredentials(environment.agentSecretArn);
  if (proxyUrl) {
    print(
      `egress proxy: ${new URL(proxyUrl).host}${environment.egressEnforce ? "" : " (logging only)"}`,
    );
  }
  const loaded = Object.keys(credentials);
  print(
    `agent credentials: ${loaded.length > 0 ? loaded.join(", ") : "none stored"}${process.env.CLAUDE_CODE_USE_BEDROCK ? "; Claude Code uses Bedrock" : ""}`,
  );
  const me = await new CoordinatorClient(
    environment.coordinatorUrl,
    identity.token,
  ).whoami();
  return {
    environment,
    credentials,
    proxyUrl,
    config: cloudWorkerConfig({
      environment,
      identity,
      machineName: me.machineName,
    }),
  };
};

const cloud = program.command("cloud").description("Kado's own cloud worker");

cloud
  .command("credentials")
  .description(
    "Store Kado's agent credentials for the cloud worker, read from your environment",
  )
  .requiredOption(
    "--from-env <names>",
    "comma-separated variable names to copy, e.g. ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN,OPENAI_API_KEY",
  )
  .action(async (opts: { fromEnv: string }) => {
    const installation = await readInstallation();
    if (!installation?.agentCredentialsSecretArn) {
      throw new Error(
        "deploy with a cloud worker first (kado:cloudWorker context)",
      );
    }
    const names = opts.fromEnv
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
    const values = Object.fromEntries(
      names.map((n) => [n, process.env[n] ?? ""]),
    );
    const kept = agentEnvironment(values);
    const missing = names.filter((n) => !(n in kept));
    if (missing.length > 0) {
      throw new Error(`not set, empty, or not allowed: ${missing.join(", ")}`);
    }
    await new SecretsManagerClient({
      region: installation.region,
      profile: installation.profile,
    }).send(
      new PutSecretValueCommand({
        SecretId: installation.agentCredentialsSecretArn,
        SecretString: JSON.stringify(kept),
      }),
    );
    print(
      `stored ${Object.keys(kept).join(", ")}; restart the cloud worker to use them`,
    );
  });

const migrate = program
  .command("migrate")
  .summary("Run versioned data migrations or copy an installation")
  .description(
    "Versioned data migrations (status, run), or with --from and --to copy an installation's table and secrets into another one in the same account, such as kanbot into kado",
  )
  .option("--from <installation>", "the old installation's name")
  .option("--to <installation>", "the new installation's name")
  .option("--profile <profile>", "AWS profile for the account")
  .option("--region <region>", "AWS region", "us-east-1")
  .option(
    "--github-login <login>",
    "the renamed GitHub account people assign issues to",
  )
  .action(
    async (opts: {
      from?: string;
      to?: string;
      profile?: string;
      region: string;
      githubLogin?: string;
    }) => {
      if (!opts.from || !opts.to || !opts.profile) {
        throw new Error(
          "use kado migrate status or kado migrate run; to copy an installation, give --from, --to and --profile",
        );
      }
      const done = await migrateInstallation({
        ...opts,
        from: opts.from,
        to: opts.to,
        profile: opts.profile,
        log: print,
      });
      print(
        `done: ${done.records} records and ${done.secrets} secrets copied. Copy the artifact bucket with aws s3 sync.`,
      );
    },
  );

migrate
  .command("status")
  .description("List data migrations and whether each has run")
  .option("--json", "every field")
  .action(async (opts: { json?: boolean }) => {
    const { migrations } = await (
      await AdminClient.connect()
    ).call<{ migrations: Array<MigrationState> }>(
      "GET",
      "/v1/admin/migrations",
    );
    if (opts.json) return print({ migrations });
    if (!migrations.length) return print("no data migrations");
    for (const m of migrations) {
      print(
        `${m.status.padEnd(9)} ${m.id}: ${m.migrated} migrated, ${m.skipped} skipped of ${m.scanned} scanned${m.completedAt ? `, completed ${m.completedAt}` : ""}`,
      );
    }
    const pending = migrations.filter((m) => m.status !== "completed");
    if (pending.length) print(`${pending.length} pending: kado migrate run`);
  });

migrate
  .command("run")
  .description(
    "Run pending data migrations in order. Safe to repeat and to resume after an interruption; old data is never deleted",
  )
  .option("--dry-run", "count what would change and write nothing")
  .option("--id <id>", "only this migration")
  .action(async (opts: { dryRun?: boolean; id?: string }) => {
    const admin = await AdminClient.connect();
    const totals = await runDataMigrations(
      (m, p, b) => admin.call(m, p, b),
      opts,
    );
    if (!totals.size) print("no data migrations");
    for (const [id, t] of totals) {
      print(
        `${opts.dryRun ? "would migrate" : "migrated"} ${id}: ${t.migrated} changed, ${t.skipped} already current, ${t.scanned} scanned`,
      );
    }
  });

const github = program.command("github").description("The Kado GitHub App");

github
  .command("manifest")
  .description("Print the GitHub App manifest for this installation")
  .option("--name <name>", "App name", "Kado")
  .action(async (opts: { name: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) {
      throw new Error("deploy or run kado local up first");
    }
    print(
      gitHubAppManifest({ name: opts.name, installationUrl: installation.url }),
    );
  });

const printChecks = (
  checks: ReadonlyArray<{
    name: string;
    ok: boolean;
    warn?: boolean;
    detail: string;
  }>,
) => {
  const ui = cliUi();
  for (const c of checks) {
    const kind = !c.ok ? "fail" : c.warn ? "warn" : "ok";
    print(ui.status(kind, c.name, c.detail));
  }
};

/** Optional, so not connecting it is fine; a refused refresh is not. */
const accountCheck = (
  secret: Awaited<ReturnType<typeof loadAccountSecret>>,
) => {
  if (!secret) {
    return {
      name: "account token",
      ok: true,
      detail:
        "not connected, so Kado moves cards only for issues in the board's own organization (kado github connect-account)",
    };
  }
  if (secret.disconnected) {
    return {
      name: "account token",
      ok: false,
      detail: `${secret.login} was disconnected (${secret.disconnected}); run kado github connect-account again`,
    };
  }
  return {
    name: "account token",
    ok: true,
    detail: `connected as ${secret.login}, so Kado moves cards across organizations; sign-in lasts until ${secret.refreshTokenExpiresAt.slice(0, 10)} if unused`,
  };
};

github
  .command("connect-oauth")
  .description(
    "Store the App's OAuth client, so people can sign in to link Slack to GitHub and Slack onboarding can install the App",
  )
  .requiredOption(
    "--client-secret-file <file>",
    "a client secret generated on the App's settings page",
  )
  .action(async (opts: { clientSecretFile: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) {
      throw new Error("deploy or run kado local up first");
    }
    const settings = await loadGitHubSettings(installation);
    if (!settings) {
      throw new Error("GitHub is not connected; run kado connect github");
    }
    const app = new GitHubApp(settings);
    const { client_id: clientId } = await app.appRequest<{
      client_id: string;
    }>("GET", "/app");
    const clientSecret = (await readFile(opts.clientSecretFile, "utf8")).trim();
    await storeGitHubSettings(installation, {
      ...settings,
      clientId,
      clientSecret,
    });
    print(
      `stored. In the App's settings, set the callback URL and the setup URL to ${installation.url}/v1/oauth/slack`,
    );
  });

github
  .command("connect-account")
  .description(
    "Sign Kado's account in to the App, so Kado can move board cards for issues in other organizations",
  )
  .requiredOption(
    "--client-secret-file <file>",
    "a client secret generated on the App's settings page",
  )
  .action(async (opts: { clientSecretFile: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) {
      throw new Error("deploy or run kado local up first");
    }
    const settings = await loadGitHubSettings(installation);
    if (!settings) {
      throw new Error("GitHub is not connected; run kado connect github");
    }
    const app = new GitHubApp(settings);
    const { client_id: clientId } = await app.appRequest<{
      client_id: string;
    }>("GET", "/app");
    const clientSecret = (await readFile(opts.clientSecretFile, "utf8")).trim();
    const secret = await signInWithDevice({
      webUrl: app.webUrl,
      apiUrl: settings.apiUrl ?? "https://api.github.com",
      clientId,
      clientSecret,
      show: (code, url) =>
        print(
          `While signed in to GitHub as ${settings.accountLogin}, open ${url} and enter ${code}`,
        ),
    });
    if (secret.login.toLowerCase() !== settings.accountLogin.toLowerCase()) {
      throw new Error(
        `signed in as ${secret.login}, not ${settings.accountLogin}; sign out and run it again as ${settings.accountLogin}`,
      );
    }
    const where = await storeAccountSecret(installation, secret);
    print(`connected ${secret.login}; token stored in ${where}`);
  });

github
  .command("disconnect-account")
  .description(
    "Forget the account's token; Kado moves only same-organization cards",
  )
  .action(async () => {
    const installation = await readInstallation();
    if (!installation?.url) {
      throw new Error("deploy or run kado local up first");
    }
    await storeAccountSecret(installation, {});
    print(
      "disconnected; revoke the authorization in the account's GitHub settings too",
    );
  });

github
  .command("check")
  .description(
    "Check the GitHub App: owner, webhook, permissions, installs, account",
  )
  .option(
    "--owner <login>",
    "the organization that should own the App (default: the first allowed owner)",
  )
  .action(async (opts: { owner?: string }) => {
    const installation = await readInstallation();
    if (!installation?.url) {
      throw new Error("deploy or run kado local up first");
    }
    const settings = await loadGitHubSettings(installation);
    if (!settings) {
      throw new Error("GitHub is not connected; run kado connect github");
    }
    const checks = await checkAppSetup({
      app: new GitHubApp(settings),
      installationUrl: installation.url,
      accountLogin: settings.accountLogin,
      expectedOwner: checkOwner(opts.owner, settings.allowedOwners),
    });
    checks.push(accountCheck(await loadAccountSecret(installation)));
    printChecks(checks);
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
  });

program
  .command("connect")
  .description("Connect a coordination surface")
  .command("github")
  .description(
    "Connect the GitHub App: point its webhook here with a new secret and store its credentials",
  )
  .requiredOption("--app-id <id>", "the App's numeric id")
  .requiredOption("--private-key <file>", "the App's private key (.pem)")
  .requiredOption(
    "--account <login>",
    "the token-less account people assign issues to",
  )
  .option(
    "--owner <login>",
    "the organization that should own the App (default: the App's actual owner)",
  )
  .option(
    "--serve <login>",
    "another organization whose installation Kado works for (repeatable); the owner is always served",
    collect,
    [],
  )
  .option(
    "--skip <owner/repo>",
    "a repository Kado leaves alone although its owner is served, such as a sandbox another installation works on (repeatable)",
    collect,
    [],
  )
  .option("--api-url <url>", "GitHub API URL for GitHub Enterprise Server")
  .action(
    async (opts: {
      appId: string;
      privateKey: string;
      account: string;
      owner?: string;
      serve: Array<string>;
      skip: Array<string>;
      apiUrl?: string;
    }) => {
      const installation = await readInstallation();
      if (!installation?.url) {
        throw new Error("deploy or run kado local up first");
      }
      for (const name of opts.skip) {
        if (!/^[\w.-]+\/[\w.-]+$/.test(name)) {
          throw new Error(`--skip takes owner/repo, not "${name}"`);
        }
      }
      const privateKey = await readFile(opts.privateKey, "utf8");

      // Ask the App who it is, so a wrong id or key fails before anything changes.
      const probe = new GitHubApp({
        appId: opts.appId,
        appSlug: "",
        privateKey,
        webhookSecret: "",
        accountLogin: opts.account,
        apiUrl: opts.apiUrl,
      });
      const info = await probe.appRequest<{
        slug: string;
        owner: { login: string } | null;
      }>("GET", "/app");
      const owner = connectOwner(opts.owner, info.owner?.login);
      if (info.owner?.login.toLowerCase() !== owner.toLowerCase()) {
        throw new Error(
          `App ${info.slug} is owned by ${info.owner?.login ?? "unknown"}, not ${owner}; transfer it first`,
        );
      }

      // A new secret each time: GitHub signs with it from now on and the
      // coordinator verifies with it. Never printed.
      const settings = {
        appId: opts.appId,
        appSlug: info.slug,
        privateKey,
        webhookSecret: randomBytes(32).toString("hex"),
        accountLogin: opts.account,
        apiUrl: opts.apiUrl,
        // The App can be installed anywhere; Kado only works for these.
        allowedOwners: [owner, ...opts.serve],
        skippedRepositories: opts.skip,
      };
      const where = await storeGitHubSettings(installation, settings);
      await configureAppWebhook(
        new GitHubApp(settings),
        installation.url,
        settings.webhookSecret,
      );
      print(`connected ${info.slug}; credentials stored in ${where}`);
      if (!installation.gitHubSecretArn) {
        print("restart kado local up to load them");
      }

      printChecks(
        await checkAppSetup({
          app: new GitHubApp(settings),
          installationUrl: installation.url,
          accountLogin: opts.account,
          expectedOwner: owner,
        }),
      );
    },
  );

program
  .command("doctor")
  .summary("Diagnose this computer's Kado setup without printing secrets")
  .description("Diagnose this computer's setup without printing secrets")
  .action(async () => {
    const ui = cliUi();
    const checks = await runDoctor();
    for (const c of checks) {
      print(ui.status(c.ok ? "ok" : "fail", c.name, c.detail));
    }
    const installation = await readInstallation();
    if (installation?.url) {
      // Pending migrations are a warning, not a failure: doctor still exits 0.
      const pending = await pendingMigrations({
        ...installation,
        url: installation.url,
      });
      print(
        !pending.ok
          ? ui.status(
              "warn",
              "data migrations",
              "could not check; run kado migrate status",
            )
          : pending.ids.length
            ? ui.status(
                "warn",
                "data migrations",
                `${pending.ids.length} pending (${pending.ids.join(", ")}); run kado migrate run`,
              )
            : ui.status("ok", "data migrations", "up to date"),
      );
    }
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
  });

addInstallationSelection(program);

// Operator commands manage an installation with its operator token: Kado
// Cloud refuses them, and an installation without a feature says so.
program.hook("preAction", async (_command, action) => {
  const path = commandPath(action);
  if (USER_COMMANDS.has(path[0]) || BOOTSTRAP_COMMANDS.has(path[0])) return;
  if (path[0] === "workflows" && path[1] === "check") return;
  const installation = await readInstallation();
  if (!installation?.url) return;
  const config = await fetchAuthConfig(installation.url, fetch, 2_000).catch(
    () => undefined,
  );
  refuseOperatorOnCloud(path.join(" "), installation.url, config);
  if (path[0] === "org" && path[1] === "nest") {
    requireFeature(config, "builtin-contextnest");
  }
  if (path[0] === "workflows") requireFeature(config, "gfl-workflows");
});

/** `--help` lists grouped commands that apply to who is signed in where. */
const limitHelp = async () => {
  const session = await readProfiles()
    .then((store) => pickProfile(store)?.session)
    .catch(() => undefined);
  const show = visibleCommands({
    signedInTo: session,
    operates: Boolean((await readInstallation())?.url),
  });
  configureKadoHelp(program, show);
};

moveOldHome()
  .then((moved) => {
    if (moved) console.error(`kado: moved ~/.kanbot to ${kadoHome()}`);

    return moved;
  })
  .then(limitHelp)
  .then(() => program.parseAsync())
  .catch((error: unknown) => {
    console.error(
      `kado: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
