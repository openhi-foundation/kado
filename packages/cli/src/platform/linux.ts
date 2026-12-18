import { join } from "node:path/posix";
import { systemdService } from "../service/systemd";
import { posixBase, serviceGuide, startHint } from "./posix-base";
import type { HostEnvProbe, HostPlatformAdapter } from "./types";

export const linux = (probe: HostEnvProbe): HostPlatformAdapter => ({
  ...posixBase("linux", probe),
  target: "linux",
  label: "Linux",
  releasePlatform: (arch = probe.arch ?? process.arch) =>
    arch === "arm64" || arch === "x64" ? `linux-${arch}` : undefined,
  service: systemdService,
  containers: {
    sockets: (home) => [
      "/var/run/docker.sock",
      join(home, ".docker", "desktop", "docker.sock"),
    ],
    extraBinaries: () => [],
    missingBinaryDetail: "no docker command and no Docker socket",
    runtimeHint:
      "install Docker Engine (https://docs.docker.com/engine/install/), add yourself to the docker group, then run kado worker setup again",
    missingCliHint:
      "install the docker command (your package manager's docker-ce-cli or docker.io), then run kado worker setup again",
    daemonStoppedHint: (runtime) =>
      `${runtime} is installed but its runtime didn't answer: start Docker Engine or Docker Desktop, then run kado worker setup again`,
    nextStepHint: (pull) => startHint("Docker Engine or Docker Desktop", pull),
    guideRuntimeSummary: "Docker Engine or Docker Desktop for Linux",
  },
  guide: serviceGuide,
});
