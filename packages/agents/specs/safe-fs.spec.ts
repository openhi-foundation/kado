import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  copyDirNoFollow,
  copyFileNoFollow,
  readFileNoFollow,
  writeFileNoFollow,
} from "../src";

const cleanupPaths: Array<string> = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "kado-safe-fs-")));
  cleanupPaths.push(dir);

  return dir;
};

afterEach(async () => {
  await Promise.all(
    cleanupPaths
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("readFileNoFollow", () => {
  it("reads real files, returns undefined when missing, and rejects symlinks", async () => {
    const base = await makeTempDir();
    const outside = await makeTempDir();
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "secret");

    await mkdir(join(base, "real"), { recursive: true });
    await writeFile(join(base, "real", "ok.txt"), "hello");
    await symlink(secret, join(base, "real", "link.txt"));
    await symlink(outside, join(base, "linked-dir"));

    expect(
      (await readFileNoFollow(base, join(base, "real", "ok.txt")))?.toString(
        "utf8",
      ),
    ).toBe("hello");
    expect(
      await readFileNoFollow(base, join(base, "real", "missing.txt")),
    ).toBeUndefined();
    await expect(
      readFileNoFollow(base, join(base, "real", "link.txt")),
    ).rejects.toThrow(/symbolic link/);
    await expect(
      readFileNoFollow(base, join(base, "linked-dir", "secret.txt")),
    ).rejects.toThrow(/symbolic link/);

    const escapedRoot = join(outside, "nested");
    await mkdir(escapedRoot, { recursive: true });
    await writeFile(join(outside, "top-secret.txt"), "top-secret");
    await symlink(escapedRoot, join(base, "linkdir"));
    await expect(
      readFileNoFollow(base, `${base}/linkdir/../top-secret.txt`),
    ).rejects.toThrow(/\.\./);
  });
});

describe("writeFileNoFollow", () => {
  it("replaces a target symlink without writing through it and rejects linked parents", async () => {
    const base = await makeTempDir();
    const outside = await makeTempDir();
    const protectedFile = join(outside, "protected.txt");
    await writeFile(protectedFile, "untouched");

    await mkdir(join(base, "dir"), { recursive: true });
    await symlink(protectedFile, join(base, "dir", "entry.txt"));

    await writeFileNoFollow(base, join(base, "dir", "entry.txt"), "updated");
    expect(await readFile(protectedFile, "utf8")).toBe("untouched");
    expect(await readFile(join(base, "dir", "entry.txt"), "utf8")).toBe(
      "updated",
    );

    await symlink(outside, join(base, "linked"));
    await expect(
      writeFileNoFollow(base, join(base, "linked", "x.txt"), "x"),
    ).rejects.toThrow(/symbolic link/);
    await expect(
      writeFileNoFollow(base, `${base}/linked/../escaped.txt`, "x"),
    ).rejects.toThrow(/\.\./);
  });
});

const stampPage = (buffer: Buffer, offset: number): void => {
  buffer[offset] = (offset / 4096) & 0xff;
  buffer[offset + 1] = 0x5a;
};

describe("copyFileNoFollow", () => {
  it("rejects symlinks on source or target paths", async () => {
    const root = await makeTempDir();
    const sourceBase = join(root, "src");
    const targetBase = join(root, "dst");
    const outside = join(root, "outside");
    await mkdir(sourceBase, { recursive: true });
    await mkdir(targetBase, { recursive: true });
    await mkdir(outside, { recursive: true });

    await writeFile(join(outside, "secret.txt"), "secret");
    await writeFile(join(sourceBase, "real.txt"), "data");
    await symlink(join(outside, "secret.txt"), join(sourceBase, "link.txt"));
    await symlink(outside, join(sourceBase, "linked-sub"));
    await symlink(
      join(outside, "secret.txt"),
      join(targetBase, "dst-link.txt"),
    );
    await symlink(outside, join(targetBase, "dst-linked-sub"));

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: join(sourceBase, "link.txt"),
        targetBase,
        target: join(targetBase, "out.txt"),
      }),
    ).rejects.toThrow(/symbolic link/);

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: join(sourceBase, "linked-sub", "secret.txt"),
        targetBase,
        target: join(targetBase, "out.txt"),
      }),
    ).rejects.toThrow(/symbolic link/);

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: join(sourceBase, "real.txt"),
        targetBase,
        target: join(targetBase, "dst-link.txt"),
      }),
    ).rejects.toThrow(/symbolic link/);

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: join(sourceBase, "real.txt"),
        targetBase,
        target: join(targetBase, "dst-linked-sub", "out.txt"),
      }),
    ).rejects.toThrow(/symbolic link/);

    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("secret");
  });

  it("rejects '..' traversal through symlinks and leaves no empty target dirs on invalid source", async () => {
    const root = await makeTempDir();
    const sourceBase = join(root, "src");
    const targetBase = join(root, "dst");
    const outside = join(root, "outside");
    const escapedSub = join(outside, "nested");
    await mkdir(sourceBase, { recursive: true });
    await mkdir(targetBase, { recursive: true });
    await mkdir(escapedSub, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(escapedSub, join(sourceBase, "linkdir"));

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: `${sourceBase}/linkdir/../secret.txt`,
        targetBase,
        target: join(targetBase, "never-created", "out.txt"),
      }),
    ).rejects.toThrow(/\.\./);

    await expect(
      copyFileNoFollow({
        sourceBase,
        source: join(sourceBase, "missing.txt"),
        targetBase,
        target: join(targetBase, "never-created", "out.txt"),
      }),
    ).rejects.toThrow(/ENOENT/);

    await expect(lstat(join(targetBase, "never-created"))).rejects.toThrow(
      /ENOENT/,
    );

    await expect(
      copyDirNoFollow({
        sourceBase,
        source: `${sourceBase}/linkdir/..`,
        targetBase,
        target: join(targetBase, "never-created-dir"),
      }),
    ).rejects.toThrow(/\.\./);
  });

  it("streams files larger than 16 MiB accurately", async () => {
    const root = await makeTempDir();
    const sourceBase = join(root, "src");
    const targetBase = join(root, "dst");
    await mkdir(sourceBase, { recursive: true });
    await mkdir(targetBase, { recursive: true });

    const size = 18 * 1024 * 1024;
    const payload = Buffer.alloc(size);

    for (let i = 0; i < size; i += 4096) {
      stampPage(payload, i);
    }
    payload[size - 1] = 0xa5;

    const source = join(sourceBase, "rollout.jsonl");
    const target = join(targetBase, "nested", "rollout.jsonl");
    await writeFile(source, payload);

    await copyFileNoFollow({ sourceBase, source, targetBase, target });

    const copied = await readFile(target);
    expect(copied.byteLength).toBe(size);
    expect(Buffer.compare(copied, payload)).toBe(0);
    expect((await lstat(target)).isFile()).toBe(true);
  });

  it("applies explicit fileMode/dirMode and preserves group access on existing files and dirs", async () => {
    const root = await makeTempDir();
    const sourceBase = join(root, "src");
    const targetBase = join(root, "dst");
    await mkdir(sourceBase, { recursive: true });
    await mkdir(targetBase, { recursive: true });

    const source = join(sourceBase, "session.jsonl");
    await writeFile(source, '{"ok":true}\n');
    await chmod(source, 0o600);

    const existingDir = join(targetBase, "existing");
    await mkdir(existingDir, { mode: 0o775 });
    await chmod(existingDir, 0o775);

    const existingFile = join(existingDir, "shared.jsonl");
    await writeFile(existingFile, "old");
    await chmod(existingFile, 0o664);

    const previousUmask = process.umask(0o022);
    try {
      await copyFileNoFollow({
        sourceBase,
        source,
        targetBase,
        target: existingFile,
        dirMode: 0o750,
      });
      expect((await stat(existingDir)).mode & 0o777).toBe(0o775);
      expect((await stat(existingFile)).mode & 0o777).toBe(0o664);

      const explicitTarget = join(
        targetBase,
        "fresh",
        "nested",
        "explicit.jsonl",
      );
      await copyFileNoFollow({
        sourceBase,
        source,
        targetBase,
        target: explicitTarget,
        fileMode: 0o660,
        dirMode: 0o770,
      });
      expect((await stat(join(targetBase, "fresh"))).mode & 0o777).toBe(0o770);
      expect(
        (await stat(join(targetBase, "fresh", "nested"))).mode & 0o777,
      ).toBe(0o770);
      expect((await stat(explicitTarget)).mode & 0o777).toBe(0o660);
    } finally {
      process.umask(previousUmask);
    }
  });
});

