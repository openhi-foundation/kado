import { execFile } from "node:child_process";
import { join } from "node:path/posix";
import { promisify } from "node:util";
import { parseClaudeLogin } from "../credentials/claude";
import { launchAgent } from "../service/launchd";
import type { HostEnvProbe, HostPlatformAdapter } from "./types";
import { posixBase, serviceGuide, startHint } from "./posix-base";

/** Where Claude Code keeps a subscription login in the Keychain. */
export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

const keychain = async () =>
  (
    await promisify(execFile)(
      "security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
      { timeout: 60_000 },
    )
  ).stdout;

const containers: HostPlatformAdapter["containers"] = {
  sockets: (home) => [
    "/var/run/docker.sock",
    join(home, ".orbstack", "run", "docker.sock"),
    join(home, ".docker", "run", "docker.sock"),
  ],
  extraBinaries: (home) => [join(home, ".orbstack", "bin", "docker")],
  missingBinaryDetail: "no docker command and no Docker or OrbStack socket",
  runtimeHint:
    "install OrbStack (brew install --cask orbstack, https://orbstack.dev) or Docker Desktop (https://docs.docker.com/desktop/setup/install/mac-install/), start it, then run kado worker setup again",
  missingCliHint:
    "install the docker command (brew install docker), or put OrbStack's or Docker Desktop's on PATH, then run kado worker setup again",
  daemonStoppedHint: (runtime) =>
    `${runtime} is installed but its runtime didn't answer: start Docker Desktop or OrbStack, then run kado worker setup again`,
  nextStepHint: (pull) => startHint("Docker Desktop or OrbStack", pull),
  guideRuntimeSummary:
    "OrbStack (brew install --cask orbstack) or Docker Desktop",
};

export const macos = (probe: HostEnvProbe): HostPlatformAdapter => {
  const base = posixBase("darwin", probe);

  return {
    ...base,
    target: "macos",
    label: "macOS",
    releasePlatform: (arch = probe.arch ?? process.arch) =>
      arch === "arm64" || arch === "x64" ? `darwin-${arch}` : undefined,
    service: launchAgent,
    runtime: {
      ...base.runtime,
      async readClaudeLogin(deps) {
        const found = await (deps.keychain ?? keychain)().catch(
          () => undefined,
        );

        const login = found ? parseClaudeLogin(found.trim()) : undefined;

        return login ?? base.runtime.readClaudeLogin(deps);
      },
    },
    containers,
    guide: {
      ...serviceGuide,
      quickstartWorkerNote:
        "  Requires Docker Desktop or OrbStack (installs and starts a login service):",
    },
  };
};
