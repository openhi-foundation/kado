import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertOwnerOnlyMode,
  writePrivateFile,
  writePrivateFileSync,
} from "@kado/worker";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { requireSession } from "../src/chat";
import { readWorkerEnv, writeWorkerEnv } from "../src/claude-login";
import { writeSession } from "../src/session";

// Windows names the permission check and says what it found.
const refused =
  process.platform === "win32"
    ? /owner-only.*: Expected only the current user to have access/
    : /readable by others/;

describe("private host files", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "kado's home [test] "));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("persists a private login for chat, including refreshed tokens", async () => {
    const session = {
      url: "https://kado.example.com",
      token: "first",
      login: "test",
      expiresAt: "2030-01-01T00:00:00Z",
    };
    const path = await writeSession(session, home);
    await assertOwnerOnlyMode(path);
    const updated = { ...session, token: "second" };
    await writeSession(updated, home);
    await assertOwnerOnlyMode(path);
    expect(await requireSession(home)).toEqual(updated);
    expect(await readdir(home)).toEqual(["profiles.json"]);
  });

  it("refuses a model key after access has been granted to others", async () => {
    const keys = { MODEL_KEY: "token-ñ$()" };
    const path = await writeWorkerEnv(keys, home);
    expect(await readWorkerEnv(["MODEL_KEY"], home)).toEqual(keys);
    if (process.platform === "win32") {
      // The well-known Everyone SID works regardless of Windows language.
      execFileSync("icacls.exe", [path, "/grant", "*S-1-1-0:R"]);
    } else {
      await chmod(path, 0o644);
    }
    await expect(readWorkerEnv(["MODEL_KEY"], home)).rejects.toThrow(refused);
    await writeWorkerEnv({ MODEL_KEY: "rotated" }, home);
    await assertOwnerOnlyMode(path);
  });

  it("never overwrites an existing key during exclusive creation", async () => {
    const path = join(home, "key");
    writePrivateFileSync(path, "original", { exclusive: true });
    expect(() =>
      writePrivateFileSync(path, "replacement", { exclusive: true }),
    ).toThrow(/EEXIST/);
    expect(await readFile(path, "utf8")).toBe("original");
    await assertOwnerOnlyMode(path);
    expect(await readdir(home)).toEqual(["key"]);
  });

  it("rejects the write promise when the parent is a file", async () => {
    const path = join(home, "key");
    await writePrivateFile(path, "original");
    await expect(
      writePrivateFile(join(path, "nested"), "value"),
    ).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("original");
  });
});
