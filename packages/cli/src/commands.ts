import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseSizes, type JoinRequestView } from "@kado/protocol";
import {
  Journal,
  kadoHome,
  LAPTOP_MODEL_KEYS,
  laptopKeyNames,
  readWorkerConfig,
  writeWorkerConfig,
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
import {
  readWorkerEnv,
  removeWorkerEnvKeys,
  workerEnvPath,
  writeWorkerEnv,
} from "./claude-login";
import { GUIDE_TOPIC_IDS, renderGuide } from "./guide";
import { loginUrl, WINGET_UPGRADE_COMMAND } from "./hosted";
import { AdminClient } from "./installation";
import {
  fetchAuthConfig,
  requireCompatible,
  requireFeature,
} from "./installation-config";
import {
  findPin,
  nameForSignIn,
  pickProfile,
  readProfiles,
  saveProfile,
  selectInstallation,
  type RepoPin,
} from "./profiles";
import { WorkerService, servicePath } from "./service";
import {
  readPendingJoin,
  readSession,
  removePendingJoin,
  removeSession,
  signIn,
  type StoredSession,
  UserClient,
  waitForApproval,
} from "./session";
import { cliUi } from "./ui";
import { update } from "./update";
import { CLI_VERSION, selfCommand } from "./version";
import { addWorkerSetupCommand } from "./worker-setup";

const say = (line: string) => console.log(line);

const isConfigKey = (key: string): key is keyof typeof CONFIG_KEYS =>
  key in CONFIG_KEYS;

/** The command a login service runs: the installed launcher, else this CLI. */
export const serviceProgram = (
  opts: { readonly claudeLogin?: boolean } = {},
): Array<string> => {
  const launcher = join(
    process.env.KADO_BIN ?? join(homedir(), ".local", "bin"),
    "kado",
  );
  return [
    ...(existsSync(launcher) ? [launcher] : selfCommand()),
    "worker",
    "start",
    ...(opts.claudeLogin ? ["--claude-login"] : []),
  ];
};

const shellEnvEntries = (
  allowedKeyNames: ReadonlyArray<string>,
): Record<string, string> =>
  Object.fromEntries(
    allowedKeyNames.flatMap((name) =>
      process.env[name] ? [[name, process.env[name]!]] : [],
    ),
  );

const persistWorkerEnvKeys = async (
  allowedKeyNames: ReadonlyArray<string>,
  saveShellKeys: boolean,
): Promise<boolean> => {
  if (saveShellKeys) {
    const envEntries = shellEnvEntries(allowedKeyNames);
    if (Object.keys(envEntries).length > 0) {
      const envPath = await writeWorkerEnv(envEntries);
      say(
        `saved model keys (${Object.keys(envEntries).join(", ")}) in ${envPath}`,
      );
      return true;
    }
  }
  const savedKeys = await readWorkerEnv(allowedKeyNames);
  return Object.keys(savedKeys).length > 0;
};

const PROFILE_HELP =
  "which installation's session to use (else the repository's pin, KADO_PROFILE, or the default)";

/** Commands that take `--profile`: the ones for a person signed in. */
const takesProfile = new WeakSet<Command>();
const withProfile = (command: Command): Command => {
  takesProfile.add(command);
  return command.option("--profile <profile>", PROFILE_HELP);
};

/** Commands that never use the repository's pin, so a bad `.kado.json` can't break them. */
const NO_PIN_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "init",
  "attach",
  "local",
  "deploy",
  "doctor",
  "guide",
  "update",
]);

/** The command's path under `kado`, such as `org nest upload`. */
export const commandPath = (command: Command): Array<string> => {
  const path: Array<string> = [];
  for (let c: Command | null = command; c?.parent; c = c.parent) {
    path.unshift(c.name());
  }
  return path;
};

/** The repository's pin, read once at start by the selection hook. */
let repoPin: RepoPin | undefined;
export const currentPin = () => repoPin;

/**
 * Before any command: pick the installation it talks to. `--profile` wins,
 * then the repository's `.kado.json` pin, then `KADO_PROFILE`, then the
 * default. `kado login` names its installation with `--url`, so a pin
 * doesn't steer it.
 */
