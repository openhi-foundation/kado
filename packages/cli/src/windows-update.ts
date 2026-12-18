import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Dirent } from "node:fs";
import {
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

const fileHash = async (path: string) => {
  const hash = createHash("sha256");

  for await (const chunk of createReadStream(path)) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error(`Expected binary data from ${path}`);
    }

    hash.update(chunk);
  }

  return hash.digest("hex");
};

type StagedMove = {
  readonly from: string;
  readonly to: string;
  readonly sleep: (ms: number) => Promise<void>;
};

/** What a rename fails with while something still holds the file. */
const HELD = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Move a staged release into place, or the running executable aside.
 * Windows or antivirus can hold an executable for a moment after it ran,
 * which denies moving it or its folder. Any other failure is final at once.
 */
export const moveStaged = (move: StagedMove, tries = 20): Promise<void> =>
  rename(move.from, move.to).catch(async (error: unknown) => {
    const held =
      error instanceof Error && "code" in error && HELD.has(String(error.code));

    if (tries <= 1 || !held) {
      throw error;
    }

    await move.sleep(250);

    return moveStaged(move, tries - 1);
  });

type WindowsSwitch = {
  root: string;
  exe: string;
  from: string;
  version: string;
  sha256: string;
  sleep: (ms: number) => Promise<void>;
};

// Only a committed switch retires its backup as previous.exe. Never recurse
// into a staging directory or touch a pending replacement or rollback copy.
const removeRetiredImage = async (bin: string, entry: Dirent) => {
  if (
    !entry.isDirectory() ||
    !/^\.kado-update-[a-zA-Z0-9]{6}$/.test(entry.name)
  ) {
    return;
  }

  const stage = join(bin, entry.name);

  try {
    await unlink(join(stage, "previous.exe"));
    await rmdir(stage);
  } catch {
    // A worker may still hold the retired image. Retry on the next update.
  }
};

export const sweepWindowsUpdates = async (exe: string) => {
  const bin = dirname(exe);
  const entries = await readdir(bin, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    await removeRetiredImage(bin, entry);
  }
};

const activate = async (
  install: WindowsSwitch,
  stage: string,
  marker: string,
) => {
  const { exe, root } = install;
  const previous = join(stage, "rollback.exe");

  await moveStaged({ from: exe, to: previous, sleep: install.sleep });

  try {
    await rename(join(stage, "next.exe"), exe);
    await rename(marker, join(root, "current.txt"));
  } catch (error) {
    await rename(previous, exe);
    throw error;
  }

  // Windows allows the running updater to rename its image but can deny deletion.
  try {
    await unlink(previous);
  } catch {
    await rename(previous, join(stage, "previous.exe")).catch(() => undefined);
  }
};

// Windows locks a running executable against overwrite. Stage alongside it
// (KADO_BIN may be on another volume), move it aside, and restore it if
// either the replacement or the version marker cannot be committed.
export const switchWindows = async (install: WindowsSwitch) => {
  const { root, exe, from, version, sha256 } = install;
  const expected = (
    await readFile(join(root, from, "KADO.sha256"), "utf8")
  ).trim();

  if ((await fileHash(exe)) !== expected) {
    throw new Error(
      `${exe} does not match the installed release; refusing to replace it`,
    );
  }

  const stage = await mkdtemp(join(dirname(exe), ".kado-update-"));
  const next = join(stage, "next.exe");
  const marker = join(root, `.current.${randomUUID()}`);

  try {
    await copyFile(join(root, version, "bin", "kado.exe"), next);

    if ((await fileHash(next)) !== sha256) {
      throw new Error(
        "the staged executable does not match the published checksum",
      );
    }

    await writeFile(marker, `${version}\n`, { flag: "wx" });
    await activate(install, stage, marker);
  } finally {
    await rm(marker, { force: true });
    await rm(next, { force: true });
    await rmdir(stage).catch(() => undefined);
  }
};
