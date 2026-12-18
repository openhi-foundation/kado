import { chmod, readlink, rename, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path/posix";
import { gunzipSync } from "node:zlib";
import { defaultAcceleratorLock } from "@kado/worker";
import { fileLogin } from "../credentials/claude";
import type { Runner } from "../service";
import { foregroundService as foreground } from "../service/foreground";
import { VERSION } from "./types";
import type {
  HostEnvProbe,
  HostPlatformAdapter,
  ServiceContext,
} from "./types";

export const foregroundService = foreground;

/** Enough for the drain window (KADO_DRAIN_MS, 100 s) and a little more. */
export const STOP_TIMEOUT_SECONDS = 120;

/** The PATH the service runs with: the launcher's folder, Homebrew's, the system's. */
export const servicePath = (home: string = homedir()) =>
  [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");

/** Point `current` at a version: a new link renamed over the old one. */
export const switchCurrent = async (root: string, version: string) => {
  const temp = join(root, `.current.${process.pid}`);
  await rm(temp, { force: true });
  await symlink(version, temp);
  await rename(temp, join(root, "current"));
};

export const readActiveVersion = async (read: Promise<string>) => {
  const target = await read.catch(() => undefined);

  return target && VERSION.test(target) ? target : undefined;
};

export const checkService = (result: ReturnType<Runner>, done: string) => {
  if (result.code !== 0) {
    throw new Error(result.output || `the service could not be ${done}`);
  }

  return done;
};

type Service = HostPlatformAdapter["service"];

export const uninstallService = async (
  service: Service,
  ctx: ServiceContext,
) => {
  if (service.running(ctx)) {
    service.stop(ctx);
  }

  await rm(ctx.file, { force: true });

  return `removed ${ctx.file}`;
};

const updater: HostPlatformAdapter["updater"] = {
  binaryName: "kado",
  extension: "gz",
  shouldRestartService: true,
  allowExternalCheck: false,
  isManaged: () => true,
  activeVersion: (root) => readActiveVersion(readlink(join(root, "current"))),
  unmanagedError: (root, base) =>
    new Error(
      `kado update only updates a kado that install.sh installed (no ${join(root, "current")}); install with curl -fsSL ${base}/kado/install.sh | sh`,
    ),
  prepareUpdate: () => Promise.resolve(),
  extractBinary: (body) => gunzipSync(body),
  finalizeBinary: (path) => chmod(path, 0o755),
  moveStagedTree: (from, to) => rename(from, to),
  activateRelease: ({ root, version }) => switchCurrent(root, version),
};

export const unicodeAllowed = (env: NodeJS.ProcessEnv) =>
  env.TERM !== "dumb" && (!env.KADO_ASCII || env.KADO_ASCII === "0");

export const foregroundGuide: HostPlatformAdapter["guide"] = {
  credentialStorageRows: () => [
    {
      label: "Foreground worker",
      value: "Set keys in the shell running kado worker start.",
    },
  ],
  quickstartWorkerNote: "  Start a Docker-compatible runtime before setup.",
  quickstartExtraVerifyLines: (ui) => [
    `    ${ui.cmd("kado worker start")} (keep this window open)`,
  ],
  claudeTokenHint: "export CLAUDE_CODE_OAUTH_TOKEN",
  claudeLoginScope: "on setup or start",
  workerHelpServiceLine: (ui) =>
    `  ${ui.cmd("kado worker start")}                 Run in the foreground`,
};

export const serviceGuide: HostPlatformAdapter["guide"] = {
  ...foregroundGuide,
  credentialStorageRows: (ui) => [
    {
      label: "Background service",
      value: "0600 ~/.kado/worker.env (setup asks before writing)",
    },
    {
      label: "Remove saved keys",
      value: ui.cmd("kado worker service clear-keys [KEY ...]"),
    },
  ],
  quickstartWorkerNote:
    "  Requires Docker Engine or Docker Desktop (installs and starts a login service):",
  quickstartExtraVerifyLines: () => [],
  claudeLoginScope: "on setup, service install, or start",
  workerHelpServiceLine: (ui) =>
    `  ${ui.cmd("kado worker service status|stop")}   Control the login service`,
};

export const startHint = (runtime: string, pull: boolean) =>
  `Start ${runtime} ${pull ? "(the worker detects it automatically and pulls the worker image)." : "and ensure your worker image is present locally (--no-pull is set)."}`;

export const posixBase = (
  os: NodeJS.Platform,
  probe: HostEnvProbe,
): Pick<
  HostPlatformAdapter,
  "os" | "isWindows" | "isPosix" | "isWsl" | "paths" | "runtime" | "updater"
> => ({
  os,
  isWindows: false,
  isPosix: true,
  isWsl: false,
  paths: {
    delimiter,
    executableName: (cmd) => cmd,
    normalizePathEntry: (entry) => entry,
    servicePath,
    workerLockPath: (lock) =>
      lock === true ? defaultAcceleratorLock(os, probe.env) : lock,
  },
  runtime: {
    readClaudeLogin: (deps) => fileLogin({ home: probe.home, ...deps }, join),
    forwardStopSignal: (child, signal) => {
      child.kill(signal);
    },
    detectUnicodeSupport(env) {
      if (!unicodeAllowed(env)) {
        return false;
      }

      const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find(Boolean);

      return locale
        ? /utf-?8/i.test(locale)
        : os === "darwin" ||
            [env.TERM_PROGRAM, env.WT_SESSION, env.KITTY_WINDOW_ID].some(
              Boolean,
            );
    },
  },
  updater,
});
