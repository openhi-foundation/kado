import { join } from "node:path/posix";
import type { ServiceSpec } from "../service";
import type { HostPlatformAdapter, ServiceContext } from "../platform/types";
import {
  checkService,
  STOP_TIMEOUT_SECONDS,
  uninstallService,
} from "../platform/posix-base";

export const SERVICE_LABEL = "org.openhi.kado.worker";

const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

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

const launchctl = ({ run, uid }: ServiceContext, ...args: string[]) =>
  run("launchctl", [...args, `gui/${uid}/${SERVICE_LABEL}`]);

export const launchAgent: HostPlatformAdapter["service"] = {
  supported: true,
  unsupportedMessage: "",
  serviceFile: (home) =>
    join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
  renderDefinition: launchAgentPlist,
  start(ctx) {
    launchctl(ctx, "bootout");

    return checkService(
      ctx.run("launchctl", ["bootstrap", `gui/${ctx.uid}`, ctx.file]),
      "started",
    );
  },
  stop: (ctx) => checkService(launchctl(ctx, "bootout"), "stopped"),
  running: (ctx) => launchctl(ctx, "print").code === 0,
  restartIfRunning(ctx) {
    if (!this.running(ctx)) {
      return false;
    }

    checkService(launchctl(ctx, "kickstart", "-k"), "restarted");

    return true;
  },
  status(ctx) {
    const result = launchctl(ctx, "print");

    if (result.code !== 0) {
      return `not running (${ctx.file})`;
    }

    const state = /state = (\w+)/.exec(result.output)?.[1] ?? "loaded";
    const pid = /pid = (\d+)/.exec(result.output);

    return `${state}${pid ? ` (pid ${pid[1]})` : ""}; ${ctx.file}`;
  },
  uninstall(ctx) {
    return uninstallService(this, ctx);
  },
};
