import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { platformOf, update } from "../src/update";

const RELEASE = resolve(__dirname, "..", "release");
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const PUBLISH_SCRIPT = join(REPO_ROOT, "scripts", "publish-cli.sh");
const GITHUB_RELEASE_SCRIPT = join(REPO_ROOT, "scripts", "github-release.sh");
const PLATFORM = platformOf()!;

const FAKE_AWS_SCRIPT = [
  "#!/bin/sh",
  'printf "%s\\n" "$*" >> "$FAKE_AWS_LOG"',
  'if [ "$1" = "s3api" ] && [ "$2" = "head-object" ]; then',
  '  [ "${FAKE_AWS_HEAD_EXISTS:-0}" = "1" ] && exit 0',
  "  exit 1",
  "fi",
  'if [ "$1" = "cloudfront" ] && [ "$2" = "create-invalidation" ]; then',
  '  printf "I123\\tInProgress\\n"',
  "fi",
  "exit 0",
  "",
].join("\n");

/**
 * A fake release on disk, laid out as a dist host serves it: a "binary"
 * that is a shell script saying its version, gzipped, its SHA256SUMS, and
 * install.sh rendered for it.
 */
const fakeRelease = async (
  dist: string,
  version: string,
  options: { badSha?: boolean } = {},
) => {
  const dir = join(dist, "kado", "releases", version);
  await mkdir(dir, { recursive: true });
  const file = `kado-${version}-${PLATFORM}.gz`;
  const body = gzipSync(Buffer.from(`#!/bin/sh\necho ${version}\n`));
  await writeFile(join(dir, file), body);
  const sha = options.badSha
    ? "0".repeat(64)
    : createHash("sha256").update(body).digest("hex");
  const sums = join(dir, "SHA256SUMS");
  await writeFile(sums, `${sha}  ${file}\n`);
  const rendered = spawnSync(
    "sh",
    [join(RELEASE, "render.sh"), version, sums],
    {
      encoding: "utf8",
    },
  );
  expect(rendered.status).toBe(0);
  await writeFile(join(dist, "kado", "install.sh"), rendered.stdout);
  return { file: join(dir, file), installer: join(dist, "kado", "install.sh") };
};

const scratch = async () => {
  const root = await mkdtemp(join(tmpdir(), "kado-install-"));
  const home = join(root, "home");
  const dist = join(root, "dist");
  await mkdir(home, { recursive: true });
  const install = (installer: string, env: Record<string, string> = {}) =>
    spawnSync("sh", [installer], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: home,
        SHELL: "/bin/zsh",
        KADO_DIST_BASE: `file://${dist}`,
        ...env,
      },
    });
  const kadoRoot = join(home, ".openhi", "kado");
  return { root, home, dist, install, kadoRoot };
};

