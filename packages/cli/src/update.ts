import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DEFAULT_DIST_BASE } from "./hosted";

/**
 * `kado update`: the same steps as install.sh, for a kado install.sh put
 * here. The published install.sh is the feed: its `KADO_...="..."` lines
 * name the newest version and each platform's file and SHA-256. It is
 * read, never run.
 */
export const installRoot = (
  env: Record<string, string | undefined> = process.env,
) => env.KADO_ROOT ?? join(homedir(), ".openhi", "kado");

export type Platform =
  "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64";

export const platformOf = (
  os: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Platform | undefined => {
  const key = `${os}-${arch}`;
  return (
    {
      "darwin-arm64": "darwin-arm64",
      "darwin-x64": "darwin-x64",
      "linux-x64": "linux-x64",
      "linux-arm64": "linux-arm64",
    } as const
  )[key];
};

export interface Release {
  readonly version: string;
  readonly files: Partial<Record<Platform, { file: string; sha256: string }>>;
}

const VERSION = /^\d+\.\d+\.\d+$/;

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
  for (const platform of [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
  ] as const) {
    const name = platform.toUpperCase().replace("-", "_");
    const file = values.get(`KADO_${name}_FILE`) ?? "";
    const sha256 = values.get(`KADO_${name}_SHA256`) ?? "";
    if (!file && !sha256) continue;
    if (
      file !== `kado-${version}-${platform}.gz` ||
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
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((wake) => setTimeout(wake, ms)),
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

/** The version `current` points at, if install.sh installed this kado. */
export const activeVersion = async (
  root: string,
): Promise<string | undefined> => {
  try {
    const target = await readlink(join(root, "current"));
    return VERSION.test(target) ? target : undefined;
  } catch {
    return undefined;
  }
};

/** Point `current` at a version: a new link renamed over the old one. */
export const switchCurrent = async (root: string, version: string) => {
  const temp = join(root, `.current.${process.pid}`);
  await rm(temp, { force: true });
  await symlink(version, temp);
  await rename(temp, join(root, "current"));
};

export type UpdateOutcome =
  | { readonly kind: "latest"; readonly version: string }
  | { readonly kind: "available"; readonly from: string; readonly to: string }
  | {
      readonly kind: "updated";
      readonly from: string;
      readonly to: string;
      readonly restarted: boolean;
    };

export interface UpdateOptions {
  readonly root?: string;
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

export const update = async (
  options: UpdateOptions,
): Promise<UpdateOutcome> => {
  const root = options.root ?? installRoot();
  const configured =
    options.base ?? process.env.KADO_DIST_BASE ?? DEFAULT_DIST_BASE;
  const base = configured.replace(/\/+$/, "");
  const fetcher = options.fetcher ?? fetch;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise((wake) => setTimeout(wake, ms)));
  const log = options.log ?? (() => undefined);
  if (!/^https:\/\//.test(base) && !/^file:\/\//.test(base)) {
    throw new Error(
      "KADO_DIST_BASE must be an https:// address (or file:// for a local copy)",
    );
  }
  const from = await activeVersion(root);
  if (!from) {
    throw new Error(
      `kado update only updates a kado that install.sh installed (no ${join(root, "current")}); install with curl -fsSL ${base}/kado/install.sh | sh`,
    );
  }
  const platform = options.platform ?? platformOf();
  if (!platform) {
    throw new Error(
      `kado is not published for ${process.platform} ${process.arch}`,
    );
  }

  const get = async (url: string): Promise<Buffer> => {
    if (url.startsWith("file://")) return readFile(new URL(url));
    const response = await fetcher(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const release = parseInstaller(
    (await get(`${base}/kado/install.sh`)).toString("utf8"),
  );
  const order = compareVersions(release.version, from);
  if (order === 0) return { kind: "latest", version: from };
  if (order < 0) {
    throw new Error(
      `the published kado (${release.version}) is older than this one (${from}); not going back`,
    );
  }
  if (options.check) return { kind: "available", from, to: release.version };
  const entry = release.files[platform];
  if (!entry) {
    throw new Error(
      `kado ${release.version} was not published for ${platform}`,
    );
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

  const release_ = await takeInstallLock(root);
  const dest = join(root, release.version);
  let stage: string | undefined;
  try {
    if (await options.busy()) {
      throw new Error("a run started; try again when it finishes");
    }
    // Compared again under the lock: another update may have gone first.
    const now = (await activeVersion(root)) ?? from;
    if (compareVersions(release.version, now) <= 0) {
      return { kind: "latest", version: now };
    }
    const installed =
      (
        await readFile(join(dest, "KADO.sha256"), "utf8").catch(() => "")
      ).trim() === entry.sha256 && (await exists(join(dest, "bin", "kado")));
    if (!installed) {
      if (await exists(dest)) {
        throw new Error(
          `${dest} exists but is not this release: move it aside and try again`,
        );
      }
      stage = await mkdtemp(join(root, ".staging."));
      log(`downloading kado ${release.version}`);
      const body = await get(`${base}/kado/${release.version}/${entry.file}`);
      const got = createHash("sha256").update(body).digest("hex");
      if (got !== entry.sha256) {
        throw new Error(
          `the download is ${got}, not the published ${entry.sha256}; nothing changed`,
        );
      }
      await mkdir(join(stage, "tree", "bin"), { recursive: true });
      const binary = join(stage, "tree", "bin", "kado");
      await writeFile(binary, gunzipSync(body));
      await chmod(binary, 0o755);
      const said = (options.versionOf ?? runVersion)(binary);
      if (said !== release.version) {
        throw new Error(
          `the downloaded kado says it is "${said}", not ${release.version}; nothing changed`,
        );
      }
      await writeFile(join(stage, "tree", "KADO.sha256"), `${entry.sha256}\n`);
      await rename(join(stage, "tree"), dest);
    }
    await switchCurrent(root, release.version);
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    await release_();
  }
  const restarted = options.restart?.() ?? false;
  return { kind: "updated", from, to: release.version, restarted };
};
