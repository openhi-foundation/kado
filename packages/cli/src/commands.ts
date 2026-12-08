import { existsSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createRegistry } from "@kado/agents";
import {
  MODEL_SIZES,
  parseSizes,
  PROTOCOL_VERSION,
  type JoinRequestView,
  type JoinResult,
  type ModelSize,
  type PoolChoice,
} from "@kado/protocol";
import {
  defaultAcceleratorLock,
  Journal,
  kadoHome,
  readWorkerConfig,
  WORKER_VERSION,
  writeWorkerConfig,
  type LocalModelConfig,
  type WorkerConfig,
} from "@kado/worker";
import type { Command } from "commander";
import {
  CONFIG_KEYS,
  currentRemoteOwner,
  readConfig,
  requireSession,
  runChat,
  terminalIo,
  writeConfig,
  type ChatOptions,
} from "./chat";
import { loginUrl } from "./hosted";
import { AdminClient } from "./installation";
import { WorkerService, servicePath } from "./service";
import {
  readPendingJoin,
  readSession,
  removePendingJoin,
  removeSession,
  signIn,
  UserClient,
  waitForApproval,
  writePendingJoin,
  writeSession,
} from "./session";
import {
  checkContainerRuntime,
  checkTools,
  defaultSizes,
  detectTooling,
  findAgents,
  findModelServers,
  parseTooling,
  pickLocalAgent,
  probeServer,
  workerConfigFor,
  type FoundServer,
} from "./setup";
import { update } from "./update";
import { CLI_VERSION, selfCommand } from "./version";

const say = (line: string) => console.log(line);

const ask = async (question: string, fallback = ""): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    fallback ? `${question} [${fallback}] ` : `${question} `,
  );
  rl.close();
  return answer.trim() || fallback;
};

/** Pick one of `items` by number; the first is the default. */
const choose = async <T>(
  question: string,
  items: ReadonlyArray<T>,
  label: (item: T) => string,
): Promise<T> => {
  items.forEach((item, i) => say(`  ${i + 1}. ${label(item)}`));
  for (;;) {
    const answer = Number(await ask(question, "1"));
    if (Number.isInteger(answer) && answer >= 1 && answer <= items.length) {
      return items[answer - 1];
    }
    say(`  pick a number from 1 to ${items.length}`);
  }
};

/** The command a login service runs: the installed launcher, else this CLI. */
const serviceProgram = (): Array<string> => {
  const launcher = join(
    process.env.KADO_BIN ?? join(homedir(), ".local", "bin"),
    "kado",
  );
  return [
    ...(existsSync(launcher) ? [launcher] : selfCommand()),
    "worker",
    "start",
  ];
};

const adapterVersions = async () =>
  Object.fromEntries(
    (await createRegistry().discoverAll())
      .filter((d) => d.discovery.installed)
      .map((d) => [d.adapter.id, d.discovery.version ?? "unknown"]),
  );

/** `login`: sign in with GitHub, as a person, in the browser. */
const addLogin = (parent: Command) =>
  parent
    .command("login")
    .description(
      "Sign in as yourself with GitHub: shows a code and a link to open in any browser. Separate from the operator token",
    )
    .option(
      "--url <url>",
      "installation's API URL (default: KADO_HOST, else https://api.kado.openhi.org)",
    )
    .action(async (opts: { url?: string }) => {
      const session = await signIn({
        url: loginUrl(opts.url),
        machineName: hostname(),
        show: (code, link) => {
          say(`Open ${link}`);
          say(`and check it shows the code ${code}. Waiting...`);
        },
      });
      const path = await writeSession(session);
      say(`signed in to ${session.url} as ${session.login} (${path})`);
    });

/** `logout`: end this computer's session and remove its token. */
const addLogout = (parent: Command) =>
  parent
    .command("logout")
    .description("Sign out on this computer and end the session")
    .action(async () => {
      const session = await readSession();
      if (session) {
        await new UserClient(session)
          .call("DELETE", "/v1/me/session")
          .catch(() => undefined);
      }
      await removeSession();
      say("signed out");
    });

/** `kado login` and `kado logout`, beside `kado auth ...`. */
export const addSignInCommands = (program: Command) => {
  addLogin(program);
  addLogout(program);
};

