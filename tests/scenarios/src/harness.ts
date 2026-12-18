import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AdapterRegistry,
  FakeAgent,
  type AgentAdapter,
  type FakeScript,
} from "@kado/agents";
import {
  AssistantToolHost,
  createTable,
  Guard,
  HeldActions,
  SlackApi,
  startDynamoDbLocal,
  startLocalCoordinator,
  type DynamoDbLocal,
  type SlackInstallStore,
  type Tool,
  type CheckoutProvider,
  type GitHubAppSettings,
  type LocalCoordinator,
} from "@kado/coordinator";
import { PROTOCOL_VERSION, type RateLookup } from "@kado/protocol";
import type { JsonValue } from "@kado/protocol";
import {
  CoordinatorClient,
  Worker,
  type GuardServer,
  WORKER_VERSION,
  type JournalStep,
  type RepositoryConfig,
  type WorkerConfig,
} from "@kado/worker";

/**
 * Thrown from a worker's afterStep hook to stop it at that point, as if the
 * process had been killed.
 */
export class SimulatedCrash extends Error {}

export interface Stack {
  readonly dynamo: DynamoDbLocal;
  readonly tableName: string;
  readonly dataDir: string;
  coordinator: LocalCoordinator;
  restartCoordinator(): Promise<void>;
  admin<T = Record<string, JsonValue>>(
    method: string,
    path: string,
    body?: JsonValue,
  ): Promise<{ status: number; body: T }>;
  queueTask(
    deliveryId: string,
    script: FakeScript,
    extra?: Record<string, JsonValue>,
  ): Promise<{ taskId: string; assignmentId: string; duplicate: boolean }>;
  stop(): Promise<void>;
}

let tableCount = 0;

export const startStack = async (
  dynamo: DynamoDbLocal,
  options: {
    leaseMs?: number;
    /** The provider's published rates, to price what models used. */
    rates?: RateLookup;
    github?: GitHubAppSettings;
    checkout?: CheckoutProvider;
    /**
     * Kado's tools for runs' agents, behind the coordinator's guard as in
     * the cloud. Stand-ins that record what they would have sent.
     */
    kadoTools?: ReadonlyArray<Tool>;
  } = {},
): Promise<Stack> => {
  const tableName = `kado-scenario-${process.pid}-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const dataDir = await mkdtemp(join(tmpdir(), "kado-coordinator-"));
  const launch = (port?: number, adminToken?: string) =>
    startLocalCoordinator({
      dynamoEndpoint: dynamo.endpoint,
      tableName,
      dataDir,
      port,
      adminToken,
      leaseMs: options.leaseMs ?? 30_000,
      github: options.github,
      checkout: options.checkout,
      idlePollMs: 50,
      rates: options.rates,
      log: () => undefined,
      ...(options.kadoTools
        ? {
            assistantTools: (c) =>
              new AssistantToolHost(
                options.kadoTools!,
                c,
                {} as SlackInstallStore,
                new SlackApi(),
                new Guard(c, new HeldActions(c, {})),
              ),
          }
        : {}),
    });

  const stack: Stack = {
    dynamo,
    tableName,
    dataDir,
    coordinator: await launch(),
    restartCoordinator: async () => {
      const { url, adminToken } = stack.coordinator;
      await stack.coordinator.close();
      stack.coordinator = await launch(Number(new URL(url).port), adminToken);
    },
    admin: async <T>(method: string, path: string, body?: JsonValue) => {
      const send = () =>
        fetch(new URL(path, stack.coordinator.url), {
          method,
          headers: {
            authorization: `Bearer ${stack.coordinator.adminToken}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      const response = await send().catch(() => send());
      return { status: response.status, body: (await response.json()) as T };
    },
    queueTask: async (deliveryId, script, extra = {}) => {
      const { status, body } = await stack.admin("POST", "/v1/admin/tasks", {
        deliveryId,
        title: `Task ${deliveryId}`,
        instructions: JSON.stringify(script),
        repository: "app",
        baseRef: "main",
        ...extra,
      });
      if (status !== 200) throw new Error(JSON.stringify(body));
      return body as {
        taskId: string;
        assignmentId: string;
        duplicate: boolean;
      };
    },
    stop: async () => {
      await stack.coordinator.close();
    },
  };
  return stack;
};

