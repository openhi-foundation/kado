import type { ChildProcess } from "node:child_process";
import type { ClaudeLogin } from "../claude-login";
import type { Runner, ServiceSpec } from "../service";
import type { CliUi } from "../ui";
import type { switchWindows } from "../windows-update";

export const HOST_TARGETS = [
  "windows-powershell",
  "windows-wsl",
  "macos",
  "linux",
  "unix",
] as const;

export type HostTarget = (typeof HOST_TARGETS)[number];

export interface HostEnvProbe {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly uid?: number;
  readonly readProcVersion?: () => string | undefined;
  readonly hasSystemd?: () => boolean;
}

export interface HostOptions extends HostEnvProbe {
  readonly target?: HostTarget;
  readonly adapter?: HostPlatformAdapter;
  readonly os?: NodeJS.Platform;
}

/**
 * Legacy "linux" and { os: "linux" } select native Linux, even inside WSL.
 * Use { target } to pin an adapter or { platform: "linux" } to probe for WSL.
 * Non-platform target strings remain valid for existing callers.
 */
export type HostSelection =
  | NodeJS.Platform
  | Exclude<HostTarget, NodeJS.Platform>
  | HostOptions
  | HostPlatformAdapter;

export const RELEASE_TARGETS = [
  ["darwin-arm64", "macos"],
  ["darwin-x64", "macos"],
  ["linux-x64", "linux"],
  ["linux-arm64", "linux"],
  ["windows-x64", "windows-powershell"],
] as const satisfies ReadonlyArray<readonly [string, HostTarget]>;

export type ReleasePlatform = (typeof RELEASE_TARGETS)[number][0];

export const VERSION = /^\d+\.\d+\.\d+$/;

export interface ServiceContext {
  readonly run: Runner;
  readonly file: string;
  readonly uid: number;
}

export interface LoginDeps {
  readonly home?: string;
  readonly keychain?: () => Promise<string>;
  readonly readText?: (path: string) => Promise<string>;
}

type Activation = Parameters<typeof switchWindows>[0];

export interface HostPlatformAdapter {
  readonly target: HostTarget;
  readonly os: NodeJS.Platform;
  readonly label: string;
  readonly isWindows: boolean;
  readonly isWsl: boolean;
  readonly isPosix: boolean;
  releasePlatform(arch?: string): ReleasePlatform | undefined;
  readonly paths: {
    readonly delimiter: string;
    executableName(cmd: string): string;
    normalizePathEntry(entry: string): string;
    servicePath(home: string): string;
    workerLockPath(lock: true | string): string;
  };
  readonly containers: {
    sockets(home: string): string[];
    extraBinaries(home: string): string[];
    readonly missingBinaryDetail: string;
    readonly runtimeHint: string;
    readonly missingCliHint: string;
    daemonStoppedHint(runtime: string): string;
    nextStepHint(pull: boolean): string;
    readonly guideRuntimeSummary: string;
  };
  readonly service: {
    readonly supported: boolean;
    readonly unsupportedMessage: string;
    serviceFile(home: string, env: NodeJS.ProcessEnv): string;
    renderDefinition(spec: ServiceSpec): string;
    start(ctx: ServiceContext): string;
    stop(ctx: ServiceContext): string;
    restartIfRunning(ctx: ServiceContext): boolean;
    running(ctx: ServiceContext): boolean;
    status(ctx: ServiceContext): string;
    uninstall(ctx: ServiceContext): Promise<string>;
  };
  readonly updater: {
    readonly binaryName: string;
    isManaged(args: Pick<Activation, "exe"> & { executable: string }): boolean;
    activeVersion(root: string): Promise<string | undefined>;
    unmanagedError(root: string, base: string): Error;
    prepareUpdate(exe: string): Promise<void>;
    extractBinary(body: Buffer): Buffer;
    finalizeBinary(path: string): Promise<void>;
    moveStagedTree(
      from: string,
      to: string,
      sleep: Activation["sleep"],
    ): Promise<void>;
    activateRelease(args: Activation): Promise<void>;
    readonly shouldRestartService: boolean;
    readonly allowExternalCheck: boolean;
    readonly extension: string;
  };
  readonly runtime: {
    readClaudeLogin(deps: LoginDeps): Promise<ClaudeLogin | undefined>;
    forwardStopSignal(
      child: Pick<ChildProcess, "kill">,
      signal: NodeJS.Signals,
    ): void;
    detectUnicodeSupport(env: NodeJS.ProcessEnv): boolean;
  };
  readonly guide: {
    credentialStorageRows(ui: CliUi): Array<{ label: string; value: string }>;
    readonly quickstartInstallNote?: string;
    readonly quickstartWorkerNote: string;
    quickstartExtraVerifyLines(ui: CliUi): string[];
    readonly claudeTokenHint: string;
    readonly claudeLoginScope: string;
    workerHelpServiceLine(ui: CliUi): string;
  };
}