/** `kado chat` and `kado config`: Kado from a terminal, as the person signed in. */
export const addChatCommands = (program: Command) => {
  program
    .command("chat [message...]")
    .description(
      "Talk to Kado from a terminal, as you would in Slack: with a message it prints the reply, without one it opens a conversation",
    )
    .option(
      "--org <org>",
      "the Kado org to talk for (else KADO_ORG, the current repository's org, kado config set org, or your only org)",
    )
    .option("--continue", "carry on the last conversation")
    .option("--conversation <id>", "carry on a conversation by id")
    .option("--yes", "confirm what Kado holds for a yes, without asking")
    .option(
      "--json",
      "print the reply, the actions taken and their links as JSON",
    )
    .action(async (words: Array<string>, opts: ChatOptions) => {
      const session = await requireSession();
      const io = terminalIo();
      try {
        await runChat({
          client: new UserClient(session),
          options: { ...opts, message: words.join(" ") },
          io,
          remoteOwner: currentRemoteOwner(),
        });
      } finally {
        io.close();
      }
    });

  const config = program
    .command("config")
    .description("Settings for this computer's kado commands");
  config
    .command("set <key> <value>")
    .description(
      `Set one of: ${Object.entries(CONFIG_KEYS)
        .map(([k, v]) => `${k} (${v})`)
        .join("; ")}`,
    )
    .action(async (key: string, value: string) => {
      if (!(key in CONFIG_KEYS)) {
        throw new Error(
          `unknown setting ${key}; settings are ${Object.keys(CONFIG_KEYS).join(", ")}`,
        );
      }
      await writeConfig({ ...(await readConfig()), [key]: value });
      say(`${key} = ${value}`);
    });
  config
    .command("get [key]")
    .description("Show a setting, or all of them")
    .action(async (key?: string) => {
      const current = await readConfig();
      if (key) {
        say(String((current as Record<string, unknown>)[key] ?? ""));
        return;
      }
      for (const [k, v] of Object.entries(current)) say(`${k} = ${v}`);
    });
};

/** `kado auth`: sign in with GitHub from this computer. */
export const addAuthCommands = (program: Command) => {
  const auth = program
    .command("auth")
    .description("Sign in to a Kado installation with GitHub");

  addLogin(auth);

  auth
    .command("status")
    .description("Who is signed in from this computer")
    .action(async () => {
      const session = await readSession();
      if (!session) {
        say("not signed in; run kado auth login");
        return;
      }
      const me = await new UserClient(session).call<{ login: string }>(
        "GET",
        "/v1/me",
      );
      say(
        `signed in to ${session.url} as ${me.login} until ${session.expiresAt}`,
      );
    });

  addLogout(auth);
};

interface SetupOptions {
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
  tooling?: string;
  acceleratorLock: boolean | string;
  service: boolean;
  yes?: boolean;
}

/** Choose the local model: a flag, the only choice under --yes, or a question. */
const chooseModel = async (
  opts: SetupOptions,
  servers: ReadonlyArray<FoundServer>,
): Promise<LocalModelConfig | undefined> => {
  if (opts.localModel === "none" || opts.local === false) return undefined;
  const choices = servers.flatMap((s) =>
    s.models.map((model) => ({ server: s, model })),
  );
  for (const s of servers.filter((found) => found.note)) {
    say(`  ${s.name} at ${s.baseUrl}: ${s.note}`);
  }
  const config = (c: { server: FoundServer; model: string }) => ({
    baseUrl: c.server.baseUrl,
    model: c.model,
    ...(opts.apiKeyEnv ? { apiKeyEnv: opts.apiKeyEnv } : {}),
  });
  if (opts.localModel) {
    const found = choices.find((c) => c.model === opts.localModel);
    if (!found) {
      throw new Error(
        `no local server has ${opts.localModel}; found ${choices.map((c) => c.model).join(", ") || "none"}`,
      );
    }
    return config(found);
  }
  if (choices.length === 0) {
    say(
      "No local model server found (Ollama on 11434, LM Studio on 1234, vLLM or Unsloth on 8000 or 8888). Without one this computer takes work with its own agents' models.",
    );
    return undefined;
  }
  if (opts.yes) return config(choices[0]);
  const none = { server: undefined, model: "" };
  const picked = await choose(
    "Which local model should free work run on?",
    [...choices, none],
    (c) =>
      c.server ? `${c.model} (${c.server.name}, ${c.server.baseUrl})` : "none",
  );
  return picked.server
    ? config(picked as { server: FoundServer; model: string })
    : undefined;
};

/** Yes or no, with a default. */
const confirm = async (question: string, fallback: boolean) =>
  /^y(es)?$/i.test(await ask(`${question} (y/n)`, fallback ? "y" : "n"));

