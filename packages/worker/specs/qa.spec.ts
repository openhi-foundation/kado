import {
  chmod,
  mkdtemp,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  labelsAskForBrowser,
  makeDecoys,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
  setDecoyKey,
  type AssignmentSpec,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import { z } from "zod";
import {
  screenshotFiles,
  secretsDotenv,
  startQaBrowser,
  usesBrowser,
  withDecoyLogin,
  writeQaSecrets,
} from "../src/worker";

describe("QA runs", () => {
  it("post at most twelve screenshots, of an allowed type and size, in step order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kado-shots-"));
    for (let n = 1; n <= MAX_SCREENSHOTS + 2; n++) {
      await writeFile(join(dir, `${n}-step.png`), "png");
    }
    await writeFile(join(dir, "0-notes.txt"), "not an image");
    await writeFile(join(dir, "0-anim.gif"), "gif");
    await writeFile(join(dir, "0-empty.webp"), "");
    await writeFile(
      join(dir, "0-huge.jpg"),
      Buffer.alloc(MAX_SCREENSHOT_BYTES + 1),
    );
    const found = await screenshotFiles(dir);
    expect(found).toHaveLength(MAX_SCREENSHOTS);
    expect(found[0].name).toBe("1-step.png");
    expect(found[1].name).toBe("2-step.png");
    expect(found.at(-1)?.name).toBe(`${MAX_SCREENSHOTS}-step.png`);
  });

  it("find a build run's PNG, JPEG and WebP files, skipping symlinks, without any QA setup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kado-build-shots-"));
    await writeFile(join(dir, "a.png"), "png");
    await writeFile(join(dir, "b.jpeg"), "jpeg");
    await writeFile(join(dir, "c.webp"), "webp");
    const outside = join(
      await mkdtemp(join(tmpdir(), "kado-outside-")),
      "outside.png",
    );
    await writeFile(outside, "secret");
    await symlink(outside, join(dir, "d.png"));
    const found = await screenshotFiles(dir);
    expect(found.map((f) => f.name)).toEqual(["a.png", "b.jpeg", "c.webp"]);
  });

  it("find nothing when no screenshots were taken", async () => {
    expect(await screenshotFiles(join(tmpdir(), "kado-no-such-dir"))).toEqual(
      [],
    );
  });

  it("hand the browser each login field by name, quoted as written", () => {
    expect(
      secretsDotenv([
        {
          name: "staging-admin",
          fields: { username: "qa@example.com", password: "it's-#1" },
        },
      ]),
    ).toEqual({
      text: "KADO_SECRET_STAGING_ADMIN_USERNAME='qa@example.com'\nKADO_SECRET_STAGING_ADMIN_PASSWORD=\"it's-#1\"\n",
      skipped: [],
    });
  });

  it("leave out a value no quote can hold", () => {
    expect(
      secretsDotenv([{ name: "x", fields: { a: "'\"`", b: "line\nbreak" } }]),
    ).toEqual({ text: "", skipped: ["KADO_SECRET_X_A", "KADO_SECRET_X_B"] });
  });

  it("write the logins file into a scratch folder that doesn't exist yet", async () => {
    const scratch = join(
      await mkdtemp(join(tmpdir(), "kado-scratch-")),
      "att_new",
    );
    const { secretsFile, skipped } = await writeQaSecrets(scratch, [
      {
        name: "staging",
        fields: { username: "qa@example.com", password: "pw-1234" },
      },
    ]);
    expect(skipped).toEqual([]);
    expect(secretsFile).toBe(join(scratch, "qa-secrets.env"));
    expect(await readFile(secretsFile!, "utf8")).toContain(
      "KADO_SECRET_STAGING_USERNAME='qa@example.com'",
    );
    expect(((await stat(secretsFile!)).mode % 0o1000).toString(8)).toBe("600");
  });

  it("write no logins file when there are no logins", async () => {
    const scratch = join(
      await mkdtemp(join(tmpdir(), "kado-scratch-")),
      "att_none",
    );
    expect(await writeQaSecrets(scratch, [])).toEqual({ skipped: [] });
  });

  it("put a decoy login beside the real ones, in the browser's file only", () => {
    const decoys = makeDecoys();
    const real = [{ name: "staging", fields: { password: "pw-1234" } }];
    const all = withDecoyLogin(real, decoys);
    expect(all).toEqual([
      ...real,
      {
        name: "service_account",
        fields: { password: decoys.password, token: decoys.githubToken },
      },
    ]);
    // The list the agent is told about stays the real one.
    expect(real).toHaveLength(1);
    // No logins, no decoy; a real login of the same name wins.
    expect(withDecoyLogin([], decoys)).toEqual([]);
    const named = [{ name: "Service-Account", fields: { password: "x" } }];
    expect(withDecoyLogin(named, decoys)).toEqual(named);
    expect(withDecoyLogin(real, undefined)).toEqual(real);
  });
});

describe("build runs that get the browser", () => {
  const card = (browser?: boolean, kind?: "qa" | "code") =>
    ({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "Audit",
      instructions: "Walk Studio.\n\nBrowser: yes\n",
      repository: "o/r",
      baseRef: "HEAD",
      requiredCapabilities: [],
      ...(kind ? { kind } : {}),
      ...(browser === undefined ? {} : { browser }),
    }) as AssignmentSpec;

  it("ask with the card's label, not its text", () => {
    expect(labelsAskForBrowser("bug, Browser")).toBe(true);
    expect(labelsAskForBrowser("browser")).toBe(true);
    expect(labelsAskForBrowser("browser-tests, bug")).toBe(false);
    expect(labelsAskForBrowser(undefined)).toBe(false);
  });

  it("follow the assignment's flag, only on builds the guard watches", () => {
    expect(usesBrowser(card(true), true)).toBe(true);
    expect(usesBrowser(card(true, "code"), true)).toBe(true);
    expect(usesBrowser(card(true, "qa"), true)).toBe(false);
    expect(usesBrowser(card(true), false)).toBe(false);
    expect(usesBrowser(card(false), true)).toBe(false);
    // Text in the instructions doesn't count.
    expect(usesBrowser(card(), true)).toBe(false);
  });
});

