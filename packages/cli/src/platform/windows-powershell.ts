import { readFile } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";
import { IMAGE_STATE_DIR } from "@kado/worker";
import { fileLogin } from "../credentials/claude";
import { WINGET_UPGRADE_COMMAND } from "../hosted";
import {
  moveStaged,
  sweepWindowsUpdates,
  switchWindows,
} from "../windows-update";
import {
  foregroundGuide,
  foregroundService,
  readActiveVersion,
  unicodeAllowed,
} from "./posix-base";
import type { HostEnvProbe, HostPlatformAdapter } from "./types";

const desktop = "Docker Desktop in Linux container mode";

const service = foregroundService(
  "Windows workers are foreground only. Run kado worker start in PowerShell.",
);

const updater: HostPlatformAdapter["updater"] = {
  binaryName: "kado.exe",
  extension: "exe",
  allowExternalCheck: true,
  shouldRestartService: false,
  isManaged: ({ exe, executable }) =>
    resolve(exe).toLowerCase() === resolve(executable).toLowerCase(),
  activeVersion: (root) =>
    readActiveVersion(
      readFile(join(root, "current.txt"), "utf8").then((text) => text.trim()),
    ),
  unmanagedError: () =>
    new Error(
      `This copy is not managed by install.ps1. For WinGet, run ${WINGET_UPGRADE_COMMAND}. Otherwise use the PowerShell installer.`,
    ),
  prepareUpdate: sweepWindowsUpdates,
  extractBinary: (body) => body,
  finalizeBinary: () => Promise.resolve(),
  moveStagedTree: (from, to, sleep) => moveStaged({ from, to, sleep }),
  activateRelease: switchWindows,
};

const paths: HostPlatformAdapter["paths"] = {
  delimiter: win32.delimiter,
  executableName: (cmd) => (win32.extname(cmd) ? cmd : `${cmd}.exe`),
  normalizePathEntry: (entry) => entry.replace(/^"(.*)"$/, "$1"),
  servicePath: (home) => win32.join(home, ".local", "bin"),
  workerLockPath(lock) {
    if (lock === true) {
      return `${IMAGE_STATE_DIR}/accelerator.lock`;
    }

    if (!posix.isAbsolute(lock) || lock.includes("\\")) {
      throw new Error(
        "--accelerator-lock needs an absolute Linux path inside the worker container",
      );
    }

    return lock;
  },
};

const containers: HostPlatformAdapter["containers"] = {
  sockets: () => [],
  extraBinaries: () => [],
  missingBinaryDetail: "docker.exe not found on PATH",
  runtimeHint:
    "install Docker Desktop for Windows (https://docs.docker.com/desktop/setup/install/windows-install/), choose Linux containers and reopen PowerShell. For a setup without WSL, use the Hyper-V backend on supported PCs.",
  missingCliHint: "Put docker.exe on PATH and reopen PowerShell.",
  daemonStoppedHint: () => `Start ${desktop}, then run kado worker check.`,
  nextStepHint: () => `Start ${desktop}.`,
  guideRuntimeSummary: `${desktop} (Hyper-V or Docker VMM without WSL)`,
};

const detectUnicodeSupport = (env: NodeJS.ProcessEnv) =>
  unicodeAllowed(env) &&
  [
    env.WT_SESSION,
    env.TERM_PROGRAM,
    env.ConEmuTask,
    env.TERM === "xterm-256color",
    env.TERM === "alacritty",
  ].some(Boolean);

export const windowsPowerShell = (
  probe: HostEnvProbe,
): HostPlatformAdapter => ({
  target: "windows-powershell",
  os: "win32",
  label: "Windows PowerShell",
  isWindows: true,
  isPosix: false,
  isWsl: false,
  releasePlatform: (arch = probe.arch ?? process.arch) =>
    arch === "x64" ? "windows-x64" : undefined,
  service,
  updater,
  paths,
  containers,
  runtime: {
    readClaudeLogin: (deps) => fileLogin({ home: probe.home, ...deps }),
    forwardStopSignal() {
      // Ctrl+C already reaches Docker. kill() would terminate the client before it forwards the signal.
    },
    detectUnicodeSupport,
  },
  guide: {
    ...foregroundGuide,
    credentialStorageRows: () => [
      {
        label: "PowerShell 5.1+",
        value: "Set keys in the shell running kado worker start.",
      },
    ],
    claudeTokenHint: "$env:CLAUDE_CODE_OAUTH_TOKEN",
    quickstartWorkerNote:
      "  Use Docker Desktop with Linux containers and Hyper-V or Docker VMM.",
  },
});
