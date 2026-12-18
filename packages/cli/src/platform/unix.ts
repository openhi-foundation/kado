import {
  foregroundGuide,
  foregroundService,
  posixBase,
  startHint,
} from "./posix-base";
import type { HostEnvProbe, HostPlatformAdapter } from "./types";

export const unix = (probe: HostEnvProbe): HostPlatformAdapter => {
  const base = posixBase(probe.platform ?? process.platform, probe);

  return {
    ...base,
    target: "unix",
    label: "Unix",
    releasePlatform: () => undefined,
    service: foregroundService(
      `No login service on ${base.os}. Run kado worker start in the foreground.`,
    ),
    updater: { ...base.updater, shouldRestartService: false },
    containers: {
      sockets: () => ["/var/run/docker.sock"],
      extraBinaries: () => [],
      missingBinaryDetail: "no docker command or Docker socket",
      runtimeHint:
        "Install a Docker-compatible runtime for Linux containers and put docker on PATH.",
      missingCliHint: "Install the docker command and put it on PATH.",
      daemonStoppedHint: (runtime) =>
        `Start the container runtime for ${runtime}, then run kado worker check.`,
      nextStepHint: (pull) => startHint("your container runtime", pull),
      guideRuntimeSummary: "A Docker-compatible runtime for Linux containers",
    },
    guide: foregroundGuide,
  };
};
