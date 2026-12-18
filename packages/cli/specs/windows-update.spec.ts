import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  activeVersion,
  parseInstaller,
  platformOf,
  update,
} from "../src/update";
import { moveStaged, switchWindows } from "../src/windows-update";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const file = "kado-1.2.0-windows-x64.exe";
const feed = [
  'KADO_VERSION="1.2.0"',
  `KADO_WINDOWS_X64_FILE="${file}"`,
  `KADO_WINDOWS_X64_SHA256="${sha("new")}"`,
].join("\r\n");

// On Windows the open executable denies the first move; elsewhere it does not.
const heldMoveWaits = process.platform === "win32" ? 1 : 0;

describe("Windows updates", () => {
  let dir: string;
  let root: string;
  let bin: string;
  let executable: string;
  let download: string;
  const options = () => ({
    platform: "windows-x64" as const,
    root,
    bin,
    executable,
    base: pathToFileURL(dir).href,
    busy: async () => false,
    versionOf: (path: string) => (path.endsWith("kado.exe") ? "1.2.0" : ""),
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kado windows "));
    root = join(dir, "root");
    bin = join(dir, "user bin");
    executable = join(bin, "kado.exe");
    const release = join(dir, "kado", "releases", "1.2.0");
    download = join(release, file);
    await mkdir(bin);
    await mkdir(join(root, "1.1.0"), { recursive: true });
    await mkdir(release, { recursive: true });
    await writeFile(join(dir, "kado", "install.sh"), feed);
    await writeFile(download, "new");
    await writeFile(join(root, "current.txt"), "1.1.0\r\n");
    await writeFile(join(root, "1.1.0", "KADO.sha256"), sha("old"));
    await writeFile(executable, "old");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts only exact Windows release names", () => {
    expect(platformOf("win32", "x64")).toBe("windows-x64");
    expect(platformOf("win32", "ia32")).toBeUndefined();
    expect(() => parseInstaller(feed.replace(file, "../kado.exe"))).toThrow(
      "malformed",
    );
  });

  it("switches a verified raw exe and checks for newer releases without modifying it", async () => {
    expect((await update({ ...options(), check: true })).kind).toBe(
      "available",
    );
    expect(await readFile(executable, "utf8")).toBe("old");
    expect(await update(options())).toEqual({
      kind: "updated",
      from: "1.1.0",
      to: "1.2.0",
      restarted: false,
    });
    expect(await readFile(executable, "utf8")).toBe("new");
    expect(await activeVersion(root, true)).toBe("1.2.0");
    expect((await update(options())).kind).toBe("latest");
    expect(existsSync(join(root, ".install.lock"))).toBe(false);
  });

  it("waits for Windows to let go of the executable it just ran", async () => {
    let held = 0;

    const release = () => {
      if (held) {
        closeSync(held);
        held = 0;
      }
    };

    let waits = 0;

    const outcome = await update({
      ...options(),
      versionOf: (path) => {
        // Windows refuses to move a folder while a file in it is open.
        held = openSync(path, "r");

        return options().versionOf(path);
      },
      sleep: async () => {
        waits += 1;
        release();
      },
    }).finally(release);

    expect(outcome.kind).toBe("updated");
    expect(await readFile(executable, "utf8")).toBe("new");
    expect(waits).toBe(heldMoveWaits);
  });

  it("fails a staged move at once when nothing is holding it", async () => {
    let waits = 0;

    await expect(
      moveStaged({
        from: join(dir, "missing"),
        to: join(dir, "moved"),
        sleep: async () => {
          waits += 1;
        },
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(waits).toBe(0);
  });

  // A folder that refuses new entries stands in for a held file off Windows.
  it.skipIf(process.platform === "win32")(
    "retries a denied staged move until it is let go, and gives up after twenty tries",
    async () => {
      const from = join(dir, "staged");
      const shut = join(dir, "shut");
      await mkdir(from);
      await mkdir(shut, { mode: 0o555 });
      let waits = 0;

      await expect(
        moveStaged({
          from,
          to: join(shut, "moved"),
          sleep: async () => {
            waits += 1;
          },
        }),
      ).rejects.toThrow(/EACCES/);
      expect(waits).toBe(19);

      await moveStaged({
        from,
        to: join(shut, "moved"),
        sleep: () => chmod(shut, 0o755),
      });
      expect(existsSync(join(shut, "moved"))).toBe(true);
    },
  );

  it("retries retired images on a later update, leaving checks and rollback files alone", async () => {
    const retired = await mkdtemp(join(bin, ".kado-update-"));
    const active = await mkdtemp(join(bin, ".kado-update-"));
    const unrelated = join(bin, ".kado-update-not-a-stage");
    await mkdir(unrelated);
    await writeFile(join(retired, "previous.exe"), "old");
    await writeFile(join(active, "rollback.exe"), "in use");
    await writeFile(join(unrelated, "previous.exe"), "unrelated");
    await writeFile(join(dir, "kado", "install.sh"), 'KADO_VERSION="1.1.0"');

    await update({ ...options(), check: true });
    expect(existsSync(join(retired, "previous.exe"))).toBe(true);
    expect((await update(options())).kind).toBe("latest");
    expect(existsSync(retired)).toBe(false);
    expect(existsSync(join(active, "rollback.exe"))).toBe(true);
    expect(existsSync(join(unrelated, "previous.exe"))).toBe(true);
  });

  it("keeps WinGet and portable binaries separate even with a managed install", async () => {
    const other = {
      ...options(),
      executable: join(dir, "WinGet", "kado.exe"),
      runningVersion: "1.0.0",
    };
    expect(await update({ ...other, check: true })).toMatchObject({
      external: true,
      from: "1.0.0",
    });
    await expect(update(other)).rejects.toThrow("winget upgrade");
    expect(await readFile(executable, "utf8")).toBe("old");
  });

  it("refuses busy workers, corrupt downloads, wrong versions and unrelated executables", async () => {
    await expect(
      update({ ...options(), busy: async () => true }),
    ).rejects.toThrow("in progress");
    await writeFile(download, "wrong");
    await expect(update(options())).rejects.toThrow("not the published");
    await writeFile(download, "new");
    await expect(
      update({ ...options(), versionOf: () => "0.0.0" }),
    ).rejects.toThrow("says it is");
    await writeFile(executable, "other");
    await expect(update(options())).rejects.toThrow("refusing to replace");
    expect(await readFile(executable, "utf8")).toBe("other");
    expect(await activeVersion(root, true)).toBe("1.1.0");
    expect(existsSync(join(root, ".install.lock"))).toBe(false);
  });

  it("releases the lock and keeps the real error when the staged download is still held", async () => {
    let held = 0;

    await expect(
      update({
        ...options(),
        versionOf: (path) => {
          held = openSync(path, "r");

          return "0.0.0";
        },
      }).finally(() => closeSync(held)),
    ).rejects.toThrow("says it is");
    expect(existsSync(join(root, ".install.lock"))).toBe(false);
    expect(await activeVersion(root, true)).toBe("1.1.0");
  });

  it("restores the previous executable if the version marker cannot be replaced", async () => {
    const next = join(root, "1.2.0", "bin");
    await mkdir(next, { recursive: true });
    await writeFile(join(next, "kado.exe"), "new");
    const marker = join(root, "current.txt");
    await rm(marker);
    await mkdir(marker);
    await expect(
      switchWindows({
        root,
        exe: executable,
        from: "1.1.0",
        version: "1.2.0",
        sha256: sha("new"),
        sleep: async () => undefined,
      }),
    ).rejects.toThrow();
    expect(await readFile(executable, "utf8")).toBe("old");
  });
});
