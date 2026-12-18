import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { JsonValue } from "@kado/protocol";
import { z } from "zod";
import type {
  AgentAdapter,
  ConfigCheck,
  Discovery,
  RunContext,
  RunResult,
  SessionFile,
} from "./adapter";
import { checkConfig } from "./adapter";
import { claudeInstallStatus } from "./claude-install";
import {
  claudeCentralHookSettings,
  translateDisallowedToolsForClaude,
} from "./hooks/claude-shim";
import { DEFAULT_CENTRAL_HOOK_EVENTS } from "./hooks/protocol";
import {
  buildPrompt,
  discoverBinary,
  lastLines,
  parseJson,
  processOptions,
  runProcess,
  finalSummary,
  jsonText,
  truncate,
} from "./cli";
import { claudeLocalEnv } from "./local";
import { assertNoLinks, readFileNoFollow, writeFileNoFollow } from "./safe-fs";
import { CLAUDE_SKILL_GUARDRAILS } from "./skills";
import { StreamUsage, tokensOf, usageOfResult } from "./usage";

/** Where Claude Code keeps its settings and sessions. */
const claudeHome = () =>
  process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

export const CLAUDE_PERMISSION_MODES = [
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "dontAsk",
  "plan",
] as const;

export const ClaudeCodeConfig = z.strictObject({
  bin: z.string().optional(),
  model: z.string().optional(),
  /**
   * Defaults to acceptEdits: file edits proceed, anything else the profile
   * has not allowed is denied rather than prompted for.
   */
  permissionMode: z.enum(CLAUDE_PERMISSION_MODES).optional(),
  allowedTools: z.array(z.string()).readonly().optional(),
});
export type ClaudeCodeConfig = z.infer<typeof ClaudeCodeConfig>;

const ClaudeContentBlock = z.looseObject({
  type: z.string().optional().catch(undefined),
  name: JsonValue.optional(),
});

const ClaudeAssistantMessage = z.looseObject({
  id: z.string().optional().catch(undefined),
  model: z.string().optional().catch(undefined),
  usage: JsonValue.optional(),
  content: z.array(ClaudeContentBlock).catch([]),
});

const ClaudeResultFields = z.looseObject({
  num_turns: z.number().catch(0),
  duration_ms: z.number().catch(0),
  result: JsonValue.optional(),
  usage: JsonValue.optional(),
  modelUsage: z.record(z.string(), JsonValue).catch({}),
  is_error: z.boolean().catch(false),
  permission_denials: z.array(JsonValue).catch([]),
});

const ClaudeBaseLine = z.looseObject({
  session_id: z.string().optional().catch(undefined),
  type: z.string().optional().catch(undefined),
});

const ClaudeStreamEvent = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("system"),
    subtype: z.string().optional().catch(undefined),
    model: JsonValue.optional(),
    claude_code_version: JsonValue.optional(),
  }),
  z.looseObject({
    type: z.literal("assistant"),
    message: ClaudeAssistantMessage.optional().catch(undefined),
  }),
  z.looseObject({
    type: z.literal("result"),
  }),
]);

const Denial = z.object({
  tool_name: z.string().optional(),
  tool_input: z.object({ command: JsonValue.optional() }).optional(),
});

/**
 * What Claude Code was denied, short enough to keep: the tool, and for a
 * command its first two words (`Bash: sudo apt-get`). The rest of a
 * command can hold a token, so it's never kept.
 */
export const deniedActions = (denials: JsonValue | undefined): Array<string> =>
  (Array.isArray(denials) ? denials : []).slice(0, 20).map((d) => {
    const parsed = Denial.safeParse(d ?? {});
    const { tool_name, tool_input } = parsed.success ? parsed.data : {};
    const tool = tool_name ?? "unknown";
    const command = z
      .string()
      .catch("")
      .parse(tool_input?.command)
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .join(" ");
    return command ? `${tool}: ${command}` : tool;
  });