describe("copyDirNoFollow", () => {
  it("copies directory trees with explicit modes and rejects symlinks inside the tree", async () => {
    const root = await makeTempDir();
    const sourceBase = join(root, "src");
    const targetBase = join(root, "dst");
    const outside = join(root, "outside");
    await mkdir(join(sourceBase, "sessions", "2026"), { recursive: true });
    await mkdir(targetBase, { recursive: true });
    await mkdir(outside, { recursive: true });

    await writeFile(join(outside, "secret.txt"), "secret");
    await writeFile(join(sourceBase, "sessions", "root.txt"), "root");
    await writeFile(
      join(sourceBase, "sessions", "2026", "rollout.jsonl"),
      "line1\n",
    );

    const previousUmask = process.umask(0o022);
    try {
      await copyDirNoFollow({
        sourceBase,
        source: join(sourceBase, "sessions"),
        targetBase,
        target: join(targetBase, "copied"),
        fileMode: 0o660,
        dirMode: 0o770,
      });
    } finally {
      process.umask(previousUmask);
    }

    expect(await readFile(join(targetBase, "copied", "root.txt"), "utf8")).toBe(
      "root",
    );
    expect(
      await readFile(
        join(targetBase, "copied", "2026", "rollout.jsonl"),
        "utf8",
      ),
    ).toBe("line1\n");
    expect((await stat(join(targetBase, "copied"))).mode & 0o777).toBe(0o770);
    expect((await stat(join(targetBase, "copied", "2026"))).mode & 0o777).toBe(
      0o770,
    );
    expect(
      (await stat(join(targetBase, "copied", "2026", "rollout.jsonl"))).mode &
        0o777,
    ).toBe(0o660);

    await symlink(
      join(outside, "secret.txt"),
      join(sourceBase, "sessions", "2026", "bad.txt"),
    );
    await expect(
      copyDirNoFollow({
        sourceBase,
        source: join(sourceBase, "sessions"),
        targetBase,
        target: join(targetBase, "copied-bad"),
      }),
    ).rejects.toThrow(/symbolic link/);
  });
});
