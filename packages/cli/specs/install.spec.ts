import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { platformOf, update } from "../src/update";

const RELEASE = resolve(__dirname, "..", "release");
const PLATFORM = platformOf()!;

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
  const dir = join(dist, "kado", version);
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
