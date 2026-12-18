import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { HostEnvProbe, HostTarget } from "./types";

const isWslKernel = (probe: HostEnvProbe): boolean => {
  try {
    const version = probe.readProcVersion
      ? probe.readProcVersion()
      : readFileSync("/proc/version", "utf8");

    return /microsoft|wsl/i.test(version ?? "");
  } catch {
    // Without readable kernel metadata there is no further evidence of WSL.
    return false;
  }
};

const detectLinuxTarget = (probe: HostEnvProbe): HostTarget => {
  const env = probe.env ?? process.env;

  return env.WSL_DISTRO_NAME || env.WSL_INTEROP || isWslKernel(probe)
    ? "windows-wsl"
    : "linux";
};

const nativeTargets = new Map<string, HostTarget>([
  ["win32", "windows-powershell"],
  ["darwin", "macos"],
  ["linux", "linux"],
]);

export const nativeTarget = (os: string): HostTarget =>
  nativeTargets.get(os) ?? "unix";

export const detectHostTarget = (probe: HostEnvProbe = {}): HostTarget => {
  const platform = probe.platform ?? process.platform;

  if (platform !== "linux") {
    return nativeTarget(platform);
  }

  return detectLinuxTarget(probe);
};

const probeUserManager = (env: HostEnvProbe["env"]) => {
  if (!existsSync("/run/systemd/system")) {
    return false;
  }

  const result = spawnSync("systemctl", ["--user", "show"], {
    env,
    shell: false,
    stdio: "ignore",
    timeout: 2_000,
    killSignal: "SIGKILL",
  });

  return !result.error && result.status === 0;
};

export const detectWslSystemd = (probe: HostEnvProbe = {}): boolean => {
  try {
    return probe.hasSystemd ? probe.hasSystemd() : probeUserManager(probe.env);
  } catch {
    // Only report systemd when the probe confirms it is running.
    return false;
  }
};
