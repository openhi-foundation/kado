import { join } from "node:path/posix";
import type { ServiceSpec } from "../service";
import type { HostPlatformAdapter, ServiceContext } from "../platform/types";
import {
  checkService,
  STOP_TIMEOUT_SECONDS,
  uninstallService,
} from "../platform/posix-base";

export const SYSTEMD_UNIT = "kado-worker.service";

const quoteUnit = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg)
    ? arg
    : `"${arg.replaceAll(/(["\\])/g, "\\$1")}"`;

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

const systemctl = ({ run }: ServiceContext, ...args: string[]) =>
  run("systemctl", ["--user", ...args]);

export const systemdServiceFile = (
  home: string,
  env: NodeJS.ProcessEnv,
  joinPath = join,
) =>
  joinPath(
    env.XDG_CONFIG_HOME ?? joinPath(home, ".config"),
    "systemd",
    "user",
    SYSTEMD_UNIT,
  );

export const systemdService: HostPlatformAdapter["service"] = {
  supported: true,
  unsupportedMessage: "",
  serviceFile: systemdServiceFile,
  renderDefinition: systemdUnit,
  start(ctx) {
    systemctl(ctx, "daemon-reload");

    return checkService(
      systemctl(ctx, "enable", "--now", SYSTEMD_UNIT),
      "started",
    );
  },
  stop: (ctx) =>
    checkService(systemctl(ctx, "disable", "--now", SYSTEMD_UNIT), "stopped"),
  running: (ctx) =>
    systemctl(ctx, "is-active", "--quiet", SYSTEMD_UNIT).code === 0,
  restartIfRunning(ctx) {
    if (!this.running(ctx)) {
      return false;
    }

    checkService(systemctl(ctx, "restart", SYSTEMD_UNIT), "restarted");

    return true;
  },
  status(ctx) {
    const result = systemctl(ctx, "status", "--no-pager", SYSTEMD_UNIT);

    return result.code === 0 ? result.output : `not running (${ctx.file})`;
  },
  async uninstall(ctx) {
    const result = await uninstallService(this, ctx);
    systemctl(ctx, "daemon-reload");

    return result;
  },
};
