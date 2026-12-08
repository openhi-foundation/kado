import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The worker as a login service, so it starts when the person logs in and
 * comes back if it stops: a LaunchAgent on macOS, a systemd user unit on
 * Linux. It runs the `kado` launcher, so an update takes effect on restart.
 */
export const SERVICE_LABEL = "org.openhi.kado.worker";
export const SYSTEMD_UNIT = "kado-worker.service";

/** Enough for the drain window (KADO_DRAIN_MS, 100 s) and a little more. */
const STOP_TIMEOUT_SECONDS = 120;

export interface ServiceSpec {
  /** The command and its arguments: the launcher, then `worker start`. */
  readonly program: ReadonlyArray<string>;
  readonly home: string;
  readonly logDir: string;
  readonly path: string;
}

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

const xml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const launchAgentPlist = (spec: ServiceSpec): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${SERVICE_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...spec.program.map((arg) => `    <string>${xml(arg)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${xml(spec.path)}</string>`,
    "    <key>HOME</key>",
    `    <string>${xml(spec.home)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ThrottleInterval</key>",
    "  <integer>30</integer>",
    "  <key>ExitTimeOut</key>",
    `  <integer>${STOP_TIMEOUT_SECONDS}</integer>`,
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>StandardOutPath</key>",
    `  <string>${xml(join(spec.logDir, "worker.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xml(join(spec.logDir, "worker.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

const quoteUnit = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\])/g, "\\$1")}"`;

export const systemdUnit = (spec: ServiceSpec): string =>
  [
    "[Unit]",
    "Description=Kado worker",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${spec.program.map(quoteUnit).join(" ")}`,
    `Environment=${quoteUnit(`PATH=${spec.path}`)}`,
    "Restart=always",
    "RestartSec=30",
    "KillSignal=SIGTERM",
    `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
    `StandardOutput=append:${join(spec.logDir, "worker.log")}`,
    `StandardError=append:${join(spec.logDir, "worker.err.log")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

/** Where the service file goes, for this platform. */
export const serviceFile = (
  os: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: Record<string, string | undefined> = process.env,
): string =>
  os === "darwin"
    ? join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`)
    : join(
        env.XDG_CONFIG_HOME ?? join(home, ".config"),
        "systemd",
        "user",
        SYSTEMD_UNIT,
      );

export type Runner = (
  command: string,
  args: ReadonlyArray<string>,
) => { code: number; output: string };

const run: Runner = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    code: result.status ?? 1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
};

/** Install, start, stop and remove the worker's login service. */
export class WorkerService {
  public constructor(
    private readonly options: {
      readonly os?: NodeJS.Platform;
      readonly home?: string;
      readonly file?: string;
      readonly run?: Runner;
      readonly uid?: number;
    } = {},
  ) {}

  private get os() {
    return this.options.os ?? process.platform;
  }

  public get file() {
    return this.options.file ?? serviceFile(this.os, this.options.home);
  }

  private get domain() {
    return `gui/${this.options.uid ?? process.getuid?.() ?? 0}`;
  }

  private exec(command: string, args: ReadonlyArray<string>) {
    return (this.options.run ?? run)(command, args);
  }

  public supported(): boolean {
    return this.os === "darwin" || this.os === "linux";
  }

  /** Write the service file; doesn't load it. Returns its path. */
  public async write(spec: ServiceSpec): Promise<string> {
    if (!this.supported()) {
      throw new Error(
        `no login service for ${this.os}; run kado worker start yourself`,
      );
    }
    await mkdir(spec.logDir, { recursive: true, mode: 0o700 });
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(
      this.file,
      this.os === "darwin" ? launchAgentPlist(spec) : systemdUnit(spec),
    );
    return this.file;
  }

  public start(): string {
    if (this.os === "darwin") {
      // Loading it again after a change: unload first, quietly.
      this.exec("launchctl", ["bootout", `${this.domain}/${SERVICE_LABEL}`]);
      return this.check(
        this.exec("launchctl", ["bootstrap", this.domain, this.file]),
        "started",
      );
    }
    this.exec("systemctl", ["--user", "daemon-reload"]);
    return this.check(
      this.exec("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]),
      "started",
    );
  }

  public stop(): string {
    if (this.os === "darwin") {
      return this.check(
        this.exec("launchctl", ["bootout", `${this.domain}/${SERVICE_LABEL}`]),
        "stopped",
      );
    }
    return this.check(
      this.exec("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]),
      "stopped",
    );
  }

  /** Restart it if it is running, after an update. */
  public restartIfRunning(): boolean {
    if (!this.running()) return false;
    if (this.os === "darwin") {
      this.exec("launchctl", [
        "kickstart",
        "-k",
        `${this.domain}/${SERVICE_LABEL}`,
      ]);
    } else {
      this.exec("systemctl", ["--user", "restart", SYSTEMD_UNIT]);
    }
    return true;
  }

  public running(): boolean {
    return this.os === "darwin"
      ? this.exec("launchctl", ["print", `${this.domain}/${SERVICE_LABEL}`])
          .code === 0
      : this.exec("systemctl", ["--user", "is-active", "--quiet", SYSTEMD_UNIT])
          .code === 0;
  }

  public status(): string {
    const result =
      this.os === "darwin"
        ? this.exec("launchctl", ["print", `${this.domain}/${SERVICE_LABEL}`])
        : this.exec("systemctl", [
            "--user",
            "status",
            "--no-pager",
            SYSTEMD_UNIT,
          ]);
    if (result.code !== 0) return `not running (${this.file})`;
    if (this.os !== "darwin") return result.output;
    const state = /state = (\w+)/.exec(result.output)?.[1] ?? "loaded";
    const pid = /pid = (\d+)/.exec(result.output)?.[1];
    return `${state}${pid ? ` (pid ${pid})` : ""}; ${this.file}`;
  }

  public async uninstall(): Promise<string> {
    if (this.running()) this.stop();
    await rm(this.file, { force: true });
    if (this.os === "linux") {
      this.exec("systemctl", ["--user", "daemon-reload"]);
    }
    return `removed ${this.file}`;
  }

  private check(result: { code: number; output: string }, done: string) {
    if (result.code !== 0) {
      throw new Error(result.output || `the service could not be ${done}`);
    }
    return done;
  }
}