describe("install.sh", () => {
  it("refuses to run unrendered", async () => {
    const { install } = await scratch();
    const run = install(join(RELEASE, "install.sh"));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("never published");
  });

  it("installs from a local copy, links current and the launcher, and says how to add PATH", async () => {
    const { dist, home, install, kadoRoot } = await scratch();
    const { installer } = await fakeRelease(dist, "1.2.3");
    const run = install(installer);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("installed kado 1.2.3");
    expect(run.stdout).toContain(".zprofile");
    expect(run.stdout).toContain("# for this shell now");
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.2.3");
    const launched = spawnSync(
      join(home, ".local", "bin", "kado"),
      ["--version"],
      {
        encoding: "utf8",
      },
    );
    expect(launched.stdout.trim()).toBe("1.2.3");
    // No lock or staging left behind.
    expect(existsSync(join(kadoRoot, ".install.lock"))).toBe(false);
  });

  it("prints shell-specific PATH instructions for fish and PowerShell", async () => {
    const { dist, install } = await scratch();
    const { installer } = await fakeRelease(dist, "1.2.3");
    const fishRun = install(installer, { SHELL: "/opt/homebrew/bin/fish" });
    expect(fishRun.status).toBe(0);
    expect(fishRun.stdout).toContain("fish_add_path");

    const pwshRun = install(installer, { SHELL: "/usr/local/bin/pwsh" });
    expect(pwshRun.status).toBe(0);
    expect(pwshRun.stdout).toContain("$env:PATH");
    expect(pwshRun.stdout).toContain("$PROFILE");
  });

  it("re-runs without downloading", async () => {
    const { dist, install } = await scratch();
    const { installer, file } = await fakeRelease(dist, "1.2.3");
    expect(install(installer).status).toBe(0);
    await rm(file);
    const again = install(installer);
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain("downloading");
  });

  it("refuses a download whose SHA-256 doesn't match, and installs nothing", async () => {
    const { dist, install, kadoRoot } = await scratch();
    const { installer } = await fakeRelease(dist, "1.2.3", { badSha: true });
    const run = install(installer);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("not the published");
    expect(existsSync(join(kadoRoot, "1.2.3"))).toBe(false);
    expect(existsSync(join(kadoRoot, "current"))).toBe(false);
  });

  it("waits on another installer's lock, and never takes over a stale one", async () => {
    const { dist, install, kadoRoot } = await scratch();
    const { installer } = await fakeRelease(dist, "1.2.3");
    const lock = join(kadoRoot, ".install.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "pid"), `${process.pid}\n`);
    const busy = install(installer, { KADO_INSTALL_WAIT: "1" });
    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toContain("another kado installer");

    await writeFile(join(lock, "pid"), "999999\n");
    const stale = install(installer);
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("stopped while holding its lock");
    expect(existsSync(lock)).toBe(true);
  });

  it("won't replace someone else's kado command", async () => {
    const { dist, home, install } = await scratch();
    const { installer } = await fakeRelease(dist, "1.2.3");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(
      join(home, ".local", "bin", "kado"),
      "#!/bin/sh\necho mine\n",
    );
    const run = install(installer);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("is not kado's launcher");
  });

  it("switches current to a newer version and keeps the older one", async () => {
    const { dist, install, kadoRoot } = await scratch();
    expect(install((await fakeRelease(dist, "1.2.3")).installer).status).toBe(
      0,
    );
    expect(install((await fakeRelease(dist, "1.3.0")).installer).status).toBe(
      0,
    );
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.3.0");
    expect(existsSync(join(kadoRoot, "1.2.3", "bin", "kado"))).toBe(true);
  });
});

describe("kado update", () => {
  const installed = async () => {
    const s = await scratch();
    expect(
      s.install((await fakeRelease(s.dist, "1.2.3")).installer).status,
    ).toBe(0);
    return s;
  };

  it("does nothing when the published version is this one", async () => {
    const { dist, kadoRoot } = await installed();
    const outcome = await update({
      root: kadoRoot,
      base: `file://${dist}`,
      busy: async () => false,
    });
    expect(outcome).toEqual({ kind: "latest", version: "1.2.3" });
  });

  it("refuses --check when a newer release omits this platform", async () => {
    const { dist, kadoRoot } = await scratch();
    await mkdir(kadoRoot, { recursive: true });
    await symlink("1.2.3", join(kadoRoot, "current"));
    await mkdir(join(dist, "kado"), { recursive: true });
    await writeFile(join(dist, "kado", "install.sh"), 'KADO_VERSION="1.4.0"\n');
    await expect(
      update({
        root: kadoRoot,
        base: `file://${dist}`,
        busy: async () => false,
        check: true,
      }),
    ).rejects.toThrow(`kado 1.4.0 was not published for ${PLATFORM}`);
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.2.3");
  });

  it("downloads a newer version, checks it, switches current and restarts the service", async () => {
    const { dist, kadoRoot } = await installed();
    await fakeRelease(dist, "1.4.0");
    let restarted = false;
    const checked = await update({
      root: kadoRoot,
      base: `file://${dist}`,
      busy: async () => false,
      check: true,
    });
    expect(checked).toEqual({ kind: "available", from: "1.2.3", to: "1.4.0" });
    const outcome = await update({
      root: kadoRoot,
      base: `file://${dist}`,
      busy: async () => false,
      restart: () => (restarted = true),
    });
    expect(outcome).toEqual({
      kind: "updated",
      from: "1.2.3",
      to: "1.4.0",
      restarted: true,
    });
    expect(restarted).toBe(true);
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.4.0");
    expect(
      (await readFile(join(kadoRoot, "1.4.0", "KADO.sha256"), "utf8")).trim(),
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(kadoRoot, "1.2.3", "bin", "kado"))).toBe(true);
  });

  it("refuses while a run holds the worker, and changes nothing", async () => {
    const { dist, kadoRoot } = await installed();
    await fakeRelease(dist, "1.4.0");
    await expect(
      update({
        root: kadoRoot,
        base: `file://${dist}`,
        busy: async () => true,
      }),
    ).rejects.toThrow("a run is in progress");
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.2.3");
    expect(existsSync(join(kadoRoot, "1.4.0"))).toBe(false);
  });

  it("waits for the run to finish when asked", async () => {
    const { dist, kadoRoot } = await installed();
    await fakeRelease(dist, "1.4.0");
    let checks = 0;
    const outcome = await update({
      root: kadoRoot,
      base: `file://${dist}`,
      busy: async () => ++checks < 3,
      wait: true,
      sleep: async () => undefined,
    });
    expect(outcome.kind).toBe("updated");
  });

  it("refuses a bad checksum and an older published version", async () => {
    const { dist, kadoRoot } = await installed();
    await fakeRelease(dist, "1.4.0", { badSha: true });
    await expect(
      update({
        root: kadoRoot,
        base: `file://${dist}`,
        busy: async () => false,
      }),
    ).rejects.toThrow("not the published");
    expect(await readlink(join(kadoRoot, "current"))).toBe("1.2.3");

    await fakeRelease(dist, "1.0.0");
    await expect(
      update({
        root: kadoRoot,
        base: `file://${dist}`,
        busy: async () => false,
      }),
    ).rejects.toThrow("older");
  });

  it("refuses a kado install.sh didn't install", async () => {
    const { kadoRoot, dist } = await scratch();
    await expect(
      update({
        root: kadoRoot,
        base: `file://${dist}`,
        busy: async () => false,
      }),
    ).rejects.toThrow("only updates a kado that install.sh installed");
  });

  it("falls back to dist.openhi.org when no dist base is set", async () => {
    const { kadoRoot } = await scratch();
    const was = process.env.KADO_DIST_BASE;
    delete process.env.KADO_DIST_BASE;
    try {
      await expect(
        update({ root: kadoRoot, busy: async () => false }),
      ).rejects.toThrow("https://dist.openhi.org/kado/install.sh");
    } finally {
      if (was !== undefined) process.env.KADO_DIST_BASE = was;
    }
  });
});

