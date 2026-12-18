import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PhasePermissions } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  ClaudeCodeAdapter,
  CodexAdapter,
  OpenCodeAdapter,
  OpenCodeConfig,
  readFileNoFollow,
} from "../src";
import {
  claudeCentralHookSettings,
  translateDisallowedToolsForClaude,
} from "../src/hooks/claude-shim";
import {
  codexHooksConfig,
  codexSandboxForPhase,
  writeCodexHooksConfig,
} from "../src/hooks/codex-shim";
import {
  openCodePhasePermissions,
  openCodePluginSource,
} from "../src/hooks/opencode-shim";
import {
  CentralHookRequest,
  DEFAULT_CENTRAL_HOOK_EVENTS,
  centralHookShimSource,
  type HookEndpointConfig,
} from "../src/hooks/protocol";
import { AgentsConfig } from "../src/registry";

const setEnvVar = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
};

const withEnv = async <T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> => {
  const entries = Object.entries(overrides).map(
    ([key, value]) => [key, process.env[key], value] as const,
  );
  for (const [key, , next] of entries) {
    setEnvVar(key, next);
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of entries) {
      setEnvVar(key, prev);
    }
  }
};

let tempDir: string;
let shimPath: string;
let pluginPath: string;
let server: Server;
let baseUrl: string;
let nextReply: Record<string, unknown> = { decision: "allow" };
let nextStatus = 200;
const recordedRequests: Array<{ url: string; body: unknown }> = [];

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "kado-central-hooks-spec-"));
  shimPath = join(tempDir, "kado-central-hook.mjs");
  writeFileSync(shimPath, centralHookShimSource(), "utf8");
  chmodSync(shimPath, 0o444);

  server = createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      recordedRequests.push({
        url: req.url ?? "",
        body: rawBody ? JSON.parse(rawBody) : undefined,
      });
      res.writeHead(nextStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(nextReply));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("expected loopback tcp port");
  }
  baseUrl = `http://127.0.0.1:${addr.port}/tok_test`;

  const endpoint: HookEndpointConfig = {
    url: baseUrl,
    shimPath,
    events: DEFAULT_CENTRAL_HOOK_EVENTS,
  };
  const pluginDir = join(tempDir, "kado-opencode-plugin");
  mkdirSync(pluginDir, { recursive: true });
  pluginPath = join(pluginDir, "index.js");
  writeFileSync(pluginPath, openCodePluginSource(endpoint), "utf8");
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  rmSync(tempDir, { recursive: true, force: true });
});

const runShim = async (
  harness: "claude" | "codex",
  event: string,
  payload: unknown,
  urlOverride?: string,
) => {
  const child = spawn(
    "node",
    [
      shimPath,
      "--harness",
      harness,
      "--event",
      event,
      "--url",
      urlOverride ?? baseUrl,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stdin.end(JSON.stringify(payload));
  const status = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  const trimmed = stdout.trim();
  return {
    status,
    stdout: trimmed,
    json: trimmed ? JSON.parse(trimmed) : undefined,
  };
};

describe("central hook shim subprocess (Claude & Codex)", () => {
  it("renders native deny JSON on pre-tool denial and blocks stop", async () => {
    nextStatus = 200;
    nextReply = { decision: "deny", reason: "Observe phase is read-only." };
    const claude = await runShim("claude", "pre-tool", { tool_name: "Edit" });
    expect(claude.status).toBe(0);
    expect(claude.json).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Observe phase is read-only.",
      },
    });

    const codexStop = await runShim("codex", "stop", {});
    expect(codexStop.status).toBe(0);
    expect(codexStop.json).toEqual({
      decision: "block",
      reason: "Observe phase is read-only.",
    });
  });

  it("injects additionalContext and skill content on nudge/inject", async () => {
    nextStatus = 200;
    nextReply = {
      decision: "inject",
      additionalContext: "Follow container best practices.",
      injectedSkills: [{ name: "docker", content: "Use multi-stage builds." }],
    };
    const res = await runShim("codex", "prompt-submit", {
      prompt: "Add Dockerfile",
    });
    expect(res.status).toBe(0);
    expect(res.json.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(res.json.hookSpecificOutput.additionalContext).toContain(
      "Follow container best practices.",
    );
    expect(res.json.hookSpecificOutput.additionalContext).toContain(
      "## Skill: docker",
    );
  });

  it("fails closed on HTTP 500, malformed decision JSON, or unreachable server", async () => {
    nextStatus = 500;
    nextReply = { error: "boom" };
    const http500 = await runShim("claude", "pre-tool", { tool_name: "Bash" });
    expect(http500.json.hookSpecificOutput.permissionDecision).toBe("deny");

    nextStatus = 200;
    nextReply = { decision: "bogus" };
    const bogus = await runShim("claude", "pre-tool", { tool_name: "Edit" });
    expect(bogus.json.hookSpecificOutput.permissionDecision).toBe("deny");

    nextReply = {};
    const missing = await runShim("codex", "stop", {});
    expect(missing.json.decision).toBe("block");

    const unreachable = await runShim(
      "codex",
      "stop",
      {},
      "http://127.0.0.1:1/unreachable",
    );
    expect(unreachable.json.decision).toBe("block");

    // Codex StopCommandOutputWire / SessionEndCommandOutputWire reject
    // hookSpecificOutput under #[serde(deny_unknown_fields)].
    nextReply = { decision: "nudge", additionalContext: "Keep going." };
    const stopAllow = await runShim("codex", "stop", {});
    expect(stopAllow.json).toEqual({});

    const endAllow = await runShim("codex", "session-end", {});
    expect(endAllow.json).toEqual({});

    // Codex SessionStartCommandOutputWire rejects { error } and hookSpecificOutput;
    // uses { continue: false, stopReason } on block and {} on allow.
    nextReply = { decision: "deny", reason: "Workspace locked." };
    const startDeny = await runShim("codex", "session-start", {});
    expect(startDeny.json).toEqual({
      continue: false,
      stopReason: "Workspace locked.",
    });

    nextReply = { decision: "nudge", additionalContext: "Start ctx" };
    const startAllow = await runShim("codex", "session-start", {});
    expect(startAllow.json).toEqual({});

    // session-start, prompt-submit, and post-tool also fail closed on HTTP 500,
    // malformed decision JSON, or unreachable server; only session-end is best-effort.
    nextStatus = 500;
    nextReply = { error: "boom" };
    const startHttp500 = await runShim("codex", "session-start", {});
    expect(startHttp500.json.continue).toBe(false);
    expect(startHttp500.json.stopReason).toContain("HTTP 500");

    const promptHttp500 = await runShim("codex", "prompt-submit", {});
    expect(promptHttp500.json.decision).toBe("block");

    const postHttp500 = await runShim("claude", "post-tool", {});
    expect(postHttp500.json.decision).toBe("block");

    const endHttp500 = await runShim("codex", "session-end", {});
    expect(endHttp500.status).toBe(0);
    expect(endHttp500.json).toEqual({});

    nextStatus = 200;
    nextReply = { decision: "bogus" };
    expect((await runShim("codex", "prompt-submit", {})).json.decision).toBe(
      "block",
    );
    expect((await runShim("codex", "post-tool", {})).json.decision).toBe(
      "block",
    );
    expect((await runShim("codex", "session-start", {})).json.continue).toBe(
      false,
    );

    const promptUnreachable = await runShim(
      "codex",
      "prompt-submit",
      {},
      "http://127.0.0.1:1/unreachable",
    );
    expect(promptUnreachable.json.decision).toBe("block");
  });

  it("caps oversized string tool_response on post-tool before posting", async () => {
    recordedRequests.length = 0;
    nextStatus = 200;
    nextReply = { decision: "allow" };
    const head = "A".repeat(500_000);
    const middle = "B".repeat(250_000);
    const tail = `${"C".repeat(499_981)}403 proxy refusal!!`;
    const res = await runShim("claude", "post-tool", {
      tool_name: "Bash",
      tool_response: `${head}${middle}${tail}`,
    });
    expect(res.status).toBe(0);
    const posted = z
      .object({ raw: z.object({ tool_response: z.string() }) })
      .parse(recordedRequests.at(-1)?.body);
    const sent = posted.raw.tool_response;
    expect(sent).toBe(`${head}\n...[truncated]...\n${tail}`);
    expect(sent.length).toBe(1_000_000 + "\n...[truncated]...\n".length);
  });
});

