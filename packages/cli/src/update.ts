import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_DIST_BASE } from "./hosted";
import {
  getHostAdapter,
  legacyHost,
  releaseAdapter,
  resolveHostAdapter,
} from "./platform/registry";
import { switchCurrent as activateSymlink } from "./platform/posix-base";
import { RELEASE_TARGETS, VERSION } from "./platform/types";
import type {
  HostOptions,
  HostSelection,
  ReleasePlatform,
} from "./platform/types";

/**
 * Both installers share one feed. The published install.sh's `KADO_...="..."` lines
 * name the newest version and each platform's file and SHA-256. It is
 * read, never run.
 */
export const installRoot = (
  env: Record<string, string | undefined> = process.env,
) => env.KADO_ROOT ?? join(homedir(), ".openhi", "kado");

export type Platform = ReleasePlatform;
export const platformOf = (
  os?: HostSelection,
  arch?: string,
): Platform | undefined => resolveHostAdapter(os).releasePlatform(arch);

export interface Release {
  readonly version: string;
  readonly files: Partial<Record<Platform, { file: string; sha256: string }>>;
}

/** What a published install.sh names: the first of each `KADO_...="..."` line. */
export const parseInstaller = (text: string): Release => {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(KADO_[A-Z0-9_]+)="([^"$`\\]*)"\s*(#.*)?$/.exec(line);
    if (match && !values.has(match[1])) values.set(match[1], match[2]);
  }
  const version = values.get("KADO_VERSION") ?? "";
  if (!VERSION.test(version)) {
    throw new Error(
      `the published installer names no version (${version || "none"})`,
    );
  }
  const files: Release["files"] = {};
  for (const [platform, target] of RELEASE_TARGETS) {
    const extension = getHostAdapter(target).updater.extension;
    const name = platform.toUpperCase().replace("-", "_");
    const file = values.get(`KADO_${name}_FILE`) ?? "";
    const sha256 = values.get(`KADO_${name}_SHA256`) ?? "";
    if (!file && !sha256) continue;
    if (
      file !== `kado-${version}-${platform}.${extension}` ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) {
      throw new Error(
        `the published installer's ${platform} entry is malformed`,
      );
    }
    files[platform] = { file, sha256 };
  }
  return { version, files };
};

/** -1, 0 or 1, comparing X.Y.Z numerically. */
export const compareVersions = (a: string, b: string): number => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * install.sh's lock: a folder made atomically, its holder's pid inside.
 * One left by a process that stopped is a refusal, never taken over.
 */
export const takeInstallLock = async (
  root: string,
  waitMs = 120_000,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<() => Promise<void>> => {
  const lock = join(root, ".install.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = Number(
      (await readFile(join(lock, "pid"), "utf8").catch(() => "")).trim(),
    );
    if (holder && !alive(holder)) {
      throw new Error(
        `an earlier kado installer stopped while holding its lock (pid ${holder} no longer runs). Check that none is running, then remove ${lock} and try again`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `another kado installer has held ${lock} too long. If none is running, remove that folder and try again`,
      );
    }
    await sleep(200);
  }
  await writeFile(join(lock, "pid"), `${process.pid}\n`);
  return async () => {
    const holder = (
      await readFile(join(lock, "pid"), "utf8").catch(() => "")
    ).trim();
    if (holder !== String(process.pid)) return;
    await rm(join(lock, "pid"), { force: true });
    await rmdir(lock).catch(() => undefined);
  };
};

export const activeVersion = async (
  root: string,
  windows = false,
): Promise<string | undefined> =>
  legacyHost(windows).updater.activeVersion(root);
export const switchCurrent = activateSymlink;

export type UpdateOutcome =
  | { readonly kind: "latest"; readonly version: string }
  | {
      readonly kind: "available";
      readonly external?: boolean;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: "updated";
      readonly from: string;
      readonly to: string;
      readonly restarted: boolean;
    };

export interface UpdateOptions extends Omit<HostOptions, "platform"> {
  readonly root?: string;
  readonly bin?: string;
  readonly executable?: string;
  readonly runningVersion?: string;
  readonly base?: string;
  readonly fetcher?: typeof fetch;
  readonly platform?: Platform;
  /** Only say whether there is a newer one. */
  readonly check?: boolean;
  /** Whether a run is under way on this computer (the worker's journal). */
  readonly busy: () => Promise<boolean>;
  /** Wait for a run to finish instead of refusing. */
  readonly wait?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Restart the worker service if it runs; says whether it did. */
  readonly restart?: () => boolean;
  /** Run the new binary to ask its version; tests replace it. */
  readonly versionOf?: (binary: string) => string;
  readonly log?: (line: string) => void;
}

const runVersion = (binary: string) =>
  (spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout ?? "").trim();

const restartAfterUpdate = ({ restart, log }: UpdateOptions) => {
  try {
    return restart?.() ?? false;
  } catch (error) {
    const warning = `Warning: kado was updated, but the worker service restart failed: ${String(error)}`;

    if (log) {
      log(warning);
    } else {
      process.stderr.write(`${warning}\n`);
    }

    return false;
  }
};