export const sharedDynamo = startDynamoDbLocal;

export const makeRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), "kado-app-"));
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "README.md"), "app\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { dir, git };
};

export interface TestWorker {
  readonly worker: Worker;
  readonly config: WorkerConfig;
  readonly home: string;
  /** A new process on the same computer: same home, same identity. */
  restart(afterStep?: (step: JournalStep) => void): TestWorker;
  /**
   * A replacement container: same identity and state directory, but a fresh
   * home, so clones and worktrees are gone.
   */
  replace(afterStep?: (step: JournalStep) => void): Promise<TestWorker>;
}

export const enrollWorker = async (
  stack: Stack,
  args: {
    name: string;
    /** Left out for a cloud worker, which clones from checkouts. */
    repo?: RepositoryConfig;
    kind?: "laptop" | "cloud";
    /** Durable state directory, as a cloud worker's EFS mount. */
    stateDir?: string;
    /** Repository name workers know it by; defaults to "app". */
    repoName?: string;
    afterStep?: (step: JournalStep) => void;
    /** On-demand pools: stop after this long with nothing to do. */
    idleExitMs?: number;
    /** How long a run that asked a question waits for the answer. */
    questionHoldMs?: number;
    /** The agent, to look at what it was handed. */
    agent?: AgentAdapter;
    /** Kado's guard on the agent's own tool calls. */
    guard?: GuardServer;
    /** Organizations whose conversations this machine answers. */
    conversationsFor?: Array<string>;
    /** Each agent's model per tier. */
    models?: Record<string, Record<string, string>>;
    /** Shared tool caches, as a cloud pool's EFS. */
    toolCacheDir?: string;
    /**
     * Give agents the run's token and Kado's URL, as `kado-notes` and
     * `kado-assistant` use them; this command stands in for the CLI.
     */
    notesCommand?: Array<string>;
    /** The worker's log lines. */
    log?: (message: string, data?: Record<string, JsonValue>) => void;
  },
): Promise<TestWorker> => {
  const home = await mkdtemp(join(tmpdir(), `kado-${args.name}-`));
  const grant = await stack.admin<{ code: string }>(
    "POST",
    "/v1/admin/grants",
    {},
  );
  const enrolled = await CoordinatorClient.enroll(stack.coordinator.url, {
    grant: grant.body.code,
    machineName: args.name,
    platform: process.platform,
    kind: args.kind,
    versions: {
      protocol: PROTOCOL_VERSION,
      worker: WORKER_VERSION,
      adapters: {},
    },
  });
  const config: WorkerConfig = {
    coordinatorUrl: stack.coordinator.url,
    workerId: enrolled.workerId,
    token: enrolled.token,
    machineName: args.name,
    kind: args.kind,
    repositories: args.repo ? { [args.repoName ?? "app"]: args.repo } : {},
    ...(args.questionHoldMs ? { questionHoldMs: args.questionHoldMs } : {}),
    ...(args.conversationsFor
      ? { conversationsFor: args.conversationsFor }
      : {}),
    ...(args.models ? { models: args.models } : {}),
  };
  const build = (
    afterStep?: (step: JournalStep) => void,
    workerHome = home,
  ): TestWorker => ({
    worker: new Worker({
      config,
      home: workerHome,
      stateDir: args.stateDir,
      registry: new AdapterRegistry([args.agent ?? new FakeAgent()]),
      afterStep,
      idleExitMs: args.idleExitMs,
      ...(args.toolCacheDir ? { toolCacheDir: args.toolCacheDir } : {}),
      ...(args.guard ? { guard: args.guard } : {}),
      ...(args.notesCommand ? { notesCommand: args.notesCommand } : {}),
      ...(args.log ? { log: args.log } : {}),
    }),
    config,
    home: workerHome,
    restart: (next) => build(next, workerHome),
    replace: async (next) => {
      // The old container's filesystem is gone; only the state directory
      // (EFS in the cloud) survives.
      await rm(workerHome, { recursive: true, force: true });
      return build(
        next,
        await mkdtemp(join(tmpdir(), `kado-${args.name}-replaced-`)),
      );
    },
  });
  return build(args.afterStep);
};

export const crashAt =
  (target: JournalStep) =>
  (step: JournalStep): void => {
    if (step === target) throw new SimulatedCrash(`crashed after ${target}`);
  };

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
