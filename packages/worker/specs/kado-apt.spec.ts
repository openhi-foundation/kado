import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

/** The image's `sudo apt-get` for the agent, with apt-get itself echoed. */
const kadoApt = async () => {
  const script = await readFile(
    join(__dirname, "..", "..", "..", "infra", "worker", "kado-apt"),
    "utf8",
  );
  const dir = await mkdtemp(join(tmpdir(), "kado-apt-"));
  const path = join(dir, "kado-apt");
  await writeFile(path, script.replaceAll("/usr/bin/apt-get", "echo apt-get"));
  return (...args: Array<string>) => {
    const run = spawnSync("sh", [path, ...args], { encoding: "utf8" });
    return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
  };
};

describe("the agent's apt-get", () => {
  it("takes the flags scripts pass, before or after the command", async () => {
    const apt = await kadoApt();
    expect(apt("-qq", "update").out).toBe("apt-get -qq update");
    expect(apt("-y", "install", "git").out).toBe(
      "apt-get install -y --no-install-recommends git",
    );
    expect(
      apt("-qq", "install", "-y", "--no-install-recommends", "jq", "curl").out,
    ).toBe("apt-get -qq install -y --no-install-recommends jq curl");
  });

  it("refuses anything that could run as root beyond installing a package", async () => {
    const apt = await kadoApt();
    for (const args of [
      ["-o", "APT::Update::Pre-Invoke::=sh", "update"],
      ["install", "--allow-unauthenticated", "git"],
      ["-c", "/tmp/apt.conf", "install", "git"],
      ["install", "./evil.deb"],
      ["install", "/tmp/evil"],
      ["remove", "git"],
      ["update", "git"],
      ["install"],
      ["install", "a b"],
    ]) {
      const run = apt(...args);
      expect([args, run.code, run.out]).toEqual([args, 2, ""]);
      expect(run.err).toStartWith("kado: ");
    }
  });
});
