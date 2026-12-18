import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { resolveHostAdapter } from "./platform/registry";
import type {
  HostOptions,
  HostSelection,
  ServiceContext,
  HostPlatformAdapter,
} from "./platform/types";
import {
  SERVICE_LABEL as label,
  launchAgentPlist as plist,
} from "./service/launchd";
import {
  SYSTEMD_UNIT as unit,
  systemdUnit as renderUnit,
  systemdServiceFile,
} from "./service/systemd";

export const SERVICE_LABEL = label;

export const SYSTEMD_UNIT = unit;

export const launchAgentPlist = plist;

export const systemdUnit = renderUnit;

export interface ServiceSpec {
  /** The command and its arguments: the launcher, then `worker start`. */
  readonly program: ReadonlyArray<string>;
  readonly home: string;
  readonly logDir: string;
  readonly path: string;
}

export const servicePath = (home: string = homedir(), host?: HostSelection) =>
  resolveHostAdapter(host).paths.servicePath(home);

// Historically, path queries return the systemd location on all non-Mac hosts.
const fileFor = (
  service: HostPlatformAdapter["service"],
  home: string,
  env: NodeJS.ProcessEnv,
) =>
  service.supported
    ? service.serviceFile(home, env)
    : systemdServiceFile(home, env, join);

export const serviceFile = (
  os?: HostSelection,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string => fileFor(resolveHostAdapter(os).service, home, env);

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
  private readonly service: HostPlatformAdapter["service"];
  public constructor(
    private readonly options: HostOptions & {
      readonly file?: string;
      readonly run?: Runner;
    } = {},
  ) {
    this.service = resolveHostAdapter(options).service;
  }
  public get file() {
    return (
      this.options.file ??
      fileFor(
        this.service,
        this.options.home ?? homedir(),
        this.options.env ?? process.env,
      )
    );
  }
  private get context(): ServiceContext {
    return {
      file: this.file,
      run: this.options.run ?? run,
      uid: this.options.uid ?? process.getuid?.() ?? 0,
    };
  }
  public supported() {
    return this.service.supported;
  }
  public requireSupported() {
    if (!this.supported()) {
      throw new Error(this.service.unsupportedMessage);
    }
  }
  public async write(spec: ServiceSpec): Promise<string> {
    this.requireSupported();
    await mkdir(spec.logDir, { recursive: true, mode: 0o700 });
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, this.service.renderDefinition(spec));

    return this.file;
  }
  public start() {
    this.requireSupported();

    return this.service.start(this.context);
  }
  public stop() {
    this.requireSupported();

    return this.service.stop(this.context);
  }
  public running() {
    return this.supported() && this.service.running(this.context);
  }
  public restartIfRunning() {
    return this.supported() && this.service.restartIfRunning(this.context);
  }
  public status() {
    this.requireSupported();

    return this.service.status(this.context);
  }
  public async uninstall() {
    this.requireSupported();

    return this.service.uninstall(this.context);
  }
}