export const addInstallationSelection = (program: Command) => {
  program.hook("preAction", async (_this, action) => {
    const asked = takesProfile.has(action)
      ? (action.opts() as { profile?: string }).profile
      : undefined;
    const top = commandPath(action)[0];
    repoPin = NO_PIN_COMMANDS.has(top) ? undefined : await findPin();
    selectInstallation({
      ...(asked ? { profile: asked } : {}),
      ...(repoPin?.installation ? { url: repoPin.installation } : {}),
    });
  });
};

/** Run the interactive device sign-in flow and save the session profile. */
const runLoginFlow = async (opts: {
  readonly url?: string;
  readonly profile?: string;
}): Promise<StoredSession> => {
  const url = loginUrl(opts.url);
  const config = await fetchAuthConfig(url);
  requireCompatible(config);
  const method = config?.signIn.method ?? "github";
  if (method === "none") {
    throw new Error(
      `${config?.name ?? url} isn't set up for signing in from the CLI yet; ask its operator to run kado github connect-oauth`,
    );
  }
  if (method !== "github") {
    throw new Error(
      `${config?.name ?? url} signs in with ${method}, which this kado doesn't know: run kado update`,
    );
  }
  const ui = cliUi();
  const session = await signIn({
    url,
    machineName: hostname(),
    config,
    show: (code, link) => {
      say(ui.codeBox(code, link));
    },
  });
  const store = await readProfiles();
  const name = nameForSignIn(store, url, opts.profile);
  const path = await saveProfile(name, session);
  say(
    ui.status(
      "ok",
      "signed in",
      `${session.url} as ${ui.bold(session.login)} ${ui.dim(`(profile ${name}; ${path})`)}`,
    ),
  );
  if ((await readProfiles()).default !== name) {
    say(
      `the default stays ${(await readProfiles()).default}; use --profile ${name} or KADO_PROFILE=${name} for this one`,
    );
  }
  return session;
};

/** `login`: sign in the way the installation says, as a person. */
const addLogin = (parent: Command) =>
  withProfile(parent.command("login"))
    .summary("Sign in with GitHub (device flow, works over SSH)")
    .description(
      "Sign in as yourself, the way the installation says (GitHub shows a code and a link to open in any browser). Separate from the operator token",
    )
    .option(
      "--url <url>",
      "installation's API URL (default: KADO_HOST, else https://api.kado.openhi.org)",
    )
    .action(async (opts: { url?: string; profile?: string }) => {
      await runLoginFlow(opts);
    });

/** `logout`: end this computer's session and remove its token. */
const addLogout = (parent: Command) =>
  withProfile(parent.command("logout"))
    .summary("Sign out and end this computer's session")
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
  withProfile(program.command("chat [message...]"))
    .summary("Talk to Kado from your terminal (one-shot or interactive)")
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
      requireCompatible(session.config);
      requireFeature(session.config, "chat");
      const io = terminalIo();
      try {
        await runChat({
          client: new UserClient(session),
          options: { ...opts, message: words.join(" ") },
          io,
          remoteOwner: currentRemoteOwner(),
          pinnedOrg: currentPin()?.org,
        });
      } finally {
        io.close();
      }
    });

  const config = program
    .command("config")
    .summary("Read or update local CLI settings")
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
        say(isConfigKey(key) ? (current[key] ?? "") : "");
        return;
      }
      for (const [k, v] of Object.entries(current)) say(`${k} = ${v}`);
    });
};

