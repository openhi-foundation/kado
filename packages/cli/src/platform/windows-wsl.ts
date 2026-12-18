import { DEFAULT_DIST_BASE } from "../hosted";
import { detectWslSystemd } from "./detect";
import { linux } from "./linux";
import { foregroundGuide, foregroundService, startHint } from "./posix-base";
import type { HostEnvProbe, HostPlatformAdapter } from "./types";

const integration =
  "Docker Desktop with WSL2 integration enabled for this distribution";

const hint = `Start ${integration}, then check /var/run/docker.sock and run kado worker check inside WSL.`;

const foreground =
  "Run kado worker start in the foreground in WSL, or set systemd=true under [boot] in /etc/wsl.conf and restart WSL.";

const quickstartInstallNote = `  Install the Linux CLI inside WSL:
    curl -fsSL ${DEFAULT_DIST_BASE}/kado/install.sh | sh`;

const wslGuide = (
  base: HostPlatformAdapter["guide"],
  systemd: boolean,
): HostPlatformAdapter["guide"] => {
  const guide = systemd ? base : foregroundGuide;

  return {
    ...guide,
    quickstartInstallNote,
    quickstartWorkerNote: [
      `  Use ${integration}.`,
      `  ${systemd ? "Setup installs a systemd user login service." : foreground}`,
    ].join("\n"),
    credentialStorageRows: (ui) => [
      ...guide.credentialStorageRows(ui),
      {
        label: "WSL",
        value: "Set keys inside this WSL distribution, not in PowerShell.",
      },
    ],
  };
};

export const windowsWsl = (probe: HostEnvProbe): HostPlatformAdapter => {
  const base = linux(probe);
  let service: HostPlatformAdapter["service"] | undefined;

  const resolveService = () => {
    service ??= detectWslSystemd(probe)
      ? base.service
      : foregroundService(foreground);

    return service;
  };

  return {
    ...base,
    target: "windows-wsl",
    label: "Windows (WSL2)",
    isWsl: true,
    get service() {
      return resolveService();
    },
    updater: {
      ...base.updater,
      get shouldRestartService() {
        return resolveService().supported;
      },
    },
    containers: {
      ...base.containers,
      sockets: () => ["/var/run/docker.sock"],
      missingBinaryDetail: "no docker command or /var/run/docker.sock in WSL",
      runtimeHint: hint,
      missingCliHint: hint,
      daemonStoppedHint: () => hint,
      nextStepHint: (pull) => startHint(integration, pull),
      guideRuntimeSummary: `${integration} (/var/run/docker.sock)`,
    },
    get guide() {
      return wslGuide(base.guide, resolveService().supported);
    },
  };
};
