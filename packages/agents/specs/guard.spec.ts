import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNTRUSTED_RULE, type AssignmentSpec } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  buildPrompt,
  claudeSettings,
  ClaudeCodeAdapter,
  CodexAdapter,
  GUARD_RULE,
  KIND_DISALLOWED_TOOLS,
  OpenCodeAdapter,
  playwrightMcpConfig,
  type AdapterCapabilities,
} from "../src";

const spec = (kind: AssignmentSpec["kind"]): AssignmentSpec => ({
  assignmentId: "asg_1",
  taskId: "tsk_1",
  title: "Add a file",
  instructions: "Create ok.txt",
  repository: "app",
  baseRef: "HEAD",
  requiredCapabilities: [],
  kind,
});

/** A hook in Claude Code's settings: one tool matcher and its commands. */
const HookMatcher = z.object({
  matcher: z.string(),
  hooks: z.array(
    z.object({ type: z.string(), command: z.string(), timeout: z.number() }),
  ),
});

/** Claude Code's settings as Kado writes them with a guard hook. */
const ClaudeSettings = z.object({
  includeCoAuthoredBy: z.boolean(),
  disableAllHooks: z.boolean(),
  hooks: z.object({
    PreToolUse: z.array(HookMatcher),
    PostToolUse: z.array(HookMatcher),
  }),
});

/** The MCP config Kado gives an agent for Playwright, as JSON. */
const PlaywrightConfig = z.object({
  mcpServers: z.object({
    playwright: z.object({ args: z.array(z.string()) }),
  }),
});

describe("Kado's guard in Claude Code", () => {
  it("installs a PreToolUse hook on every tool, with the settings for no attribution", () => {
    const settings = ClaudeSettings.parse(
      JSON.parse(
        claudeSettings(
          "'/usr/local/bin/bun' '/work/bin/kado-guard-hook.mjs' 'http://127.0.0.1:1/t/pre-tool-use'",
        ),
      ),
    );
    expect(settings.includeCoAuthoredBy).toBe(false);
    expect(settings.disableAllHooks).toBe(false);
    expect(settings.hooks.PreToolUse).toEqual([
      {
        matcher: "*",
        hooks: [
          {
            type: "command",
            command:
              "'/usr/local/bin/bun' '/work/bin/kado-guard-hook.mjs' 'http://127.0.0.1:1/t/pre-tool-use'",
            timeout: 120,
          },
        ],
      },
    ]);
    // After a call, on every tool: a member's message can arrive after any.
    expect(settings.hooks.PostToolUse[0].matcher).toBe("*");
    // Without a guard, only the attribution settings, as before.
    expect(JSON.parse(claudeSettings())).toEqual({
      includeCoAuthoredBy: false,
      attribution: { commit: "", pr: "" },
    });
  });

  it("passes the hook to Claude Code on the command line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kado-bin-claude-"));
    const bin = join(dir, "claude");
    await writeFile(
      bin,
      `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  require("fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));
  console.log(JSON.stringify({ type: "result", is_error: false, result: "done", session_id: "s1" }));
});
`,
    );
    await chmod(bin, 0o755);
    const workdir = await mkdtemp(join(tmpdir(), "kado-work-"));
    await new ClaudeCodeAdapter({ bin }).run({
      assignment: spec("code"),
      workdir,
      signal: new AbortController().signal,
      emit: () => undefined,
      guardHook: "'/bin/true'",
    });
    const argv = z
      .array(z.string())
      .parse(JSON.parse(await readFile(join(workdir, "argv.json"), "utf8")));
    const settings = ClaudeSettings.parse(
      JSON.parse(argv[argv.indexOf("--settings") + 1]),
    );
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("'/bin/true'");
    expect(argv[argv.indexOf("--settings") + 1]).toBe(
      claudeSettings("'/bin/true'"),
    );
    // Repo settings are not loaded, so the guard hook is the only hook source
    // besides the user's.
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("user");
  });

  it("is only claimed by Claude Code; Codex and OpenCode have no hook yet", () => {
    expect(new ClaudeCodeAdapter().capabilities.guardHooks).toBe(true);
    const without: Array<AdapterCapabilities> = [
      new CodexAdapter().capabilities,
      new OpenCodeAdapter().capabilities,
    ];
    expect(without.map((c) => c.guardHooks)).toEqual([undefined, undefined]);
  });
});

describe("per-kind tool lists", () => {
  it("give QA runs no web tools and reviews no edits", () => {
    expect(KIND_DISALLOWED_TOOLS.qa).toEqual(
      expect.arrayContaining(["WebFetch", "WebSearch", "Edit", "Write"]),
    );
    expect(KIND_DISALLOWED_TOOLS.review).toEqual(
      expect.arrayContaining(["Edit", "Write", "NotebookEdit"]),
    );
    expect(KIND_DISALLOWED_TOOLS.review).not.toContain("WebFetch");
    expect(KIND_DISALLOWED_TOOLS.code).toBeUndefined();
  });

  it("keep a QA run's browser on the repository's QA origins", () => {
    const config = PlaywrightConfig.parse(
      JSON.parse(
        playwrightMcpConfig("/tmp/shots", "playwright-mcp", undefined, [
          "https://staging.example.com",
          "https://api.staging.example.com",
        ]),
      ),
    );
    expect(config.mcpServers.playwright.args.slice(-2)).toEqual([
      "--allowed-origins",
      "https://staging.example.com;https://api.staging.example.com",
    ]);
    // Without origins in the settings, the browser isn't limited.
    const open = PlaywrightConfig.parse(
      JSON.parse(playwrightMcpConfig("/tmp/shots", "playwright-mcp")),
    );
    expect(open.mcpServers.playwright.args).not.toContain("--allowed-origins");
  });
});

describe("prompts", () => {
  it("say fenced text is data, and that a refusal ends the run", () => {
    for (const kind of ["code", "review", "qa"] as const) {
      const prompt = buildPrompt(spec(kind));
      expect(prompt).toContain(UNTRUSTED_RULE);
      expect(prompt).toContain(GUARD_RULE);
    }
    expect(buildPrompt(spec("converse"))).toContain(UNTRUSTED_RULE);
  });
});
