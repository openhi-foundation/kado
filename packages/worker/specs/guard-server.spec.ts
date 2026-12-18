import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { forContainer, forContainerUrl } from "../src/container";
import { runGuard } from "../src/guard";
import {
  CENTRAL_HOOK_SHIM_FILE,
  GuardServer,
  MAX_BODY_BYTES,
  OPENCODE_PLUGIN_DIR,
  OPENCODE_PLUGIN_ENTRY,
  writeCentralHookShims,
} from "../src/guard-server";
import { HookEngine } from "../src/hook-engine";

const tempDirs: string[] = [];
const servers: GuardServer[] = [];

const makeTemp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "kado-guard-server-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const s of servers.splice(0, servers.length)) {
    await s.close();
  }
  for (const d of tempDirs.splice(0, tempDirs.length)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("forContainerUrl", () => {
  it("rewrites loopback hosts to host.docker.internal and preserves external hosts", () => {
    expect(forContainerUrl("http://127.0.0.1:4321/abc")).toBe(
      "http://host.docker.internal:4321/abc",
    );
    expect(forContainerUrl("http://localhost:8080/v1")).toBe(
      "http://host.docker.internal:8080/v1",
    );
    expect(forContainerUrl("http://[::1]:9000")).toBe(
      "http://host.docker.internal:9000",
    );
    expect(forContainerUrl("http://0.0.0.0:3000/hook")).toBe(
      "http://host.docker.internal:3000/hook",
    );
    expect(forContainerUrl("https://gpu.example.com/v1")).toBe(
      "https://gpu.example.com/v1",
    );
    expect(
      forContainer({ baseUrl: "http://127.0.0.1:11434/v1", model: "q" })
        .baseUrl,
    ).toBe(forContainerUrl("http://127.0.0.1:11434/v1"));
  });
});

describe("GuardServer host binding", () => {
  it("binds 0.0.0.0 when configured while keeping url getter on 127.0.0.1", async () => {
    const server = new GuardServer(undefined, { host: "0.0.0.0" });
    servers.push(server);
    await server.start();

    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const guard = runGuard({ kind: "code", denied: [] });
    const grant = server.open(guard, {
      onDecision: () => undefined,
      onDeny: () => undefined,
    });
    const workdir = await makeTemp();
    const engine = new HookEngine(undefined, workdir, {
      securityCheck: (call) => server.decideForGrant(grant, call),
    });
    server.attachHookEngine(grant, engine);

    const res = await fetch(`${server.baseUrlOf(grant)}/hook/claude/pre-tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool_name: "Read",
        tool_input: { file_path: "README.md" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { decision: string };
    expect(body.decision).toBe("allow");
    grant.close();
  });
});

describe("writeCentralHookShims", () => {
  it("writes read-only shims with custom runtime and container base URL", async () => {
    const binDir = await makeTemp();
    const endpoint = await writeCentralHookShims(
      binDir,
      "http://host.docker.internal:4321/tok123",
      { runtime: "node" },
    );

    expect(endpoint.url).toBe("http://host.docker.internal:4321/tok123");
    expect(endpoint.runtime).toBe("node");
    expect(endpoint.shimPath).toBe(join(binDir, CENTRAL_HOOK_SHIM_FILE));
    expect(endpoint.openCodePluginPath).toBe(join(binDir, OPENCODE_PLUGIN_DIR));

    expect((await stat(endpoint.shimPath)).mode.toString(8).slice(-3)).toBe(
      "444",
    );
    expect((await stat(endpoint.openCodePluginPath!)).isDirectory()).toBe(true);
    const pluginEntry = join(
      endpoint.openCodePluginPath!,
      OPENCODE_PLUGIN_ENTRY,
    );
    expect((await stat(pluginEntry)).mode.toString(8).slice(-3)).toBe("444");

    const plugin = await readFile(pluginEntry, "utf8");
    expect(plugin).toContain("http://host.docker.internal:4321/tok123");
    expect(plugin).toContain("kado.central-hook");
  });
});

describe("GuardServer legacy /pre-tool-use", () => {
  it("denies empty or whitespace tool_name on /pre-tool-use", async () => {
    const server = new GuardServer();
    servers.push(server);
    await server.start();

    const decisions: string[] = [];
    const grant = server.open(runGuard({ kind: "code", denied: [] }), {
      onDecision: (e) => decisions.push(`${e.tool}:${e.verdict}`),
      onDeny: () => undefined,
    });

    for (const tool_name of ["", "   \t\n  "]) {
      const res = await fetch(grant.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool_name, tool_input: {} }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        hookSpecificOutput?: {
          permissionDecision?: string;
          permissionDecisionReason?: string;
        };
      };
      expect(body.hookSpecificOutput?.permissionDecision).toBe("deny");
    }
    expect(decisions).toEqual([]);
    grant.close();
  });

  it("enforces MAX_BODY_BYTES (413), Zod route validation, central format without hookEngine, and guard port block", async () => {
    const server = new GuardServer();
    servers.push(server);
    await server.start();

    const workdir = await makeTemp();
    const guard = runGuard({ kind: "code", denied: [] });
    const grant = server.open(guard, {
      onDecision: () => undefined,
      onDeny: () => undefined,
    });

    // Without attached hookEngine, /hook/... still replies in central-hook JSON format.
    const noEngineRes = await fetch(
      `${server.baseUrlOf(grant)}/hook/claude/pre-tool`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool_name: "Read", tool_input: {} }),
      },
    );
    expect(noEngineRes.status).toBe(403);
    const noEngineBody = (await noEngineRes.json()) as {
      decision?: string;
      rule?: string;
    };
    expect(noEngineBody.decision).toBe("deny");
    expect(noEngineBody.rule).toBe("kado:no-guard");

    const engine = new HookEngine(undefined, workdir, {
      securityCheck: (call) => server.decideForGrant(grant, call),
    });
    server.attachHookEngine(grant, engine);

    // Invalid harness or event rejected with 400 central-hook JSON.
    const badHarness = await fetch(
      `${server.baseUrlOf(grant)}/hook/evil-harness/pre-tool`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(badHarness.status).toBe(400);
    expect(((await badHarness.json()) as { decision: string }).decision).toBe(
      "deny",
    );

    // Extra trailing path segments on /hook/... rejected with 400.
    const extraSegment = await fetch(
      `${server.baseUrlOf(grant)}/hook/claude/pre-tool/extra`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(extraSegment.status).toBe(400);

    // Array tool_input or top-level args fail closed on /pre-tool-use (separate grants).
    for (const payload of [
      {
        tool_name: "local_shell",
        args: ["bash", "-c", "git push origin main"],
      },
      { tool_name: "Bash", tool_input: ["bash", "-c", "git push origin main"] },
    ]) {
      const arrayGrant = server.open(runGuard({ kind: "code", denied: [] }), {
        onDecision: () => undefined,
        onDeny: () => undefined,
      });
      const arrayRes = await fetch(arrayGrant.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(arrayRes.status).toBe(200);
      expect(
        (
          (await arrayRes.json()) as {
            hookSpecificOutput?: { permissionDecision?: string };
          }
        ).hookSpecificOutput?.permissionDecision,
      ).toBe("deny");
      arrayGrant.close();
    }

    // Payloads > 64 KiB and > 1 MiB (such as 1 MB shim tool_response or large Write) succeed within MAX_BODY_BYTES (4 MiB).
    const largeWriteBody = JSON.stringify({
      tool_name: "Write",
      tool_input: {
        file_path: join(workdir, "large.txt"),
        content: "x".repeat(1_250_000),
      },
    });
    const largePre = await fetch(grant.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: largeWriteBody,
    });
    expect(largePre.status).toBe(200);
    expect(await largePre.json()).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse" },
    });

    const largeCentralPre = await fetch(
      `${server.baseUrlOf(grant)}/hook/claude/pre-tool`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: largeWriteBody,
      },
    );
    expect(largeCentralPre.status).toBe(200);
    expect(await largeCentralPre.json()).toMatchObject({ decision: "allow" });

    const largeCentralPost = await fetch(
      `${server.baseUrlOf(grant)}/hook/claude/post-tool`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool_name: "Read",
          tool_input: { file_path: join(workdir, "large.txt") },
          tool_response: "y".repeat(1_048_576),
        }),
      },
    );
    expect(largeCentralPost.status).toBe(200);
    expect(await largeCentralPost.json()).toMatchObject({ decision: "allow" });

    // Oversized body (> MAX_BODY_BYTES) returns 413 on both /pre-tool-use and /hook/...
    const oversized = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "x".repeat(MAX_BODY_BYTES + 1024) },
    });
    const tooLargePre = await fetch(grant.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversized,
    });
    expect(tooLargePre.status).toBe(413);
    expect(
      (
        (await tooLargePre.json()) as {
          hookSpecificOutput?: { permissionDecision?: string };
        }
      ).hookSpecificOutput?.permissionDecision,
    ).toBe("deny");

    const tooLargeCentral = await fetch(
      `${server.baseUrlOf(grant)}/hook/claude/pre-tool`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      },
    );
    expect(tooLargeCentral.status).toBe(413);
    expect(
      ((await tooLargeCentral.json()) as { decision?: string; rule?: string })
        .rule,
    ).toBe("kado:payload-too-large");

    // GuardServer automatically blocks its own listening port on open().
    const selfPortCall = await server.decideForGrant(grant, {
      tool: "WebFetch",
      input: { url: `${server.url}/abc/pre-tool-use` },
    });
    expect(selfPortCall.decision).toBe("deny");
    expect(selfPortCall.reason).toContain("internal guard endpoint");
    grant.close();
  });
});