const stageReleaseDir = async (dir: string, version: string) => {
  await mkdir(dir, { recursive: true });
  const file = `kado-${version}-${PLATFORM}.gz`;
  const body = gzipSync(Buffer.from(`#!/bin/sh\necho ${version}\n`));
  const sha = createHash("sha256").update(body).digest("hex");
  await writeFile(join(dir, file), body);
  const windows = `kado-${version}-windows-x64.exe`;
  const binary = Buffer.from("MZ fake Windows executable");
  const hash = createHash("sha256").update(binary).digest("hex");
  await writeFile(join(dir, windows), binary);
  const sums = join(dir, "SHA256SUMS");
  await writeFile(sums, `${sha}  ${file}\n${hash}  ${windows}\n`);
  const render = spawnSync(
    "sh",
    [join(RELEASE, "render.sh"), version, sums, dir],
    { encoding: "utf8" },
  );
  expect(render.status).toBe(0);
  await writeFile(join(dir, "install.sh"), render.stdout);
  return file;
};

describe("Windows release assets", () => {
  it("pins one executable in both installers and the WinGet manifest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kado-windows-"));
    try {
      await stageReleaseDir(dir, "1.2.3");
      const file = "kado-1.2.3-windows-x64.exe";
      const sha = createHash("sha256")
        .update(await readFile(join(dir, file)))
        .digest("hex");
      for (const name of [
        "install.sh",
        "install.ps1",
        "winget/OpenHI.Kado.installer.yaml",
      ]) {
        const asset = await readFile(join(dir, name), "utf8");
        expect(asset).toContain(file);
        expect(asset).toContain(sha);
        expect(asset).not.toMatch(/@[A-Z_0-9]+@/);
      }
      const sums = join(dir, "SHA256SUMS");
      await writeFile(sums, `${sha}  ${file}\n${sha}  ${file}\n`);
      const duplicate = spawnSync("sh", [
        join(RELEASE, "render.sh"),
        "1.2.3",
        sums,
        dir,
      ]);
      expect(duplicate.status).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const createPublishWorkspace = async (version: string) => {
  const root = await mkdtemp(join(tmpdir(), "kado-publish-"));
  const binDir = join(root, "bin");
  const scriptsDir = join(root, "scripts");
  await mkdir(binDir, { recursive: true });
  await mkdir(scriptsDir, { recursive: true });
  await copyFile(PUBLISH_SCRIPT, join(scriptsDir, "publish-cli.sh"));
  await copyFile(
    join(REPO_ROOT, "scripts", "check-windows-assets.sh"),
    join(scriptsDir, "check-windows-assets.sh"),
  );
  const awsBin = join(binDir, "aws");
  await writeFile(awsBin, FAKE_AWS_SCRIPT);
  await chmod(awsBin, 0o755);
  const gzFile = await stageReleaseDir(
    join(root, "dist", "cli", version),
    version,
  );
  return { root, gzFile };
};

const runPublishScript = async (
  workspaceRoot: string,
  versionArg: string,
  envOverrides: Record<string, string>,
) => {
  const logDir = await mkdtemp(join(workspaceRoot, "run-"));
  const logFile = join(logDir, "aws.log");
  await writeFile(logFile, "");
  const run = spawnSync(
    "sh",
    [join(workspaceRoot, "scripts", "publish-cli.sh"), versionArg],
    {
      encoding: "utf8",
      env: {
        PATH: `${join(workspaceRoot, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
        FAKE_AWS_LOG: logFile,
        ...envOverrides,
      },
    },
  );
  const awsLog = await readFile(logFile, "utf8");
  return { run, awsLog };
};

const findAwsCall = (awsLog: string, key: string, verb: string) =>
  awsLog
    .trim()
    .split("\n")
    .find((line) => line.includes(verb) && line.includes(key));

const firstChangelogVersion = async (): Promise<string> => {
  const text = await readFile(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  const match = /^## \[(\d+\.\d+\.\d+)\]/m.exec(text);
  return match?.[1] ?? "";
};

const runGithubReleaseDryRun = (
  version: string,
  releaseDir: string,
  distBase?: string,
): SpawnSyncReturns<string> => {
  const baseEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    DRY_RUN: "1",
    KADO_RELEASE_DIR: releaseDir,
  };
  const env =
    distBase === undefined ? baseEnv : { ...baseEnv, KADO_DIST_BASE: distBase };
  return spawnSync("sh", [GITHUB_RELEASE_SCRIPT, version], {
    encoding: "utf8",
    env,
  });
};

const expectDryRunNotes = (
  run: SpawnSyncReturns<string>,
  base: string,
  version: string,
) => {
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(run.status).toBe(0);
  expect(run.stdout).toContain(`\`${base}/kado/releases/${version}/\``);
  expect(run.stdout).toContain(
    `[SHA256SUMS](${base}/kado/releases/${version}/SHA256SUMS)`,
  );
  expect(run.stdout).toContain(`curl -fsSL ${base}/kado/install.sh | sh`);
};

describe.if(existsSync(PUBLISH_SCRIPT))("publish-cli.sh", () => {
  let root = "";
  let gzFile = "";
  let missingBucket: Awaited<ReturnType<typeof runPublishScript>>;
  let invalidVersion: Awaited<ReturnType<typeof runPublishScript>>;
  let alreadyPublished: Awaited<ReturnType<typeof runPublishScript>>;
  let publishedNoDistId: Awaited<ReturnType<typeof runPublishScript>>;
  let publishedWithDistId: Awaited<ReturnType<typeof runPublishScript>>;

  beforeAll(async () => {
    const workspace = await createPublishWorkspace("1.2.3");
    root = workspace.root;
    gzFile = workspace.gzFile;
    missingBucket = await runPublishScript(root, "1.2.3", {});
    invalidVersion = await runPublishScript(root, "v1.2.3", {
      KADO_DIST_BUCKET: "example-dist-bucket",
    });
    alreadyPublished = await runPublishScript(root, "1.2.3", {
      KADO_DIST_BUCKET: "example-dist-bucket",
      FAKE_AWS_HEAD_EXISTS: "1",
    });
    publishedNoDistId = await runPublishScript(root, "1.2.3", {
      KADO_DIST_BUCKET: "example-dist-bucket",
      KADO_DIST_DISTRIBUTION_ID: "",
    });
    publishedWithDistId = await runPublishScript(root, "1.2.3", {
      KADO_DIST_BUCKET: "example-dist-bucket",
      KADO_DIST_DISTRIBUTION_ID: "E123EXAMPLE",
    });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("exits 2 when KADO_DIST_BUCKET is unset", () => {
    expect(missingBucket.run.status).toBe(2);
    expect(missingBucket.run.stderr).toContain("KADO_DIST_BUCKET is required");
  });

  it("exits 2 when version is not X.Y.Z", () => {
    expect(invalidVersion.run.status).toBe(2);
    expect(invalidVersion.run.stderr).toContain("not X.Y.Z");
  });

  it("exits 3 when head-object reports SHA256SUMS already exists", () => {
    expect(alreadyPublished.run.status).toBe(3);
    expect(alreadyPublished.run.stderr).toContain(
      "kado/releases/1.2.3/SHA256SUMS is already published",
    );
    expect(
      findAwsCall(
        alreadyPublished.awsLog,
        "kado/releases/1.2.3/SHA256SUMS",
        "head-object",
      ),
    ).toBeDefined();
    expect(alreadyPublished.awsLog).not.toContain("put-object");
  });

  it("refuses a missing WinGet manifest before any uploads", async () => {
    const manifest = "winget/OpenHI.Kado.locale.en-US.yaml";
    await rm(join(root, "dist", "cli", "1.2.3", manifest));
    const { run, awsLog } = await runPublishScript(root, "1.2.3", {
      KADO_DIST_BUCKET: "example-dist-bucket",
    });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(`${manifest} is missing`);
    expect(awsLog).not.toContain("put-object");
  });

  it("publishes release objects with --if-none-match * and skips cloudfront when KADO_DIST_DISTRIBUTION_ID is empty", () => {
    const binaryPut = findAwsCall(
      publishedNoDistId.awsLog,
      `kado/releases/1.2.3/${gzFile}`,
      "put-object",
    );
    const sumsPut = findAwsCall(
      publishedNoDistId.awsLog,
      "kado/releases/1.2.3/SHA256SUMS",
      "put-object",
    );
    const installPut = findAwsCall(
      publishedNoDistId.awsLog,
      "kado/install.sh",
      "put-object",
    );
    expect(publishedNoDistId.run.status).toBe(0);
    expect(binaryPut).toContain(
      "s3api put-object --bucket example-dist-bucket",
    );
    expect(binaryPut).toContain("--if-none-match *");
    expect(sumsPut).toContain("s3api put-object --bucket example-dist-bucket");
    expect(sumsPut).toContain("--if-none-match *");
    expect(installPut).toContain(
      "s3api put-object --bucket example-dist-bucket",
    );
    expect(installPut).toContain("max-age=60");
    expect(installPut).not.toContain("--if-none-match");
    expect(publishedNoDistId.awsLog).not.toContain("cloudfront");
  });

  it("invalidates CloudFront when KADO_DIST_DISTRIBUTION_ID is set", () => {
    expect(publishedWithDistId.run.status).toBe(0);
    expect(publishedWithDistId.awsLog).toContain(
      "cloudfront create-invalidation --distribution-id E123EXAMPLE --paths /kado/install.sh /kado/install.ps1",
    );
  });

  it("publishes a raw immutable Windows executable and WinGet files before install.ps1", () => {
    const { awsLog } = publishedWithDistId;
    const put = (name: string) => findAwsCall(awsLog, name, "put-object");
    expect(put("kado-1.2.3-windows-x64.exe")).toContain(
      "--content-type application/octet-stream",
    );
    expect(put("winget/OpenHI.Kado.installer.yaml")).toContain(
      "--if-none-match *",
    );
    expect(put("kado/install.ps1")).toContain("max-age=60");
    expect(awsLog.indexOf("winget/OpenHI.Kado.installer.yaml")).toBeLessThan(
      awsLog.indexOf("kado/install.ps1"),
    );
  });
});

describe("github-release.sh (DRY_RUN=1)", () => {
  let root = "";
  let version = "";
  let unsetBaseRun: SpawnSyncReturns<string>;
  let originBaseRun: SpawnSyncReturns<string>;
  let legacyBaseRun: SpawnSyncReturns<string>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "kado-gh-release-"));
    version = await firstChangelogVersion();
    const releaseDir = join(root, "release");
    await stageReleaseDir(releaseDir, version);
    unsetBaseRun = runGithubReleaseDryRun(version, releaseDir);
    originBaseRun = runGithubReleaseDryRun(
      version,
      releaseDir,
      "https://mirror.example.com",
    );
    legacyBaseRun = runGithubReleaseDryRun(
      version,
      releaseDir,
      "https://mirror.example.com/kado",
    );
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("renders release links using https://dist.openhi.org when KADO_DIST_BASE is unset", () => {
    expectDryRunNotes(unsetBaseRun, "https://dist.openhi.org", version);
    expect(unsetBaseRun.stdout).toContain("OpenHI.Kado.installer.yaml");
    expect(unsetBaseRun.stdout).toContain(
      "Windows PowerShell 5.1 or PowerShell 7 or later",
    );
    expect(unsetBaseRun.stdout).toContain(
      "Invoke-RestMethod -UseBasicParsing https://dist.openhi.org/kado/install.ps1",
    );
  });

  it("renders release links when KADO_DIST_BASE is an origin root", () => {
    expectDryRunNotes(originBaseRun, "https://mirror.example.com", version);
  });

  it("renders release links without doubling /kado when KADO_DIST_BASE ends with /kado", () => {
    expectDryRunNotes(legacyBaseRun, "https://mirror.example.com", version);
  });

  it("refuses a PowerShell installer with a stale checksum", async () => {
    const dir = join(root, "release");
    await writeFile(join(dir, "install.ps1"), "stale installer");
    const run = runGithubReleaseDryRun(version, dir);
    expect(run.status).toBe(3);
    expect(run.stderr).toContain("install.ps1 does not pin");
  });
});