describe("OpenCode V2 central hook plugin", () => {
  it("exports default { id, setup }, enforces pre-tool/prompt, appends content parts, emits { type: text } context, and deduplicates stop", async () => {
    const mod = await import(pathToFileURL(pluginPath).href);
    expect(mod.default.id).toBe("kado.central-hook");
    expect(typeof mod.default.setup).toBe("function");

    const toolHooks: Record<
      string,
      (event: Record<string, unknown>) => Promise<void>
    > = {};
    const sessionHooks: Record<
      string,
      (event: Record<string, unknown>) => Promise<void>
    > = {};
    let emitBusEvent!: (ev: Record<string, unknown>) => void;
    let busDone = false;
    const waitBus: Array<() => void> = [];
    const queue: Array<Record<string, unknown>> = [];

    const cleanup = await mod.default.setup({
      tool: {
        hook(
          name: string,
          fn: (event: Record<string, unknown>) => Promise<void>,
        ) {
          toolHooks[name] = fn;
        },
      },
      session: {
        hook(
          name: string,
          fn: (event: Record<string, unknown>) => Promise<void>,
        ) {
          sessionHooks[name] = fn;
        },
      },
      event: {
        subscribe({ signal }: { signal: AbortSignal }) {
          signal.addEventListener("abort", () => {
            busDone = true;
            while (waitBus.length) waitBus.shift()?.();
          });
          emitBusEvent = (ev) => {
            queue.push(ev);
            while (waitBus.length) waitBus.shift()?.();
          };
          return {
            async *[Symbol.asyncIterator]() {
              while (!busDone || queue.length > 0) {
                if (queue.length === 0) {
                  await new Promise<void>((resolve) => {
                    waitBus.push(resolve);
                  });
                  continue;
                }
                yield queue.shift();
              }
            },
          };
        },
      },
    });
    expect(typeof cleanup).toBe("function");

    nextStatus = 200;
    nextReply = {
      decision: "nudge",
      additionalContext: "Check caching layers.",
      injectedSkills: [{ name: "docker", content: "Pin base digest." }],
    };
    const afterEvent: {
      tool: string;
      input: Record<string, unknown>;
      sessionID: string;
      status: string;
      result: { content: Array<{ type: string; text: string }> };
    } = {
      tool: "read",
      input: {},
      sessionID: "s1",
      status: "completed",
      result: { content: [{ type: "text", text: "file contents" }] },
    };
    await toolHooks["execute.after"](afterEvent);
    expect(afterEvent.result.content).toHaveLength(2);
    expect(afterEvent.result.content[1]?.type).toBe("text");
    expect(afterEvent.result.content[1]?.text).toContain(
      "[Kado hook guidance]",
    );
    expect(afterEvent.result.content[1]?.text).toContain(
      "Check caching layers.",
    );

    const ctxEvent = {
      sessionID: "s1",
      system: [] as Array<{ type: string; text: string }>,
    };
    await sessionHooks.context(ctxEvent);
    expect(ctxEvent.system[0]?.type).toBe("text");
    expect(ctxEvent.system[0]?.text).toContain("## Skill: docker");

    // Context buffered for s1 must not leak to another session s2.
    nextReply = { decision: "nudge", additionalContext: "Only for s1" };
    await toolHooks["execute.after"]({
      tool: "read",
      input: {},
      sessionID: "s1",
      status: "completed",
      result: { content: [{ type: "text", text: "ok" }] },
    });
    nextReply = { decision: "allow" };
    const ctxOther = {
      sessionID: "s2",
      system: [] as Array<{ type: string; text: string }>,
    };
    await sessionHooks.context(ctxOther);
    expect(ctxOther.system).toHaveLength(0);

    // post-tool deny throws so GFL post-tool denials cannot fail open.
    nextReply = { decision: "deny", reason: "Bad output" };
    await expect(
      toolHooks["execute.after"]({
        tool: "read",
        input: {},
        sessionID: "s1",
        status: "completed",
        result: { content: [{ type: "text", text: "secret" }] },
      }),
    ).rejects.toThrow("Bad output");

    // Oversized post-tool output is capped to head + marker + tail before JSON.stringify.
    recordedRequests.length = 0;
    nextReply = { decision: "allow" };
    const bigHead = "X".repeat(500_000);
    const bigMiddle = "Y".repeat(250_000);
    const bigTail = "Z".repeat(500_000);
    await toolHooks["execute.after"]({
      tool: "bash",
      input: {},
      sessionID: "s1",
      status: "completed",
      result: {
        content: [{ type: "text", text: `${bigHead}${bigMiddle}${bigTail}` }],
      },
    });
    const opencodePost = z
      .object({ raw: z.object({ tool_response: z.string() }) })
      .parse(
        recordedRequests.find(
          (r) => r.url === "/tok_test/hook/opencode/post-tool",
        )?.body,
      );
    expect(opencodePost.raw.tool_response).toBe(
      `${bigHead}\n...[truncated]...\n${bigTail}`,
    );

    nextReply = { decision: "allow" };
    await toolHooks["execute.before"]({
      tool: "read",
      input: {},
      sessionID: "s1",
      agent: "build",
      codemode: false,
    });

    nextReply = { decision: "deny", reason: "Denied in Observe" };
    await expect(
      toolHooks["execute.before"]({
        tool: "edit",
        input: {},
        sessionID: "s1",
        agent: "build",
        codemode: false,
      }),
    ).rejects.toThrow("Denied in Observe");

    // session-start deny is remembered and blocks subsequent prompt/tool calls.
    nextReply = { decision: "deny", reason: "Session start blocked" };
    await expect(
      sessionHooks.prompt({
        sessionID: "s_denied",
        prompt: { text: "hi" },
      }),
    ).rejects.toThrow("Session start blocked");

    nextReply = { decision: "bogus" };
    await expect(
      toolHooks["execute.before"]({ tool: "edit", input: {}, sessionID: "s1" }),
    ).rejects.toThrow("Blocked by Kado policy");

    nextReply = { decision: "deny", reason: "Prompt blocked" };
    await expect(
      sessionHooks.prompt({
        sessionID: "s1",
        prompt: { text: "Do something unsafe" },
      }),
    ).rejects.toThrow("Prompt blocked");

    recordedRequests.length = 0;
    nextReply = { decision: "allow" };
    await sessionHooks["experimental.idle"]({ sessionID: "s1" });
    const stopsAfterIdle = recordedRequests.filter(
      (r) => r.url === "/tok_test/hook/opencode/stop",
    );
    expect(stopsAfterIdle).toHaveLength(1);

    // Duplicate stop event from event bus is deduplicated for session s1.
    emitBusEvent({
      type: "session.execution.succeeded",
      properties: { sessionID: "s1" },
    });
    emitBusEvent({
      type: "session.deleted",
      properties: { sessionID: "s1" },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(
      recordedRequests.filter((r) => r.url === "/tok_test/hook/opencode/stop"),
    ).toHaveLength(1);
    expect(
      recordedRequests.some(
        (r) => r.url === "/tok_test/hook/opencode/session-end",
      ),
    ).toBe(true);

    // session.deleted evicted s1 so reusing s1 starts fresh and emits stop again.
    recordedRequests.length = 0;
    nextReply = { decision: "allow" };
    await toolHooks["execute.before"]({
      tool: "read",
      input: {},
      sessionID: "s1",
    });
    await sessionHooks["experimental.idle"]({ sessionID: "s1" });
    expect(
      recordedRequests.filter(
        (r) => r.url === "/tok_test/hook/opencode/session-start",
      ),
    ).toHaveLength(1);
    expect(
      recordedRequests.filter((r) => r.url === "/tok_test/hook/opencode/stop"),
    ).toHaveLength(1);
    cleanup();
  });

  it("fails closed on missing sessionID, HTTP 500 across enforcing events, and awaits session-start in context", async () => {
    const mod = await import(pathToFileURL(pluginPath).href);
    const toolHooks: Record<
      string,
      (event: Record<string, unknown>) => Promise<void>
    > = {};
    const sessionHooks: Record<
      string,
      (event: Record<string, unknown>) => Promise<void>
    > = {};
    const cleanup = await mod.default.setup({
      tool: {
        hook(
          name: string,
          fn: (event: Record<string, unknown>) => Promise<void>,
        ) {
          toolHooks[name] = fn;
        },
      },
      session: {
        hook(
          name: string,
          fn: (event: Record<string, unknown>) => Promise<void>,
        ) {
          sessionHooks[name] = fn;
        },
      },
    });

    // Missing sessionID fails closed on all session-scoped hooks.
    await expect(
      toolHooks["execute.before"]({ tool: "read", input: {} }),
    ).rejects.toThrow("requires a valid sessionID");
    await expect(
      toolHooks["execute.after"]({ tool: "read", input: {} }),
    ).rejects.toThrow("requires a valid sessionID");
    await expect(
      sessionHooks.prompt({ prompt: { text: "hi" } }),
    ).rejects.toThrow("requires a valid sessionID");
    await expect(sessionHooks.context({ system: [] })).rejects.toThrow(
      "requires a valid sessionID",
    );
    await expect(sessionHooks["experimental.idle"]({})).rejects.toThrow(
      "requires a valid sessionID",
    );

    // context awaits ensureSessionStarted before draining and enforces session-start deny.
    nextStatus = 200;
    nextReply = {
      decision: "inject",
      additionalContext: "Boot context from session-start.",
    };
    const ctxAllowed = {
      sessionID: "s_ctx_first",
      system: [] as Array<{ type: string; text: string }>,
    };
    await sessionHooks.context(ctxAllowed);
    expect(ctxAllowed.system[0]?.text).toContain(
      "Boot context from session-start.",
    );

    nextReply = { decision: "deny", reason: "Session-start denied" };
    await expect(
      sessionHooks.context({ sessionID: "s_ctx_denied", system: [] }),
    ).rejects.toThrow("Session-start denied");

    // HTTP 500 fails closed on session-start, prompt-submit, pre-tool, post-tool, and stop.
    nextStatus = 500;
    nextReply = { error: "down" };
    await expect(
      sessionHooks.context({ sessionID: "s_http500_start", system: [] }),
    ).rejects.toThrow("HTTP 500");

    // Start a valid session first, then verify prompt/pre-tool/post-tool/stop fail closed on 500.
    nextStatus = 200;
    nextReply = { decision: "allow" };
    await sessionHooks.context({ sessionID: "s_http500", system: [] });

    nextStatus = 500;
    nextReply = { error: "down" };
    await expect(
      sessionHooks.prompt({ sessionID: "s_http500", prompt: { text: "hi" } }),
    ).rejects.toThrow("HTTP 500");
    await expect(
      toolHooks["execute.before"]({
        tool: "read",
        input: {},
        sessionID: "s_http500",
      }),
    ).rejects.toThrow("HTTP 500");
    await expect(
      toolHooks["execute.after"]({
        tool: "read",
        input: {},
        sessionID: "s_http500",
        status: "completed",
        result: { content: [{ type: "text", text: "ok" }] },
      }),
    ).rejects.toThrow("HTTP 500");
    await expect(
      sessionHooks["experimental.idle"]({ sessionID: "s_http500" }),
    ).rejects.toThrow("HTTP 500");

    nextStatus = 200;
    cleanup();
  });

  it("falls back to event.subscribe stop when experimental.idle is unavailable", async () => {
    const mod = await import(pathToFileURL(pluginPath).href);
    let emitBusEvent!: (ev: Record<string, unknown>) => void;
    let busDone = false;
    const waitBus: Array<() => void> = [];
    const queue: Array<Record<string, unknown>> = [];

    const cleanup = await mod.default.setup({
      tool: { hook() {} },
      session: {
        hook(name: string) {
          if (name === "experimental.idle") {
            throw new Error("not supported");
          }
        },
      },
      event: {
        subscribe({ signal }: { signal: AbortSignal }) {
          signal.addEventListener("abort", () => {
            busDone = true;
            while (waitBus.length) waitBus.shift()?.();
          });
          emitBusEvent = (ev) => {
            queue.push(ev);
            while (waitBus.length) waitBus.shift()?.();
          };
          return {
            async *[Symbol.asyncIterator]() {
              while (!busDone || queue.length > 0) {
                if (queue.length === 0) {
                  await new Promise<void>((resolve) => {
                    waitBus.push(resolve);
                  });
                  continue;
                }
                yield queue.shift();
              }
            },
          };
        },
      },
    });
    recordedRequests.length = 0;
    nextReply = { decision: "allow" };
    emitBusEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "s_fallback" },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(
      recordedRequests.filter(
        (r) =>
          r.url === "/tok_test/hook/opencode/stop" &&
          (r.body as { raw?: { session_id?: string } }).raw?.session_id ===
            "s_fallback",
      ),
    ).toHaveLength(1);
    cleanup();
  });

  it("constrains OpenCodeAdapter pluginApi to v2", () => {
    expect(new OpenCodeAdapter().pluginApi).toBe("v2");
    expect(new OpenCodeAdapter({ pluginApi: "v2" }).pluginApi).toBe("v2");
    expect(OpenCodeConfig.safeParse({ pluginApi: "v1" }).success).toBe(false);
    expect(OpenCodeConfig.safeParse({ pluginApi: "auto" }).success).toBe(false);
  });
});

describe("CodexAdapter isolated CODEX_HOME with central hooks", () => {
  it("preserves auth.json & config.toml, writes 0o444 hooks.json, and syncs rollouts for exportSession", async () => {
    const codexBin = join(tempDir, "fake-codex");
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const cwd = args[args.indexOf("-C") + 1];
const home = process.env.CODEX_HOME;
process.stdin.resume();
process.stdin.on("end", () => {
  const inspect = {
    args,
    home,
    homeMode: fs.statSync(home).mode,
    auth: fs.readFileSync(path.join(home, "auth.json"), "utf8"),
    authMode: fs.statSync(path.join(home, "auth.json")).mode & 0o777,
    config: fs.readFileSync(path.join(home, "config.toml"), "utf8"),
    hooks: fs.readFileSync(path.join(home, "hooks.json"), "utf8"),
    hooksMode: fs.statSync(path.join(home, "hooks.json")).mode & 0o777,
  };
  fs.writeFileSync(path.join(cwd, "inspect.json"), JSON.stringify(inspect));
  const rolloutDir = path.join(home, "sessions", "2026", "12", "15");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, "rollout-ses_hook_1.jsonl"),
    '{"type":"session_meta","id":"ses_hook_1"}\\n',
  );
  console.log(JSON.stringify({ type: "thread.started", thread_id: "ses_hook_1" }));
  fs.writeFileSync(out, "Done\\n");
});
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const sourceHome = join(tempDir, "codex-source-home");
    mkdirSync(sourceHome, { recursive: true });
    writeFileSync(
      join(sourceHome, "auth.json"),
      '{"OPENAI_API_KEY":"sk-test"}',
      "utf8",
    );
    chmodSync(join(sourceHome, "auth.json"), 0o600);
    writeFileSync(join(sourceHome, "config.toml"), 'model = "gpt-5"\n', "utf8");

    const workdir = join(tempDir, "codex-workdir");
    mkdirSync(workdir, { recursive: true });

    const endpoint: HookEndpointConfig = {
      url: baseUrl,
      shimPath,
      events: DEFAULT_CENTRAL_HOOK_EVENTS,
    };
    const adapter = new CodexAdapter({ bin: codexBin });
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = sourceHome;
    try {
      const result = await adapter.run({
        assignment: {
          assignmentId: "asg_codex_hook",
          taskId: "tsk_codex_hook",
          title: "Test codex isolation",
          instructions: "Run with hooks",
          repository: "app",
          baseRef: "HEAD",
          requiredCapabilities: [],
        },
        workdir,
        scratchDir: tempDir,
        signal: new AbortController().signal,
        emit: () => {},
        env: { CODEX_HOME: sourceHome },
        hookEndpoint: endpoint,
      });

      expect(result.status).toBe("completed");
      expect(result.sessionId).toBe("ses_hook_1");

      const inspect = JSON.parse(
        readFileSync(join(workdir, "inspect.json"), "utf8"),
      );
      expect(inspect.home).not.toBe(sourceHome);
      expect(inspect.args).toContain("--dangerously-bypass-hook-trust");
      expect(
        inspect.args.indexOf("--dangerously-bypass-hook-trust"),
      ).toBeLessThan(inspect.args.indexOf("-"));
      expect(inspect.auth).toBe('{"OPENAI_API_KEY":"sk-test"}');
      expect(inspect.authMode).toBe(0o600);
      expect(inspect.config).toBe('model = "gpt-5"\n');
      expect(inspect.hooksMode).toBe(0o444);
      expect(JSON.parse(inspect.hooks).hooks.PreToolUse[0].matcher).toBe("*");
      expect(existsSync(join(sourceHome, "hooks.json"))).toBe(false);

      // With sandbox active, auth.json is 0o640 (group-readable by agent) and
      // --dangerously-bypass-hook-trust appears before resume.
      const fakeSudo = join(tempDir, "fake-sudo");
      writeFileSync(
        fakeSudo,
        `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const idx = process.argv.indexOf("--");
const cmd = process.argv.slice(idx + 1);
if (cmd[0] === "pkill") process.exit(0);
const res = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
        "utf8",
      );
      chmodSync(fakeSudo, 0o755);
      const sandboxResult = await adapter.run({
        assignment: {
          assignmentId: "asg_codex_sandbox_hook",
          taskId: "tsk_codex_sandbox_hook",
          title: "Test codex sandbox auth permissions",
          instructions: "Run sandboxed with hooks",
          repository: "app",
          baseRef: "HEAD",
          requiredCapabilities: [],
        },
        workdir,
        scratchDir: tempDir,
        signal: new AbortController().signal,
        emit: () => {},
        env: { CODEX_HOME: sourceHome },
        hookEndpoint: endpoint,
        resume: { sessionId: "ses_hook_1", prompt: "Continue" },
        sandbox: { user: "agent", home: tempDir, sudo: fakeSudo },
      });
      expect(sandboxResult.status).toBe("completed");
      const sandboxInspect = JSON.parse(
        readFileSync(join(workdir, "inspect.json"), "utf8"),
      );
      expect(sandboxInspect.authMode).toBe(0o640);
      expect(sandboxInspect.homeMode & 0o1000).toBe(0o1000);
      expect(sandboxInspect.homeMode & 0o007).toBe(0);
      expect(sandboxInspect.args).toContain("--dangerously-bypass-hook-trust");
      expect(
        sandboxInspect.args.indexOf("--dangerously-bypass-hook-trust"),
      ).toBeLessThan(sandboxInspect.args.indexOf("resume"));

      const exported = await adapter.exportSession("ses_hook_1");
      expect(exported).toHaveLength(1);
      expect(exported[0]?.path).toBe("2026/12/15/rollout-ses_hook_1.jsonl");
      expect(exported[0]?.content.toString("utf8")).toContain("ses_hook_1");

      // Refuse symlinks in sourceCodexHome when copying auth.json.
      const secretOutside = join(tempDir, "outside-secret.json");
      writeFileSync(secretOutside, '{"secret":"nope"}', "utf8");
      rmSync(join(sourceHome, "auth.json"));
      symlinkSync(secretOutside, join(sourceHome, "auth.json"));
      await expect(
        adapter.run({
          assignment: {
            assignmentId: "asg_codex_symlink",
            taskId: "tsk_codex_symlink",
            title: "Reject symlink",
            instructions: "Should fail",
            repository: "app",
            baseRef: "HEAD",
            requiredCapabilities: [],
          },
          workdir,
          scratchDir: tempDir,
          signal: new AbortController().signal,
          emit: () => {},
          env: { CODEX_HOME: sourceHome },
          hookEndpoint: endpoint,
        }),
      ).rejects.toThrow("symbolic link");
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = prevCodexHome;
      }
    }
  });

  it("hydrates sessions/ on resume, skips symlinks, excludes state_5.sqlite, and syncs updated rollouts back on exit", async () => {
    const resumeDir = join(tempDir, "codex-resume");
    const sourceHome = join(resumeDir, "source-home");
    const workdir = join(resumeDir, "workdir");
    const outsideDir = join(resumeDir, "outside");
    const rolloutRel = join("2026", "12", "15", "rollout-ses_resume_1.jsonl");
    const phase1Line = '{"type":"session_meta","id":"ses_resume_1"}\n';
    const phase2Line = '{"type":"event_msg","phase":2}\n';

    mkdirSync(join(sourceHome, "sessions", "2026", "12", "15"), {
      recursive: true,
    });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(
      join(sourceHome, "auth.json"),
      '{"OPENAI_API_KEY":"sk-resume"}',
      "utf8",
    );
    chmodSync(join(sourceHome, "auth.json"), 0o600);
    writeFileSync(join(sourceHome, "config.toml"), 'model = "gpt-5"\n', "utf8");
    writeFileSync(join(sourceHome, "state_5.sqlite"), "stale-sqlite", "utf8");
    writeFileSync(join(sourceHome, "state_5.sqlite-wal"), "stale-wal", "utf8");
    writeFileSync(join(sourceHome, "sessions", rolloutRel), phase1Line, "utf8");

    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "top-secret", "utf8");
    symlinkSync(
      secretFile,
      join(sourceHome, "sessions", "2026", "12", "15", "evil-link.jsonl"),
    );
    symlinkSync(outsideDir, join(sourceHome, "sessions", "evil-dir"));

    const codexBin = join(resumeDir, "fake-codex-resume");
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const cwd = args[args.indexOf("-C") + 1];
const home = process.env.CODEX_HOME;
const rolloutPath = path.join(home, "sessions", ${JSON.stringify(rolloutRel)});
process.stdin.resume();
process.stdin.on("end", () => {
  const inspect = {
    homeMode: fs.statSync(home).mode,
    hydratedRollout: fs.existsSync(rolloutPath) ? fs.readFileSync(rolloutPath, "utf8") : null,
    hydratedRolloutMode: fs.existsSync(rolloutPath) ? fs.statSync(rolloutPath).mode & 0o777 : null,
    sessionsRootMode: fs.statSync(path.join(home, "sessions")).mode,
    hydratedDirMode: fs.statSync(path.dirname(rolloutPath)).mode,
    hasStateSqlite: fs.existsSync(path.join(home, "state_5.sqlite")),
    hasStateWal: fs.existsSync(path.join(home, "state_5.sqlite-wal")),
    hasEvilLink: fs.existsSync(path.join(path.dirname(rolloutPath), "evil-link.jsonl")),
    hasEvilDir: fs.existsSync(path.join(home, "sessions", "evil-dir")),
  };
  fs.writeFileSync(path.join(cwd, "resume-inspect.json"), JSON.stringify(inspect));
  fs.appendFileSync(rolloutPath, ${JSON.stringify(phase2Line)});
  fs.writeFileSync(
    path.join(path.dirname(rolloutPath), "rollout-ses_resume_1-phase2.jsonl"),
    ${JSON.stringify(phase2Line)},
  );
  fs.symlinkSync(${JSON.stringify(secretFile)}, path.join(path.dirname(rolloutPath), "outbound-evil.jsonl"));
  console.log(JSON.stringify({ type: "thread.started", thread_id: "ses_resume_1" }));
  fs.writeFileSync(out, "Resumed\\n");
});
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const fakeSudo = join(resumeDir, "fake-sudo");
    writeFileSync(
      fakeSudo,
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const idx = process.argv.indexOf("--");
const cmd = process.argv.slice(idx + 1);
if (cmd[0] === "pkill") process.exit(0);
const res = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
      "utf8",
    );
    chmodSync(fakeSudo, 0o755);

    const endpoint: HookEndpointConfig = {
      url: baseUrl,
      shimPath,
      events: DEFAULT_CENTRAL_HOOK_EVENTS,
    };
    const result = await new CodexAdapter({ bin: codexBin }).run({
      assignment: {
        assignmentId: "asg_codex_resume",
        taskId: "tsk_codex_resume",
        title: "Test codex resume hydration",
        instructions: "Resume session",
        repository: "app",
        baseRef: "HEAD",
        requiredCapabilities: [],
      },
      workdir,
      scratchDir: resumeDir,
      signal: new AbortController().signal,
      emit: () => {},
      env: { CODEX_HOME: sourceHome },
      hookEndpoint: endpoint,
      resume: { sessionId: "ses_resume_1", prompt: "Continue in phase 2" },
      sandbox: { user: "agent", home: resumeDir, sudo: fakeSudo },
    });

    expect(result.status).toBe("completed");
    expect(result.sessionId).toBe("ses_resume_1");

    const inspect = JSON.parse(
      readFileSync(join(workdir, "resume-inspect.json"), "utf8"),
    );
    expect(inspect.hydratedRollout).toBe(phase1Line);
    expect(inspect.hydratedRolloutMode & 0o777).toBe(0o660);
    expect(inspect.sessionsRootMode & 0o777).toBe(0o770);
    expect(inspect.sessionsRootMode & 0o007).toBe(0);
    expect(inspect.hydratedDirMode & 0o777).toBe(0o770);
    expect(inspect.hydratedDirMode & 0o007).toBe(0);
    expect(inspect.homeMode & 0o1000).toBe(0o1000);
    expect(inspect.homeMode & 0o007).toBe(0);
    expect(inspect.hasStateSqlite).toBe(false);
    expect(inspect.hasStateWal).toBe(false);
    expect(inspect.hasEvilLink).toBe(false);
    expect(inspect.hasEvilDir).toBe(false);

    const syncedRollout = readFileSync(
      join(sourceHome, "sessions", rolloutRel),
      "utf8",
    );
    expect(syncedRollout).toBe(`${phase1Line}${phase2Line}`);
    expect(
      existsSync(
        join(
          sourceHome,
          "sessions",
          "2026",
          "12",
          "15",
          "rollout-ses_resume_1-phase2.jsonl",
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(sourceHome, "sessions", "2026", "12", "15", "outbound-evil.jsonl"),
      ),
    ).toBe(false);
  });

  it("cleans up locked 0500 directories inside isolatedCodexHome via sandbox fallback without clobbering RunResult", async () => {
    const cleanupDir = join(tempDir, "codex-locked-cleanup");
    const sourceHome = join(cleanupDir, "source-home");
    const workdir = join(cleanupDir, "workdir");
    const scratchParent = join(cleanupDir, "scratch");
    const sudoLog = join(cleanupDir, "sudo-log.jsonl");

    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(scratchParent, { recursive: true });
    writeFileSync(
      join(sourceHome, "auth.json"),
      '{"OPENAI_API_KEY":"sk-cleanup"}',
      "utf8",
    );
    chmodSync(join(sourceHome, "auth.json"), 0o600);

    const codexBin = join(cleanupDir, "fake-codex-locked");
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const home = process.env.CODEX_HOME;
process.stdin.resume();
process.stdin.on("end", () => {
  const lockedDir = path.join(home, "tmp", "arg0-linux");
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.writeFileSync(path.join(lockedDir, "marker"), "locked", "utf8");
  fs.chmodSync(lockedDir, 0o500);
  console.log(JSON.stringify({ type: "thread.started", thread_id: "ses_locked_1" }));
  fs.writeFileSync(out, "Cleanly completed\\n");
});
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const fakeSudo = join(cleanupDir, "fake-sudo-locked");
    writeFileSync(
      fakeSudo,
      `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const idx = process.argv.indexOf("--");
const cmd = process.argv.slice(idx + 1);
if (cmd[0] === "pkill") process.exit(0);
fs.appendFileSync(
  ${JSON.stringify(sudoLog)},
  JSON.stringify({
    cmd,
    hasOpenAiKey: "OPENAI_API_KEY" in process.env,
    hasSecretMarker: "KADO_SECRET_MARKER" in process.env,
  }) + "\\n",
);
const res = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
      "utf8",
    );
    chmodSync(fakeSudo, 0o755);

    const endpoint: HookEndpointConfig = {
      url: baseUrl,
      shimPath,
      events: DEFAULT_CENTRAL_HOOK_EVENTS,
    };
    const result = await withEnv(
      {
        OPENAI_API_KEY: "sk-host-secret",
        KADO_SECRET_MARKER: "secret-marker",
      },
      () =>
        new CodexAdapter({ bin: codexBin }).run({
          assignment: {
            assignmentId: "asg_codex_locked_cleanup",
            taskId: "tsk_codex_locked_cleanup",
            title: "Test locked codex scratch cleanup",
            instructions: "Create locked dir inside isolatedCodexHome",
            repository: "app",
            baseRef: "HEAD",
            requiredCapabilities: [],
          },
          workdir,
          scratchDir: scratchParent,
          signal: new AbortController().signal,
          emit: () => {},
          env: { CODEX_HOME: sourceHome },
          hookEndpoint: endpoint,
          sandbox: { user: "agent", home: cleanupDir, sudo: fakeSudo },
        }),
    );

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Cleanly completed");
    expect(result.sessionId).toBe("ses_locked_1");
    expect(readdirSync(scratchParent)).toEqual([]);
    const SudoLogEntry = z.object({
      cmd: z.array(z.string()),
      hasOpenAiKey: z.boolean(),
      hasSecretMarker: z.boolean(),
    });
    const invocations = readFileSync(sudoLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => SudoLogEntry.parse(JSON.parse(line)));
    const cleanupCalls = invocations.filter((entry) =>
      entry.cmd.includes("kado-rm-codex-home"),
    );
    expect(cleanupCalls.length).toBeGreaterThan(0);
    for (const entry of cleanupCalls) {
      expect(entry.hasOpenAiKey).toBe(false);
      expect(entry.hasSecretMarker).toBe(false);
    }
  });

  it("skips auth.json when modelCredentials is proxy while keeping config.toml", async () => {
    const proxyDir = join(tempDir, "codex-proxy-auth");
    const sourceHome = join(proxyDir, "source-home");
    const workdir = join(proxyDir, "workdir");
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    writeFileSync(
      join(sourceHome, "auth.json"),
      '{"OPENAI_API_KEY":"sk-host-auth"}',
      "utf8",
    );
    chmodSync(join(sourceHome, "auth.json"), 0o600);
    writeFileSync(join(sourceHome, "config.toml"), 'model = "gpt-5"\n', "utf8");

    const codexBin = join(proxyDir, "fake-codex-proxy");
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const cwd = args[args.indexOf("-C") + 1];
const home = process.env.CODEX_HOME;
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(
    path.join(cwd, "proxy-inspect.json"),
    JSON.stringify({
      hasAuth: fs.existsSync(path.join(home, "auth.json")),
      config: fs.readFileSync(path.join(home, "config.toml"), "utf8"),
    }),
  );
  fs.writeFileSync(out, "Proxy ok\\n");
});
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const result = await new CodexAdapter({ bin: codexBin }).run({
      assignment: {
        assignmentId: "asg_codex_proxy_auth",
        taskId: "tsk_codex_proxy_auth",
        title: "Test proxy skips auth.json",
        instructions: "Run with proxy credentials",
        repository: "app",
        baseRef: "HEAD",
        requiredCapabilities: [],
      },
      workdir,
      scratchDir: proxyDir,
      signal: new AbortController().signal,
      emit: () => {},
      env: { CODEX_HOME: sourceHome },
      modelCredentials: "proxy",
      hookEndpoint: {
        url: baseUrl,
        shimPath,
        events: DEFAULT_CENTRAL_HOOK_EVENTS,
      },
    });

    expect(result.status).toBe("completed");
    const ProxyInspect = z.object({
      hasAuth: z.boolean(),
      config: z.string(),
    });
    const inspect = ProxyInspect.parse(
      JSON.parse(readFileSync(join(workdir, "proxy-inspect.json"), "utf8")),
    );
    expect(inspect.hasAuth).toBe(false);
    expect(inspect.config).toBe('model = "gpt-5"\n');
  });

  it("rejects oversized readFileNoFollow reads and ignores syncCodexSessions failures on exit", async () => {
    const boundDir = join(tempDir, "safe-fs-bound");
    mkdirSync(boundDir, { recursive: true });
    const smallFile = join(boundDir, "small.txt");
    const bigFile = join(boundDir, "big.txt");
    writeFileSync(smallFile, "0123456789", "utf8");
    writeFileSync(bigFile, "0123456789A", "utf8");

    expect(
      (await readFileNoFollow(boundDir, smallFile, { maxBytes: 10 }))?.toString(
        "utf8",
      ),
    ).toBe("0123456789");
    await expect(
      readFileNoFollow(boundDir, bigFile, { maxBytes: 10 }),
    ).rejects.toThrow("exceeding maxBytes");

    const syncFailDir = join(tempDir, "codex-sync-fail");
    const sourceHome = join(syncFailDir, "source-home");
    const outsideSessions = join(syncFailDir, "outside-sessions");
    const workdir = join(syncFailDir, "workdir");
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(outsideSessions, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    symlinkSync(outsideSessions, join(sourceHome, "sessions"));

    const codexBin = join(syncFailDir, "fake-codex-sync-fail");
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const home = process.env.CODEX_HOME;
process.stdin.resume();
process.stdin.on("end", () => {
  const rolloutDir = path.join(home, "sessions", "2026", "12", "15");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(path.join(rolloutDir, "rollout-ses_sync_fail.jsonl"), "line\\n");
  console.log(JSON.stringify({ type: "thread.started", thread_id: "ses_sync_fail" }));
  fs.writeFileSync(out, "Completed despite sync failure\\n");
});
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const result = await new CodexAdapter({ bin: codexBin }).run({
      assignment: {
        assignmentId: "asg_codex_sync_fail",
        taskId: "tsk_codex_sync_fail",
        title: "Test syncCodexSessions symlink resilience",
        instructions: "Do not clobber RunResult",
        repository: "app",
        baseRef: "HEAD",
        requiredCapabilities: [],
      },
      workdir,
      scratchDir: syncFailDir,
      signal: new AbortController().signal,
      emit: () => {},
      env: { CODEX_HOME: sourceHome },
      hookEndpoint: {
        url: baseUrl,
        shimPath,
        events: DEFAULT_CENTRAL_HOOK_EVENTS,
      },
    });

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Completed despite sync failure");
    expect(result.sessionId).toBe("ses_sync_fail");
    expect(readdirSync(outsideSessions)).toEqual([]);
  });
});