/**
 * Default environment flags for headless Claude Code runs (`2.1.345+`):
 * - `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`: keeps each Bash command at the
 *   worktree root so relative repo hooks do not fail from a subfolder.
 * - `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`: prevents `--resume` from halting on
 *   credential/account changes in non-interactive runs.
 * - `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK`: prevents automatic step-down to
 *   models outside `ModelProxy`'s grant allowlist (HTTP 403).
 * - `CLAUDE_CODE_MODEL_CATALOG=off`: skips remote catalog fetches behind egress
 *   proxies (avoids startup stalls).
 * - `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0`: preserves full system prompt on
 *   Bedrock inference profile IDs.
 * - `CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP=1`: recovers automatically from a
 *   damaged `~/.claude.json` in headless mode.
 */
export const CLAUDE_ENV = {
  CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
  CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_MODEL_CATALOG: "off",
  CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: "0",
  CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP: "1",
};

/**
 * The Playwright MCP server QA runs drive the browser with, published at
 * least two weeks before it was pinned. The worker image installs the same
 * version and names its command in KADO_PLAYWRIGHT_MCP; elsewhere npx
 * fetches it.
 */
export const PLAYWRIGHT_MCP_VERSION = "0.0.83";

/**
 * The MCP config for a QA run: Playwright, headless, with a profile kept in
 * memory, saving what it writes on its own to the screenshots folder. With
 * a secrets file, typing a secret's name types its value, and the value is
 * masked in everything the browser tool returns.
 */
export const playwrightMcpConfig = (
  screenshotsDir: string,
  command: string | undefined = process.env.KADO_PLAYWRIGHT_MCP,
  secretsFile?: string,
  allowedOrigins: ReadonlyArray<string> = [],
  /** A browser the worker already runs, reached over HTTP instead of spawned. */
  url?: string,
): string => {
  if (url) {
    return JSON.stringify({
      mcpServers: { playwright: { type: "http", url } },
    });
  }
  const [bin, ...pre] = command?.trim()
    ? command.trim().split(/\s+/)
    : ["npx", "-y", `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`];
  return JSON.stringify({
    mcpServers: {
      playwright: {
        command: bin,
        args: [
          ...pre,
          "--headless",
          "--isolated",
          "--no-webmcp",
          "--browser",
          "chromium",
          "--output-dir",
          screenshotsDir,
          ...(secretsFile ? ["--secrets", secretsFile] : []),
          // The app's own origins only, so the browser can't be sent
          // anywhere else.
          ...(allowedOrigins.length
            ? ["--allowed-origins", allowedOrigins.join(";")]
            : []),
        ],
      },
    },
  });
};

/** Claude Code settings that leave attribution out of commits and PRs. */
const NO_ATTRIBUTION = {
  includeCoAuthoredBy: false,
  attribution: { commit: "", pr: "" },
};

/**
 * Playwright MCP tools that execute arbitrary code or install binaries on the
 * browser host. Disallowed in every run that attaches the browser, in addition
 * to the worker guard's PreToolUse check.
 */
export const PLAYWRIGHT_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__playwright__browser_run_code",
  "mcp__playwright__browser_install",
];

/**
 * The settings Kado passes with --settings: no attribution, and with a
 * guard hook, a PreToolUse hook on every tool that asks the worker first,
 * and a PostToolUse hook on every tool, so a host the egress proxy refused
 * stops the run by name and a member's message reaches the agent.
 * Settings given on the command line come before the repository's own, so
 * the repository can't turn the hook off.
 */
export const claudeSettings = (
  guardHook?: string,
  skillGuardrails = false,
): string =>
  JSON.stringify({
    ...NO_ATTRIBUTION,
    ...(skillGuardrails ? CLAUDE_SKILL_GUARDRAILS : {}),
    ...(guardHook
      ? {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: guardHook, timeout: 120 }],
              },
            ],
            PostToolUse: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: guardHook, timeout: 30 }],
              },
            ],
          },
        }
      : {}),
  });

