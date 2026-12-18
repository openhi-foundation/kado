import { detectHostTarget } from "./detect";
import { linux } from "./linux";
import { macos } from "./macos";
import { RELEASE_TARGETS } from "./types";
import type {
  HostEnvProbe,
  HostOptions,
  HostPlatformAdapter,
  HostSelection,
  HostTarget,
  ReleasePlatform,
} from "./types";
import { unix } from "./unix";
import { windowsPowerShell } from "./windows-powershell";
import { windowsWsl } from "./windows-wsl";

const factories = {
  "windows-powershell": windowsPowerShell,
  "windows-wsl": windowsWsl,
  macos,
  linux,
  unix,
} satisfies Record<HostTarget, (probe: HostEnvProbe) => HostPlatformAdapter>;

const isHostTarget = (name: string): name is keyof typeof factories =>
  Object.hasOwn(factories, name);

export const getHostAdapter = (
  target: HostTarget,
  probe: HostEnvProbe = {},
): HostPlatformAdapter => {
  if (!isHostTarget(target)) {
    throw new Error(`Unknown host target: ${String(target satisfies never)}`);
  }

  return factories[target](probe);
};

// Legacy os selects a native host. Only platform and automatic detection probe WSL.
const detectOptions = (host: HostOptions, probe: HostEnvProbe) =>
  host.platform === undefined && host.os === "linux"
    ? "linux"
    : detectHostTarget(probe);

const fromOptions = (host: HostOptions) => {
  const probe = {
    ...host,
    platform: host.platform ?? host.os,
  };

  return (
    host.adapter ??
    getHostAdapter(host.target ?? detectOptions(host, probe), probe)
  );
};

const isHostName = (
  host: string | HostOptions | HostPlatformAdapter,
): host is string => typeof host === "string";

export const resolveHostAdapter = (
  host: HostSelection = {},
): HostPlatformAdapter => {
  if (isHostName(host)) {
    // "linux" names the native factory; never treat a bare string as a probe.
    return isHostTarget(host)
      ? getHostAdapter(host)
      : fromOptions({ os: host });
  }

  return "paths" in host ? host : fromOptions(host);
};

const releaseHost = (platform: ReleasePlatform, options: HostOptions) => {
  const entry = RELEASE_TARGETS.find(([name]) => name === platform);

  if (!entry) {
    throw new Error(`Unknown release platform: ${platform}`);
  }

  return resolveHostAdapter({
    ...options,
    target:
      options.target ?? (options.platform === undefined ? entry[1] : undefined),
  });
};

const matchesHost = (
  adapter: HostPlatformAdapter,
  options: HostOptions,
  arch: string,
) =>
  (options.arch ?? arch) === arch &&
  (options.target ?? adapter.target) === adapter.target &&
  [options.os, options.platform].every(
    (os) => os === undefined || os === adapter.os,
  );

export const releaseAdapter = (
  platform: ReleasePlatform,
  options: HostOptions = {},
) => {
  const arch = platform.split("-")[1];
  const adapter = releaseHost(platform, { ...options, arch });

  if (
    !matchesHost(adapter, options, arch) ||
    adapter.releasePlatform() !== platform
  ) {
    throw new Error(
      `Release ${platform} is incompatible with ${adapter.label}`,
    );
  }

  return adapter;
};

/** Compatibility for the historical boolean windows argument. */
export const legacyHost = (windows?: boolean) =>
  windows === undefined
    ? resolveHostAdapter()
    : getHostAdapter(windows ? "windows-powershell" : "linux");
