import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  CLAUDE_INSTALL_ROOT,
  claudeInstallStatus,
  ensureClaudeCode,
  resetClaudeInstallStatus,
} from "../src/claude-install";

afterEach(() => {
  resetClaudeInstallStatus();
  delete process.env.KADO_CLAUDE_BIN;
});

/** Whether the group or other write bit is set. */
const writable = (mode: number) =>
  [0o20, 0o2].some((bit) => Math.floor(mode / bit) % 2 === 1);

const fakeNpm =
  (counter: { n: number }) => async (args: ReadonlyArray<string>) => {
    counter.n++;
    expect(args).toContain("@anthropic-ai/claude-code@1.0.0");
    const bin = join(
      args[args.indexOf("--prefix") + 1],
      "node_modules",
      ".bin",
    );
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "claude"), "#!/bin/sh\n");
    await chmod(join(bin, "claude"), 0o775);
  };

/** Stands in for kado-claude-seal: copies, then drops group/other write. */
const fakeSeal = async (staging: string, prefix: string) => {
  await mkdir(join(prefix, ".."), { recursive: true });
  await cp(staging, prefix, { recursive: true });
  for (const path of [
    prefix,
    join(prefix, "node_modules"),
    join(prefix, "node_modules", ".bin"),
    join(prefix, "node_modules", ".bin", "claude"),
  ]) {
    // eslint-disable-next-line no-bitwise
    await chmod(path, ((await stat(path)).mode % 0o10000) & ~0o022);
  }
};

describe("ensureClaudeCode", () => {
  test("installs once and reuses it", async () => {
    const installRoot = await mkdtemp(join(tmpdir(), "kado-local-"));
    const counter = { n: 0 };
    const npm = fakeNpm(counter);
    const first = await ensureClaudeCode({
      version: "1.0.0",
      installRoot,
      npm,
      seal: fakeSeal,
    });
    expect(first.state).toBe("installed");
    expect(process.env.KADO_CLAUDE_BIN).toContain("1.0.0");
    await ensureClaudeCode({
      version: "1.0.0",
      installRoot,
      npm,
      seal: fakeSeal,
    });
    expect(counter.n).toBe(1);
  });

  test("reports a failed install instead of throwing", async () => {
    const installRoot = await mkdtemp(join(tmpdir(), "kado-local-"));
    const status = await ensureClaudeCode({
      version: "2.1.303",
      installRoot,
      npm: async () => {
        throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
      },
    });
    expect(status.state).toBe("failed");
    expect(status.detail).toContain("registry.npmjs.org");
    expect(claudeInstallStatus()?.state).toBe("failed");
    expect(process.env.KADO_CLAUDE_BIN).toBeUndefined();
  });

  test("installs off the tools mount, with no write bit for the agent", async () => {
    // The default path is on the container's own disk, never under /opt/kado.
    expect(CLAUDE_INSTALL_ROOT.startsWith("/opt/kado")).toBe(false);
    const installRoot = await mkdtemp(join(tmpdir(), "kado-local-"));
    await ensureClaudeCode({
      version: "1.0.0",
      installRoot,
      npm: fakeNpm({ n: 0 }),
      seal: fakeSeal,
    });
    const root = join(installRoot, "1.0.0");
    for (const path of [
      root,
      join(root, "node_modules"),
      join(root, "node_modules", ".bin", "claude"),
    ]) {
      expect(writable((await stat(path)).mode)).toBe(false);
    }
  });

  test("the image seals the install as root's, off the tools mount", async () => {
    const seal = await readFile(
      join(__dirname, "../../../infra/worker/kado-claude-seal"),
      "utf8",
    );
    expect(seal).toContain("root=/usr/local/lib/kado-claude");
    expect(seal).toContain("chown -R -h root:root");
    expect(seal).toContain("chmod -R go-w");
    const dockerfile = await readFile(
      join(__dirname, "../../../infra/worker/Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(
      "NOPASSWD: /usr/local/sbin/kado-own, /usr/local/sbin/kado-claude-seal",
    );
  });
});