/** `kado auth`: sign in with GitHub from this computer. */
export const addAuthCommands = (program: Command) => {
  const auth = program
    .command("auth")
    .summary("Manage CLI sessions and profiles (login, status, logout)")
    .description("Sign in to a Kado installation with GitHub");

  addLogin(auth);

  withProfile(auth.command("status"))
    .description(
      "The installations you're signed in to, and who you are in each",
    )
    .action(async () => {
      const store = await readProfiles();
      const names = Object.keys(store.profiles);
      if (!names.length) {
        say("not signed in; run kado login");
        return;
      }
      let active: string | undefined;
      let unusable: string | undefined;
      try {
        active = pickProfile(store)?.name;
      } catch (error) {
        unusable = (error as Error).message;
      }
      for (const name of names) {
        const session = store.profiles[name];
        const marks = [
          name === store.default ? "default" : "",
          name === active ? "in use" : "",
        ].filter(Boolean);
        let who = session.login;
        if (name === active) {
          who = await new UserClient(session)
            .call<{ login: string }>("GET", "/v1/me")
            .then((me) => me.login)
            .catch(() => `${session.login} (couldn't confirm)`);
        }
        say(
          `${name}${marks.length ? ` (${marks.join(", ")})` : ""}: ${session.url} as ${who} until ${session.expiresAt}`,
        );
      }
      if (unusable) say(`note: ${unusable}`);
    });

  addLogout(auth);
};

/** `kado worker setup` and friends. */
export const addWorkerCommands = (worker: Command) => {
  addWorkerSetupCommand(worker, {
    withProfile,
    runLoginFlow,
    serviceProgram,
    shellEnvEntries,
    persistWorkerEnvKeys,
  });

  withProfile(worker.command("requests"))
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
    const command = withProfile(worker.command(`${name} <requestId>`))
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
    .option(
      "--claude-login",
      "pass --claude-login to kado worker start when no model key is set",
    )
    .option(
      "--no-save-keys",
      "don't save shell model keys to ~/.kado/worker.env",
    )
    .action(async (opts: { claudeLogin?: boolean; saveKeys: boolean }) => {
      const s = new WorkerService();
      s.requireSupported();
      const existing = await readServiceInstallConfig();
      await persistWorkerEnvKeys(
        existing ? laptopKeyNames(existing) : LAPTOP_MODEL_KEYS,
        opts.saveKeys !== false,
      );
      const claudeLogin = opts.claudeLogin ?? Boolean(existing?.claudeLogin);
      const file = await s.write({
        program: serviceProgram({ claudeLogin }),
        home: homedir(),
        logDir: join(kadoHome(), "logs"),
        path: servicePath(),
      });
      s.start();
      say(`installed and started (${file})`);
    });
  service
    .command("clear-keys [keys...]")
    .description(
      "Remove saved model keys from ~/.kado/worker.env (or all saved keys when none are named)",
    )
    .action(async (keys: Array<string>) => {
      const removed = await removeWorkerEnvKeys(keys);
      say(
        removed.length
          ? `removed ${removed.join(", ")} from ${workerEnvPath()}`
          : `no matching keys in ${workerEnvPath()}`,
      );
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
 * Enrolled worker config, or pending join config before approval, for
 * `kado worker service install` so credentials and flags are preserved.
 */
export const readServiceInstallConfig = async (home?: string) =>
  (await readWorkerConfig(home).catch(() => undefined)) ??
  (await readPendingJoin(home).catch(() => undefined))?.config;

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

export const addGuideCommand = (program: Command) => {
  program
    .command("guide [topic]")
    .summary(`Read built-in guides (${GUIDE_TOPIC_IDS.join(", ")})`)
    .description(`Read built-in guides (${GUIDE_TOPIC_IDS.join(", ")})`)
    .action((topic?: string) => {
      say(renderGuide(topic));
    });
};

export const addUpdateCommand = (program: Command) => {
  program
    .command("update")
    .summary("Update the kado binary to the latest published release")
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
        runningVersion: CLI_VERSION,
        check: opts.check,
        wait: opts.wait,
        busy: runInProgress,
        restart: () => new WorkerService().restartIfRunning(),
        log: say,
      });
      if (outcome.kind === "latest") {
        say(`kado ${outcome.version} is the latest`);
      } else if (outcome.kind === "available") {
        const action = outcome.external
          ? `use ${WINGET_UPGRADE_COMMAND} for WinGet or download the new executable`
          : "run kado update";
        say(
          `kado ${outcome.to} is available (this is ${outcome.from}); ${action}`,
        );
      } else {
        say(
          `updated kado ${outcome.from} to ${outcome.to}${outcome.restarted ? "; the worker service restarted" : ""}`,
        );
      }
    });
};

export { CLI_VERSION };