/**
 * A run's result events as one. A run has more than one when a background
 * command finishes after the agent answered and wakes it for another turn;
 * keeping only the last lost the report it had already written. The texts
 * are joined in order, tokens and turns are added up, and the cost is the
 * last one's, since Claude Code's `total_cost_usd` is already the running
 * total for the process. Errors and denials come from every turn.
 */
export const resultOfTurns = (
  results: ReadonlyArray<Record<string, JsonValue>>,
): Record<string, JsonValue> | undefined => {
  if (results.length <= 1) {
    return results[0];
  }

  const last = results[results.length - 1]!;
  const parsed = results.map((r) => ClaudeResultFields.parse(r));
  const tokens = parsed.map((r) => tokensOf(r.usage));
  const modelUsage: Record<string, JsonValue> = {};

  for (const r of parsed) {
    Object.assign(modelUsage, r.modelUsage);
  }

  return {
    ...last,
    result: parsed
      .map((r) => jsonText.parse(r.result).trim())
      .filter(Boolean)
      .join("\n\n"),
    num_turns: parsed.reduce((n, r) => n + r.num_turns, 0),
    duration_ms: parsed.reduce((n, r) => n + r.duration_ms, 0),
    usage: {
      input_tokens: tokens.reduce((n, t) => n + t.inputTokens, 0),
      output_tokens: tokens.reduce((n, t) => n + t.outputTokens, 0),
      cache_read_input_tokens: tokens.reduce(
        (n, t) => n + t.cacheReadTokens,
        0,
      ),
      cache_creation_input_tokens: tokens.reduce(
        (n, t) => n + t.cacheWriteTokens,
        0,
      ),
    },
    modelUsage,
    is_error: parsed.at(-1)?.is_error ?? false,
    permission_denials: parsed.flatMap((r) => r.permission_denials),
  };
};

const emitClaudeSession = (
  context: RunContext,
  event: Extract<z.infer<typeof ClaudeStreamEvent>, { type: "system" }>,
): void => {
  if (event.subtype !== "init") {
    return;
  }

  const data: Record<string, JsonValue> = {};

  if (event.model !== undefined) {
    data.model = event.model;
  }

  if (event.claude_code_version !== undefined) {
    data.version = event.claude_code_version;
  }

  context.emit({ type: "agent.session", data });
};

const emitToolBlock = (
  context: RunContext,
  block: z.infer<typeof ClaudeContentBlock>,
): void => {
  if (block.type !== "tool_use") {
    return;
  }

  const data: Record<string, JsonValue> = {};

  if (block.name !== undefined) {
    data.name = block.name;
  }

  context.emit({ type: "agent.tool", data });
};

const emitClaudeTools = (
  context: RunContext,
  event: Extract<z.infer<typeof ClaudeStreamEvent>, { type: "assistant" }>,
): void => {
  for (const block of event.message?.content ?? []) {
    emitToolBlock(context, block);
  }
};

const dispatchClaudeEvent = (
  raw: Record<string, JsonValue>,
  context: RunContext,
  acc: { seen: StreamUsage; results: Array<Record<string, JsonValue>> },
): void => {
  const parsed = ClaudeStreamEvent.safeParse(raw);

  if (!parsed.success) {
    return;
  }

  if (parsed.data.type === "system") {
    emitClaudeSession(context, parsed.data);

    return;
  }

  if (parsed.data.type === "assistant") {
    acc.seen.see(raw.message);
    emitClaudeTools(context, parsed.data);

    return;
  }

  acc.results.push(raw);
};