/** The sizes of work this computer can run: a flag, the default under --yes, or a question. */
const chooseSizes = async (
  opts: SetupOptions,
  hasLocalModel: boolean,
): Promise<Array<ModelSize>> => {
  if (opts.sizes) return parseSizes(opts.sizes);
  const fallback = defaultSizes(hasLocalModel);
  if (opts.yes) return fallback;
  for (;;) {
    try {
      return parseSizes(
        await ask(
          `Which sizes of work can this computer run (${MODEL_SIZES.join(", ")})?`,
          fallback.join(","),
        ),
      );
    } catch (error) {
      say(`  ${(error as Error).message}`);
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

/** `kado worker setup` and friends. */
export const addWorkerCommands = (worker: Command) => {
  worker
    .command("setup")
    .description(
      "Make this computer a worker: find its local model, agents and container runtime, pick a pool and the sizes of work it runs, enroll, and install a login service",
    )
    .option("--name <name>", "name for this computer", hostname())
    .option("--pool <pool>", "the pool to join")
    .option(
      "--sizes <sizes>",
      "sizes of work it can run, comma-separated: tiny, small, medium, large, huge (small on a local model, else small,medium,large)",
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
      "a model server's OpenAI base URL, when it isn't on a usual port (like http://127.0.0.1:9000/v1)",
    )
    .option(
      "--api-key-env <name>",
      "an environment variable holding the model server's key, if it wants one",
    )
    .option("--agent <id>", "the agent local work runs with (opencode)")
    .option(
      "--docker <command>",
      "the docker command tasks run with (docker on PATH, or OrbStack's)",
    )
    .option(
      "--image <image>",
      "the image tasks run in when a role names none (kado-worker:local)",
    )
    .option(
      "--tooling <list>",
      'tooling it has for roles that need it, comma-separated such as browser; "none" for none (browser with Kado\'s image)',
    )
    .option(
      "--accelerator-lock <path>",
      "where the accelerator lock lives (on by default, at the platform's usual place)",
    )
    .option("--no-accelerator-lock", "don't share the accelerator lock")
    .option("--no-service", "don't install the login service")
    .option("-y, --yes", "take the defaults; ask nothing")
    .action(async (opts: SetupOptions) => {
      const session = await readSession();
      if (!session) throw new Error("not signed in; run kado auth login");
      const client = new UserClient(session);

      for (const check of await checkTools()) {
        say(
          check.found
            ? `ok   ${check.tool}`
            : `MISSING ${check.tool}: ${check.hint}`,
        );
      }

      // Pool members run every task in a container, so without a runtime
      // this computer is enrolled but takes no work.
      const container = await checkContainerRuntime({
        ...(opts.docker ? { runtime: opts.docker } : {}),
        ...(opts.image ? { image: opts.image } : {}),
      });
      if (container.status.available) {
        say(
          `ok   containers: ${container.runtime}${container.status.version ? ` (server ${container.status.version})` : ""}`,
        );
        say(
          container.imagePresent
            ? `ok   image ${container.image}`
            : `MISSING image: ${container.hints.join("; ")}`,
        );
      } else {
        say(
          `MISSING container runtime: ${container.status.detail ?? "none found"}. Kado runs every task in a container (Docker or OrbStack), so until one answers this computer takes no work.`,
        );
        for (const hint of container.hints) say(`  ${hint}`);
      }

      const servers =
        opts.local === false || opts.localModel === "none"
          ? []
          : opts.localModelUrl
            ? [
                (await probeServer("the given server", opts.localModelUrl)) ??
                  (() => {
                    throw new Error(
                      `nothing answered at ${opts.localModelUrl}/models`,
                    );
                  })(),
              ]
            : await findModelServers();
      if (opts.local === true && servers.every((s) => !s.models.length)) {
        throw new Error(
          "--local, but no local model server answered with a model (Ollama on 11434, LM Studio on 1234, vLLM or Unsloth on 8000 or 8888); start one, or pass --local-model-url",
        );
      }
      const found = servers.some((s) => s.models.length);
      const serveLocal =
        opts.local ??
        (opts.localModel && opts.localModel !== "none"
          ? true
          : !found || opts.yes
            ? found
            : await confirm(
                "Should this computer run free work on a local model?",
                true,
              ));
      const localModel = serveLocal
        ? await chooseModel(opts, servers)
        : undefined;

      const agents = await findAgents();
      say(
        `agents: ${agents.map((a) => a.name).join(", ") || "none of OpenCode, Claude Code or Codex found"}`,
      );
      const localAgent = localModel
        ? (opts.agent ?? pickLocalAgent(agents))
        : undefined;
      if (localModel && !localAgent) {
        throw new Error(
          "work on a local model runs with OpenCode, which isn't installed: see https://opencode.ai, then run kado worker setup again",
        );
      }

      const tooling = opts.tooling
        ? parseTooling(opts.tooling)
        : detectTooling(container);
      if (tooling.length) say(`tooling: ${tooling.join(", ")}`);

      const pool = await choosePool(
        opts,
        await client
          .call<{ pools: Array<PoolChoice> }>("GET", "/v1/me/pools")
          .then((r) => r.pools),
      );
      const sizes = await chooseSizes(opts, Boolean(localModel));

      if (localModel) {
        say(
          opts.acceleratorLock === false
            ? "accelerator lock: off"
            : `accelerator lock: on, at ${typeof opts.acceleratorLock === "string" ? opts.acceleratorLock : defaultAcceleratorLock()}. While another job holds it, this computer takes no work; --no-accelerator-lock turns it off.`,
        );
      }

      const previous = await readWorkerConfig().catch(() => undefined);
      const config = workerConfigFor(
        {
          coordinatorUrl: session.url,
          machineName: opts.name,
          ...(localAgent && localModel ? { localAgent, localModel } : {}),
          acceleratorLock: opts.acceleratorLock,
          tooling,
          container: {
            ...(container.runtime ? { runtime: container.runtime } : {}),
            image: container.image,
          },
        },
        previous,
      );
      say(
        `This computer: ${opts.name}, pool ${pool.pool}, ${sizes.join(", ")} work, ${localModel ? `free work with ${localAgent} on ${localModel.model}` : "no local model"}, tasks in ${container.image}${container.status.available ? "" : " once a container runtime answers"}.`,
      );
      if (!opts.yes && !(await confirm("Go ahead?", true))) {
        say("nothing changed");
        return;
      }

      if (previous?.workerId && previous.coordinatorUrl === session.url) {
        await writeWorkerConfig({
          ...config,
          workerId: previous.workerId,
          token: previous.token,
        });
        say(
          `already enrolled as ${previous.workerId}; its settings are updated. To change its pool, an operator runs kado worker join.`,
        );
      } else {
        const result = await client.call<JoinResult>("POST", "/v1/me/workers", {
          pool: pool.pool,
          sizes,
          local: Boolean(localModel),
          ...(localModel ? { localModel: localModel.model } : {}),
          machineName: opts.name,
          platform: platform(),
          versions: {
            protocol: PROTOCOL_VERSION,
            worker: WORKER_VERSION,
            adapters: await adapterVersions(),
          },
        });
        if (result.status === "enrolled") {
          await removePendingJoin();
          const path = await writeWorkerConfig({
            ...config,
            workerId: result.workerId,
            token: result.token,
          });
          say(
            `enrolled as ${result.workerId} in pool ${result.pool}; settings in ${path}`,
          );
        } else if (result.status === "pending") {
          await writePendingJoin({
            requestId: result.requestId,
            pool: pool.pool,
            config,
          });
          say(
            `asked ${pool.owners.join(", ")}'s admins to approve (request ${result.requestId}). The worker waits, and starts once one does.`,
          );
        } else {
          throw new Error(`request ${result.requestId} was denied`);
        }
      }

      if (!opts.service) {
        say("no login service; run kado worker start to work");
        return;
      }
      const service = new WorkerService();
      if (!service.supported()) {
        say(
          `no login service on ${process.platform}; run kado worker start yourself`,
        );
        return;
      }
      const file = await service.write({
        program: serviceProgram(),
        home: homedir(),
        logDir: join(kadoHome(), "logs"),
        path: servicePath(),
      });
      service.start();
      say(
        `login service installed and started (${file}); logs in ${join(kadoHome(), "logs")}`,
      );
      say(
        "to pause for other work: kado worker pause; to stop it: kado worker service stop",
      );
    });

  worker
    .command("requests")
    .description(
      "Requests to join a pool waiting on you (or every one, --operator)",
    )
    .option("--operator", "as the installation's operator")
    .action(async (opts: { operator?: boolean }) => {
      const { requests } = opts.operator
        ? await (
            await AdminClient.connect()
          ).call<{ requests: Array<JoinRequestView> }>(
            "GET",
            "/v1/admin/join-requests",
          )
        : await (
            await UserClient.connect()
          ).call<{ requests: Array<JoinRequestView> }>(
            "GET",
            "/v1/me/join-requests",
          );
      if (requests.length === 0) say("nothing waiting");
      for (const r of requests) {
        say(
          `${r.requestId}  ${r.login} wants ${r.machineName} (${r.platform}) in ${r.pool} for ${r.sizes.join(", ")} work, ${r.local ? `local model ${r.localModel ?? "yes"}` : "no local model"}, since ${r.createdAt}`,
        );
      }
    });

  for (const [name, verb] of [
    ["approve", "Approve"],
    ["deny", "Deny"],
  ] as const) {
    const command = worker
      .command(`${name} <requestId>`)
      .description(
        name === "approve"
          ? "Approve a request to join a pool, as an admin of its organizations; it takes the sizes and local model it asked for unless you narrow them"
          : `${verb} a request to join a pool, as an admin of its organizations`,
      )
      .option("--operator", "as the installation's operator");
    if (name === "approve") {
      command
        .option(
          "--sizes <sizes>",
          "the sizes of work it takes, in place of what it asked: tiny, small, medium, large, huge",
        )
        .option("--local", "let it run work on its local model")
        .option("--no-local", "never run work on its local model");
    }
    command.action(
      async (
        requestId: string,
        opts: { operator?: boolean; sizes?: string; local?: boolean },
      ) => {
        const path = `/join-requests/${encodeURIComponent(requestId)}/${name}`;
        const body = {
          ...(opts.sizes ? { sizes: parseSizes(opts.sizes) } : {}),
          ...(opts.local !== undefined ? { local: opts.local } : {}),
        };
        const decided = opts.operator
          ? await (
              await AdminClient.connect()
            ).call<JoinRequestView>("POST", `/v1/admin${path}`, body)
          : await (
              await UserClient.connect()
            ).call<JoinRequestView>("POST", `/v1/me${path}`, body);
        say(
          `${decided.requestId}: ${decided.status}${decided.status === "approved" ? `, for ${decided.sizes.join(", ")} work, ${decided.local ? "local model allowed" : "no local model"}` : ""}`,
        );
      },
    );
  }

  const service = worker
    .command("service")
    .description(
      "The worker's login service (a LaunchAgent on macOS, a systemd user unit on Linux)",
    );
  service
    .command("install")
    .description("Write the service file and start it")
    .action(async () => {
      const s = new WorkerService();
      const file = await s.write({
        program: serviceProgram(),
        home: homedir(),
        logDir: join(kadoHome(), "logs"),
        path: servicePath(),
      });
      s.start();
      say(`installed and started (${file})`);
    });
  service
    .command("start")
    .description("Start the worker service")
    .action(() => say(new WorkerService().start()));
  service
    .command("stop")
    .description("Stop the worker service; a run under way is handed back")
    .action(() => say(new WorkerService().stop()));
  service
    .command("status")
    .description("Whether the worker service runs")
    .action(() => say(new WorkerService().status()));
  service
    .command("uninstall")
    .description("Stop the worker service and remove its file")
    .action(async () => say(await new WorkerService().uninstall()));
};

/**
 * This computer's worker settings for `kado worker start`: enrolled, or a
 * join request to wait on until an admin approves it.
 */
export const startConfig = async (): Promise<WorkerConfig> => {
  try {
    return await readWorkerConfig();
  } catch (error) {
    const pending = await readPendingJoin();
    if (!pending) throw error;
    say(
      `waiting for an admin to approve request ${pending.requestId} to join ${pending.pool}`,
    );
    const enrolled = await waitForApproval(
      await UserClient.connect(),
      pending.requestId,
    );
    const config = {
      ...pending.config,
      workerId: enrolled.workerId,
      token: enrolled.token,
    };
    await writeWorkerConfig(config);
    await removePendingJoin();
    say(`approved: enrolled as ${enrolled.workerId}`);
    return config;
  }
};

/** Whether a run is under way here: the worker's journal has an unfinished attempt. */
const runInProgress = async () =>
  (await new Journal(process.env.KADO_STATE_DIR || kadoHome()).unfinished())
    .length > 0;

export const addUpdateCommand = (program: Command) => {
  program
    .command("update")
    .description(
      "Update kado to the newest published version, then restart the worker service; never during a run",
    )
    .option("--check", "only say whether there is a newer version")
    .option(
      "--wait",
      "wait for a run in progress to finish instead of refusing",
    )
    .action(async (opts: { check?: boolean; wait?: boolean }) => {
      const outcome = await update({
        check: opts.check,
        wait: opts.wait,
        busy: runInProgress,
        restart: () => new WorkerService().restartIfRunning(),
        log: say,
      });
      if (outcome.kind === "latest") {
        say(`kado ${outcome.version} is the latest`);
      } else if (outcome.kind === "available") {
        say(
          `kado ${outcome.to} is available (this is ${outcome.from}); run kado update`,
        );
      } else {
        say(
          `updated kado ${outcome.from} to ${outcome.to}${outcome.restarted ? "; the worker service restarted" : ""}`,
        );
      }
    });
};

export { CLI_VERSION };