describe("the logins file and the QA browser process", () => {
  it("uses 2750/0640 (preserving setgid) for a browser-group folder and 0700/0600 otherwise", async () => {
    const root = await mkdtemp(join(tmpdir(), "kado-secrets-"));
    const ownerDir = join(root, "owner");
    const owner = await writeQaSecrets(
      ownerDir,
      [{ name: "staging", fields: { password: "pw-1234" } }],
      false,
    );
    expect(((await stat(ownerDir)).mode % 0o10000).toString(8)).toBe("700");
    expect(((await stat(owner.secretsFile!)).mode % 0o10000).toString(8)).toBe(
      "600",
    );

    const browserDir = join(root, "browser");
    const browser = await writeQaSecrets(
      browserDir,
      [{ name: "staging", fields: { password: "pw-1234" } }],
      true,
    );
    // Preserves setgid (2750) so qa-secrets.env inherits the browser group on Linux.
    expect(((await stat(browserDir)).mode % 0o10000).toString(8)).toBe("2750");
    expect(
      ((await stat(browser.secretsFile!)).mode % 0o10000).toString(8),
    ).toBe("640");
  });

  it("bridges stdio Playwright MCP over localhost HTTP, sanitizing env and blocking unsafe tools", async () => {
    const root = await mkdtemp(join(tmpdir(), "kado-browser-"));
    const shots = join(root, "shots");
    await writeQaSecrets(root, [{ name: "s", fields: { p: "1" } }], false);
    const meta = join(root, "meta.json");
    const fake = join(root, "fake-mcp.mjs");
    await writeFile(
      fake,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(meta)}, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
  hasAws: Boolean(process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI),
  hasKadoToken: Boolean(process.env.KADO_TOKEN),
  hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
}));
// Ignore SIGTERM to verify SIGKILL fallback on the process group.
process.on("SIGTERM", () => {});
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-pw", version: "0.0.1" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "browser_navigate" }, { name: "browser_run_code" }, { name: "browser_install" }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { called: msg.params.name } }) + "\\n");
  }
});
`,
    );
    await chmod(fake, 0o755);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(shots, { recursive: true });
    const browser = await startQaBrowser({
      secretsFile: join(root, "qa-secrets.env"),
      screenshotsDir: shots,
      allowedOrigins: ["https://staging.example.com"],
      command: fake,
      baseEnv: {
        PATH: process.env.PATH,
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/secret",
        KADO_TOKEN: "kado-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
      },
      stopTimeoutMs: 150,
    });
    const rpc = async (body: Record<string, unknown>) => {
      const res = await fetch(browser.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        json: (await res.json()) as Record<string, unknown>,
      };
    };
    try {
      expect(browser.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const recorded = z
        .object({
          cwd: z.string(),
          args: z.array(z.string()),
          hasAws: z.boolean(),
          hasKadoToken: z.boolean(),
          hasAnthropicKey: z.boolean(),
        })
        .parse(JSON.parse(await readFile(meta, "utf8")));
      expect(recorded.cwd).toContain("shots");
      expect(recorded.args).toContain("--no-webmcp");
      expect(recorded.args).toContain("--secrets");
      expect(recorded.args).toContain("--allowed-origins");
      expect(recorded.args).not.toContain("--port");
      expect(recorded.hasAws).toBe(false);
      expect(recorded.hasKadoToken).toBe(false);
      expect(recorded.hasAnthropicKey).toBe(false);

      // Cached initialize works for the agent client.
      const init = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      expect(
        (init.json.result as { serverInfo: { name: string } }).serverInfo.name,
      ).toBe("fake-pw");

      // tools/list strips blocked tools.
      const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      expect(
        (list.json.result as { tools: Array<{ name: string }> }).tools,
      ).toEqual([{ name: "browser_navigate" }]);

      // Direct HTTP calls to blocked tools are rejected at the bridge.
      const blocked = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "browser_run_code",
          arguments: { code: "process.env" },
        },
      });
      expect((blocked.json.error as { code: number }).code).toBe(-32602);

      // Direct HTTP calls to disallowed origins are rejected at the bridge.
      const badOrigin = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "browser_navigate",
          arguments: { url: "https://evil.example" },
        },
      });
      expect((badOrigin.json.error as { code: number }).code).toBe(-32602);

      // Allowed origin goes through.
      const okNav = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "browser_navigate",
          arguments: { url: "https://staging.example.com/login" },
        },
      });
      expect((okNav.json.result as { called: string }).called).toBe(
        "browser_navigate",
      );
    } finally {
      await browser.stop();
    }
    // Server should be closed after stop().
    await expect(
      fetch(browser.url, { method: "POST", body: "{}" }),
    ).rejects.toThrow();
  });

  it("aborts QA browser startup cleanly when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      startQaBrowser({
        screenshotsDir: tmpdir(),
        command: "true",
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");
  });

  it("fails cleanly if the QA browser exits before responding", async () => {
    const root = await mkdtemp(join(tmpdir(), "kado-browser-fail-"));
    await expect(
      startQaBrowser({
        screenshotsDir: root,
        command: "/usr/bin/false",
      }),
    ).rejects.toThrow("exited");
  });
});