/**
 * Claude Code through its print mode with stream-json output. Verified
 * against Claude Code 2.1: the stream ends with a `result` event carrying
 * `is_error`, `result`, `session_id`, `permission_denials`, and what the
 * run cost (`total_cost_usd`, `usage`, `modelUsage`). Each assistant event
 * carries its message's usage, which is all a run cut short has.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  public readonly id = "claude";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
    qa: true,
    guardHooks: true,
    centralHooks: true,
    hookEvents: DEFAULT_CENTRAL_HOOK_EVENTS,
    contextInjection: true,
  };

  public constructor(private readonly config: ClaudeCodeConfig = {}) {}

  private get bin() {
    return this.config.bin ?? process.env.KADO_CLAUDE_BIN ?? "claude";
  }

  public async discover(): Promise<Discovery> {
    const install = claudeInstallStatus();
    // The installed copy sits in the tool cache, which agents can write to:
    // don't execute it here, in the worker, to ask its version.
    if (install?.state === "installed" && !this.config.bin) {
      return {
        installed: true,
        version: install.version,
        detail: install.detail,
      };
    }
    const found = await discoverBinary(this.bin);
    if (found.installed || !install) return found;
    return { ...found, detail: install.detail };
  }

  public validateConfig(config: Record<string, JsonValue>): ConfigCheck {
    const check = checkConfig(ClaudeCodeConfig, config);
    if (!check.ok) {
      return check;
    }

    if (config.permissionMode === "plan") {
      return {
        ok: false,
        problems: [
          "permissionMode plan makes no changes; use it only for reports",
        ],
      };
    }

    return check;
  }

  public async run(context: RunContext): Promise<RunResult> {
    // A QA run, or a build the coordinator gave the browser.
    const qa = context.qa;
    const allowed = [
      ...(this.config.allowedTools ?? []),
      ...(context.allowedTools ?? []),
      // The browser's tools, which a QA run is for.
      ...(qa ? ["mcp__playwright"] : []),
    ];
    const disallowed = [
      ...new Set([
        ...(context.disallowedTools ?? []),
        ...(context.activePhase
          ? translateDisallowedToolsForClaude(
              context.activePhase.permissions.disallowedTools,
              context.activePhase.permissions,
            )
          : []),
        ...(qa ? PLAYWRIGHT_DISALLOWED_TOOLS : []),
      ]),
    ];
    const settingsJson = context.hookEndpoint
      ? claudeCentralHookSettings(
          context.hookEndpoint,
          NO_ATTRIBUTION,
          context.skillsMaterialized,
        )
      : claudeSettings(context.guardHook, context.skillsMaterialized);
    const argv = [
      "-p",
      ...(context.resume
        ? ["--resume", context.resume.sessionId, "--allow-account-switch"]
        : []),
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      this.config.permissionMode ?? "acceptEdits",
      // Kado is the author of its commits and PRs, like a person: no
      // co-author trailer or "Generated with" line when the agent commits.
      "--settings",
      settingsJson,
      // The target repo's .claude/settings.json (deny rules, hooks) is not
      // Kado's: load user settings only. CLAUDE.md and --settings still load.
      "--setting-sources",
      "user",
      ...((context.localModel?.model ?? context.model ?? this.config.model)
        ? [
            "--model",
            (context.localModel?.model ?? context.model ?? this.config.model)!,
          ]
        : []),
      ...(allowed.length ? ["--allowedTools", ...allowed] : []),
      ...(disallowed.length ? ["--disallowedTools", ...disallowed] : []),
      // The request's images sit outside the workspace; let it read them.
      ...(context.attachments ? ["--add-dir", context.attachments.dir] : []),
      ...(context.screenshotsDir && !qa
        ? ["--add-dir", context.screenshotsDir]
        : []),
      // QA: the browser, and only it, from Kado's own MCP config; the
      // screenshots folder sits outside the workspace.
      ...(qa
        ? [
            "--mcp-config",
            playwrightMcpConfig(
              qa.screenshotsDir,
              undefined,
              qa.secretsFile,
              qa.allowedOrigins,
              qa.mcpUrl,
            ),
            "--strict-mcp-config",
            "--add-dir",
            qa.screenshotsDir,
          ]
        : []),
    ];

    // A background command finishing wakes the agent for another turn, and
    // each turn ends with its own result event: all of them are the run.
    const results: Array<Record<string, JsonValue>> = [];
    let sessionId: string | undefined;
    const seen = new StreamUsage();

    const processResult = await runProcess({
      ...processOptions(context),
      bin: this.bin,
      argv,
      cwd: context.workdir,
      signal: context.signal,
      env: {
        ...context.env,
        ...CLAUDE_ENV,
        // A local Anthropic-compatible server.
        ...(context.localModel ? claudeLocalEnv(context.localModel) : {}),
      },
      stdin: context.resume?.prompt ?? buildPrompt(context),
      onLine: (line) => {
        const raw = parseJson(line);

        if (!raw) {
          return;
        }

        const base = ClaudeBaseLine.safeParse(raw);

        if (base.success && base.data.session_id) {
          sessionId = base.data.session_id;
        }

        dispatchClaudeEvent(raw, context, { seen, results });
      },
    });

    // Canceled or stopped at the time limit, the run still cost something:
    // its result's totals when it got that far, else what the stream showed.
    const result = resultOfTurns(results);
    const usage = result ? usageOfResult(result, seen) : seen.usage();
    const withUsage = usage ? { usage } : {};
    if (processResult.aborted) {
      return {
        status: "canceled",
        summary: "canceled",
        sessionId,
        ...withUsage,
      };
    }
    if (!result) {
      return {
        status: "failed",
        summary: truncate(
          `claude exited with ${processResult.exitCode ?? processResult.signal} and no result: ${lastLines(processResult.stderrTail)}`,
        ),
        sessionId,
        ...withUsage,
      };
    }

    context.emit({
      type: "agent.result",
      data: {
        turns: result.num_turns,
        durationMs: result.duration_ms,
        ...(usage?.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
      },
    });
    const summary = finalSummary(
      jsonText.parse(result.result),
      context.assignment,
    );
    if (result.is_error === true) {
      return {
        status: "failed",
        summary: summary || "claude reported an error",
        sessionId,
        ...withUsage,
      };
    }
    // A repository's own settings can deny commands (openhi denies sudo,
    // rm, curl and more), and that holds in any permission mode. The agent
    // works around a denial and says in its summary what it couldn't run,
    // so a denial doesn't fail a run that finished. Which ones were denied
    // is kept for whoever looks into the run.
    const denied = deniedActions(result.permission_denials);
    if (denied.length) {
      context.emit({ type: "agent.denied", data: { actions: denied } });
    }
    return { status: "completed", summary, sessionId, ...withUsage };
  }

  /**
   * Claude Code keeps a session as one file under its projects folder. The
   * agent can write there, so a symlink is never followed: it could point
   * at the worker's own files.
   */
  public async exportSession(sessionId: string): Promise<Array<SessionFile>> {
    const base = dirname(claudeHome());
    const projects = join(claudeHome(), "projects");
    await assertNoLinks(base, projects);
    for (const dir of await readdir(projects).catch(() => [])) {
      const path = join(projects, dir, `${sessionId}.jsonl`);
      const content = await readFileNoFollow(base, path).catch(() => undefined);
      if (content) return [{ path: `${sessionId}.jsonl`, content }];
    }
    return [];
  }

  /**
   * Put the session file where Claude Code looks for this workdir's
   * sessions: its path with every character other than letters and digits
   * turned into a dash.
   */
  public async importSession(
    _sessionId: string,
    files: ReadonlyArray<SessionFile>,
    workdir: string,
  ): Promise<void> {
    const dir = join(
      claudeHome(),
      "projects",
      workdir.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    for (const file of files) {
      await writeFileNoFollow(
        dirname(claudeHome()),
        join(dir, basename(file.path)),
        file.content,
      );
    }
  }
}