describe("Claude phase tool restrictions and Bash policy", () => {
  it("does not disallow Bash for delete unless shell is deny or explicitly disallowed", async () => {
    const observePerms = PhasePermissions.parse({
      writes: "deny",
      shell: "read-only",
      disallowedTools: ["edit", "write", "delete"],
    });
    const verifyPerms = PhasePermissions.parse({
      writes: "deny",
      shell: "verify-only",
      disallowedTools: ["edit", "write", "delete"],
    });
    const denyShellPerms = PhasePermissions.parse({
      writes: "deny",
      shell: "deny",
      disallowedTools: ["edit"],
    });

    expect(
      translateDisallowedToolsForClaude(
        ["edit", "write", "delete"],
        observePerms,
      ),
    ).not.toContain("Bash");
    expect(
      translateDisallowedToolsForClaude(
        ["edit", "write", "delete"],
        verifyPerms,
      ),
    ).not.toContain("Bash");
    expect(
      translateDisallowedToolsForClaude(["edit"], denyShellPerms),
    ).toContain("Bash");
    expect(
      translateDisallowedToolsForClaude(["shell"], observePerms),
    ).toContain("Bash");

    const claudeBin = join(tempDir, "fake-claude-phase");
    writeFileSync(
      claudeBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));
  console.log(JSON.stringify({ type: "result", is_error: false, result: "ok", session_id: "s1" }));
});
`,
      "utf8",
    );
    chmodSync(claudeBin, 0o755);

    const runWithPhase = async (
      phase: string,
      permissions: PhasePermissions,
      extra: { skillsMaterialized?: boolean } = {},
    ) => {
      const workdir = join(
        tempDir,
        `claude-${phase}-${Math.random().toString(36).slice(2, 8)}`,
      );
      mkdirSync(workdir, { recursive: true });
      await new ClaudeCodeAdapter({ bin: claudeBin }).run({
        assignment: {
          assignmentId: "asg_claude_phase",
          taskId: "tsk_claude_phase",
          title: "Phase test",
          instructions: "Check repo",
          repository: "app",
          baseRef: "HEAD",
          requiredCapabilities: [],
        },
        workdir,
        signal: new AbortController().signal,
        emit: () => {},
        activePhase: { id: phase, phase, permissions },
        ...extra,
      });
      return z
        .array(z.string())
        .parse(JSON.parse(readFileSync(join(workdir, "argv.json"), "utf8")));
    };

    const observeArgv = await runWithPhase("observe", observePerms);
    expect(observeArgv).not.toContain("Bash");
    expect(observeArgv).toContain("Edit");
    expect(observeArgv).toContain("Write");

    const verifyArgv = await runWithPhase("verify", verifyPerms);
    expect(verifyArgv).not.toContain("Bash");
    expect(verifyArgv).toContain("Edit");

    const denyArgv = await runWithPhase("deny-shell", denyShellPerms);
    expect(denyArgv).toContain("Bash");

    const plainSettings = JSON.parse(
      verifyArgv[verifyArgv.indexOf("--settings") + 1],
    );
    expect(plainSettings).not.toHaveProperty("disableSkillShellExecution");
    const skillArgv = await runWithPhase("verify", verifyPerms, {
      skillsMaterialized: true,
    });
    const skillSettings = JSON.parse(
      skillArgv[skillArgv.indexOf("--settings") + 1],
    );
    expect(skillSettings).toMatchObject({
      disableSkillShellExecution: true,
      allowManagedPermissionRulesOnly: true,
    });
  });
});

describe("shim config builders and AgentsConfig strict container", () => {
  it("translates disallowed tools, builds Claude/Codex configs, and rejects unknown agent keys", async () => {
    expect(
      translateDisallowedToolsForClaude(["edit", "notebook-edit"]),
    ).toEqual(["Edit", "MultiEdit", "NotebookEdit"]);
    expect(
      codexSandboxForPhase(
        "workspace-write",
        PhasePermissions.parse({ writes: "deny" }),
      ),
    ).toBe("read-only");
    expect(
      codexSandboxForPhase(
        "read-only",
        PhasePermissions.parse({ writes: "workspace" }),
      ),
    ).toBe("read-only");
    expect(
      openCodePhasePermissions(
        PhasePermissions.parse({ writes: "deny", shell: "deny" }),
      ),
    ).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "patch", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "deny" },
    ]);
    // artifacts-only / scoped deny writes by default, allow writableGlobs, and deny Code Mode execute.
    expect(
      openCodePhasePermissions(
        PhasePermissions.parse({
          writes: "artifacts-only",
          shell: "verify-only",
        }),
      ),
    ).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "patch", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "deny" },
    ]);
    expect(
      openCodePhasePermissions(
        PhasePermissions.parse({
          writes: "scoped",
          writableGlobs: ["docs/**"],
          shell: "verify-only",
        }),
      ),
    ).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "patch", resource: "*", effect: "deny" },
      { action: "edit", resource: "docs/**", effect: "allow" },
      { action: "write", resource: "docs/**", effect: "allow" },
      { action: "patch", resource: "docs/**", effect: "allow" },
      { action: "execute", resource: "*", effect: "deny" },
    ]);
    expect(
      openCodePhasePermissions(
        PhasePermissions.parse({ writes: "workspace", shell: "read-only" }),
      ),
    ).toEqual([{ action: "execute", resource: "*", effect: "deny" }]);

    const endpoint: HookEndpointConfig = {
      url: baseUrl,
      shimPath,
      events: DEFAULT_CENTRAL_HOOK_EVENTS,
    };
    const claudeCfg = JSON.parse(
      claudeCentralHookSettings(endpoint, { includeCoAuthoredBy: false }),
    );
    expect(claudeCfg.hooks.PreToolUse[0].matcher).toBe("*");
    expect(claudeCfg.hooks.PreToolUse[0].hooks[0].onFailure).toBeUndefined();
    expect(claudeCfg.hooks.Stop).toBeDefined();

    const codexCfg = JSON.parse(codexHooksConfig(endpoint));
    expect(codexCfg.hooks.PreToolUse[0].matcher).toBe("*");
    expect(codexCfg.hooks.PreToolUse[0].hooks[0].onFailure).toBe("block");
    expect(codexCfg.hooks.Stop[0].hooks[0].onFailure).toBe("block");
    expect(codexCfg.hooks.SessionEnd[0].hooks[0].timeout).toBe(3);
    const written = await writeCodexHooksConfig(
      join(tempDir, "codex"),
      endpoint,
    );
    expect(written.endsWith("hooks.json")).toBe(true);

    const parsedAgents = AgentsConfig.parse({
      opencode: { pluginApi: "v2" },
    });
    expect(parsedAgents.opencode?.pluginApi).toBe("v2");
    expect(
      AgentsConfig.safeParse({
        opencode: { pluginApi: "v2" },
        customProductEngine: { enabled: true },
      }).success,
    ).toBe(false);

    const customReq = CentralHookRequest.safeParse({
      harness: "custom-adapter",
      event: "pre-tool",
      raw: { tool: "read" },
    });
    expect(customReq.success).toBe(true);
    expect(centralHookShimSource()).toContain("Needs operator approval:");
    expect(centralHookShimSource()).toContain(
      'event === "session-end" && harness === "codex"',
    );
  });
});