export const update = async (
  options: UpdateOptions,
): Promise<UpdateOutcome> => {
  const root = options.root ?? installRoot();

  const configured =
    options.base ?? process.env.KADO_DIST_BASE ?? DEFAULT_DIST_BASE;

  const base = configured.replace(/\/+$/, "");
  const fetcher = options.fetcher ?? fetch;
  const sleep = options.sleep ?? delay;
  const log = options.log ?? (() => undefined);

  if (!base.startsWith("https://") && !base.startsWith("file://")) {
    throw new Error(
      "KADO_DIST_BASE must be an https:// address (or file:// for a local copy)",
    );
  }

  const { platform: requested, ...host } = options;

  const adapter = requested
    ? releaseAdapter(requested, host)
    : resolveHostAdapter(host);

  const platform = adapter.releasePlatform();
  const { updater } = adapter;

  const exe = resolve(
    options.bin ?? process.env.KADO_BIN ?? join(homedir(), ".local", "bin"),
    updater.binaryName,
  );

  const managed = updater.isManaged({
    exe,
    executable: options.executable ?? process.execPath,
  });

  const installedVersion = managed
    ? await updater.activeVersion(root)
    : undefined;

  const from =
    installedVersion ??
    (updater.allowExternalCheck && options.check
      ? options.runningVersion
      : undefined);

  if (!from) {
    throw updater.unmanagedError(root, base);
  }

  if (!platform) {
    throw new Error(
      `kado is not published for ${adapter.os} ${options.arch ?? process.arch}`,
    );
  }

  const get = async (url: string): Promise<Buffer> => {
    if (url.startsWith("file://")) {
      return readFile(new URL(url));
    }

    const response = await fetcher(url);

    if (!response.ok) {
      throw new Error(`${url} answered ${response.status}`);
    }

    return Buffer.from(await response.arrayBuffer());
  };

  const release = parseInstaller(
    (await get(`${base}/kado/install.sh`)).toString("utf8"),
  );

  if (!options.check) {
    await updater.prepareUpdate(exe);
  }

  const order = compareVersions(release.version, from);

  if (order === 0) {
    return { kind: "latest", version: from };
  }

  if (order < 0) {
    throw new Error(
      `the published kado (${release.version}) is older than this one (${from}); not going back`,
    );
  }

  const entry = release.files[platform];

  if (!entry) {
    throw new Error(
      `kado ${release.version} was not published for ${platform}`,
    );
  }

  if (options.check) {
    const available = { kind: "available", from, to: release.version } as const;

    return installedVersion ? available : { ...available, external: true };
  }

  // Never while a run is under way: the restart would interrupt it.
  while (await options.busy()) {
    if (!options.wait) {
      throw new Error(
        "a run is in progress on this computer; try again when it finishes, or pass --wait",
      );
    }

    log("waiting for the run in progress to finish");
    await sleep(15_000);
  }

  const unlock = await takeInstallLock(root);
  const dest = join(root, release.version);
  let stage: string | undefined;

  try {
    if (await options.busy()) {
      throw new Error("a run started; try again when it finishes");
    }

    // Compared again under the lock: another update may have gone first.
    const now = await updater.activeVersion(root);

    if (!now) {
      throw new Error("installation changed while waiting for the lock");
    }

    if (compareVersions(release.version, now) <= 0) {
      return { kind: "latest", version: now };
    }

    const { binaryName } = updater;

    const installed =
      (
        await readFile(join(dest, "KADO.sha256"), "utf8").catch(() => "")
      ).trim() === entry.sha256 &&
      (await exists(join(dest, "bin", binaryName)));

    if (!installed) {
      if (await exists(dest)) {
        throw new Error(
          `${dest} exists but is not this release: move it aside and try again`,
        );
      }

      stage = await mkdtemp(join(root, ".staging."));
      log(`downloading kado ${release.version}`);

      const body = await get(
        `${base}/kado/releases/${release.version}/${entry.file}`,
      );

      const got = createHash("sha256").update(body).digest("hex");

      if (got !== entry.sha256) {
        throw new Error(
          `the download is ${got}, not the published ${entry.sha256}; nothing changed`,
        );
      }

      await mkdir(join(stage, "tree", "bin"), { recursive: true });
      const binary = join(stage, "tree", "bin", binaryName);
      await writeFile(binary, updater.extractBinary(body));
      await updater.finalizeBinary(binary);
      const said = (options.versionOf ?? runVersion)(binary);

      if (said !== release.version) {
        throw new Error(
          `the downloaded kado says it is "${said}", not ${release.version}; nothing changed`,
        );
      }

      await writeFile(join(stage, "tree", "KADO.sha256"), `${entry.sha256}\n`);
      const tree = join(stage, "tree");
      await updater.moveStagedTree(tree, dest, sleep);
    }

    await updater.activateRelease({
      root,
      exe,
      from: now,
      version: release.version,
      sha256: entry.sha256,
      sleep,
    });
  } finally {
    // The lock goes first: Windows can still hold the executable just run,
    // and a stage that cannot be removed yet must not strand the lock or
    // replace the error that brought us here.
    await unlock();

    if (stage) {
      await rm(stage, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 150,
      }).catch(() => log(`could not remove ${stage}; delete it later`));
    }
  }

  const restarted = updater.shouldRestartService && restartAfterUpdate(options);

  return { kind: "updated", from, to: release.version, restarted };
};
