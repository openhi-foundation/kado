import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  AgentAdapter,
  ConfigCheck,
  Discovery,
  RunContext,
  RunResult,
  SessionFile,
} from "./adapter";
import { claudeInstallStatus } from "./claude-install";
import {
  buildPrompt,
  discoverBinary,
  lastLines,
  parseJson,
  processOptions,
  runProcess,
  finalSummary,
  truncate,
} from "./cli";
import { claudeLocalEnv } from "./local";
import { assertNoLinks, readFileNoFollow, writeFileNoFollow } from "./safe-fs";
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

export interface ClaudeCodeConfig {
  readonly bin?: string;
  readonly model?: string;
  /**
   * Defaults to acceptEdits: file edits proceed, anything else the profile
   * has not allowed is denied rather than prompted for.
   */
  readonly permissionMode?: (typeof CLAUDE_PERMISSION_MODES)[number];
  readonly allowedTools?: ReadonlyArray<string>;
}

/**
 * What Claude Code was denied, short enough to keep: the tool, and for a
 * command its first two words (`Bash: sudo apt-get`). The rest of a
 * command can hold a token, so it's never kept.
 */
export const deniedActions = (denials: unknown): Array<string> =>
  (Array.isArray(denials) ? denials : []).slice(0, 20).map((d) => {
    const { tool_name, tool_input } = (d ?? {}) as {
      tool_name?: unknown;
      tool_input?: { command?: unknown };
    };
    const tool = String(tool_name ?? "unknown");
    const command =
      typeof tool_input?.command === "string"
        ? tool_input.command.trim().split(/\s+/).slice(0, 2).join(" ")
        : "";
    return command ? `${tool}: ${command}` : tool;
  });

/**
 * Each Bash command starts at the worktree root, so a run never ends with
 * its shell in a subfolder. A repository's hooks run from the shell's
 * folder; one with a relative path (`.claude/usage.log`) fails from a
 * subfolder, the failure is saved in the session, and a resumed run then
 * spends its final message, which Kado posts, on the hook.
 */
export const CLAUDE_ENV = { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" };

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

/** Web tools a build run with the browser may not use: it browses only the app. */
export const BROWSER_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "WebFetch",
  "WebSearch",
];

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
 * The tools a run of each kind may not use, beyond its permission mode. A
 * QA run browses only the app, so it gets no web tools; a review or QA run
 * reads and never edits.
 */
export const KIND_DISALLOWED_TOOLS: Record<string, ReadonlyArray<string>> = {
  qa: ["Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"],
  review: ["Edit", "Write", "NotebookEdit"],
};

/**
 * The settings Kado passes with --settings: no attribution, and with a
 * guard hook, a PreToolUse hook on every tool that asks the worker first,
 * and a PostToolUse hook on every tool, so a host the egress proxy refused
 * stops the run by name and a member's message reaches the agent.
 * Settings given on the command line come before the repository's own, so
 * the repository can't turn the hook off.
 */
export const claudeSettings = (guardHook?: string): string =>
  JSON.stringify({
    ...NO_ATTRIBUTION,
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
  results: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | undefined => {
  if (results.length <= 1) return results[0];
  const last = results[results.length - 1]!;
  const add = (key: string) =>
    results.reduce(
      (n, r) => n + (typeof r[key] === "number" ? (r[key] as number) : 0),
      0,
    );
  const tokens = results.map((r) => tokensOf(r.usage));
  return {
    ...last,
    result: results
      .map((r) => String(r.result ?? "").trim())
      .filter(Boolean)
      .join("\n\n"),
    num_turns: add("num_turns"),
    duration_ms: add("duration_ms"),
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
    modelUsage: Object.assign(
      {},
      ...results.map((r) => (r.modelUsage ?? {}) as object),
    ),
    is_error: last.is_error === true,
    permission_denials: results.flatMap((r) =>
      Array.isArray(r.permission_denials) ? r.permission_denials : [],
    ),
  };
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

  public validateConfig(config: Record<string, unknown>): ConfigCheck {
    const problems: Array<string> = [];
    const mode = config.permissionMode;
    if (
      mode !== undefined &&
      !CLAUDE_PERMISSION_MODES.includes(
        mode as ClaudeCodeConfig["permissionMode"] & string,
      )
    ) {
      problems.push(
        `permissionMode must be one of ${CLAUDE_PERMISSION_MODES.join(", ")}`,
      );
    }
    if (mode === "plan") {
      problems.push(
        "permissionMode plan makes no changes; use it only for reports",
      );
    }
    return { ok: problems.length === 0, problems };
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
      ...(context.disallowedTools ?? []),
      ...(qa ? PLAYWRIGHT_DISALLOWED_TOOLS : []),
    ];
    const argv = [
      "-p",
      ...(context.resume ? ["--resume", context.resume.sessionId] : []),
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      this.config.permissionMode ?? "acceptEdits",
      // Kado is the author of its commits and PRs, like a person: no
      // co-author trailer or "Generated with" line when the agent commits.
      "--settings",
      claudeSettings(context.guardHook),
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
    const results: Array<Record<string, unknown>> = [];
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
      stdin:
        context.resume?.prompt ??
        buildPrompt(
          context.assignment,
          context.attachments,
          context.environment,
          context.qa,
        ),
      onLine: (line) => {
        const event = parseJson(line);
        if (!event) return;
        if (typeof event.session_id === "string") sessionId = event.session_id;
        if (event.type === "system" && event.subtype === "init") {
          context.emit({
            type: "agent.session",
            data: {
              model: event.model,
              version: event.claude_code_version,
            },
          });
        } else if (event.type === "assistant") {
          seen.see(event.message);
          // Tool names only: inputs can hold code or secrets.
          const content = (
            event.message as { content?: Array<Record<string, unknown>> }
          )?.content;
          for (const block of content ?? []) {
            if (block.type === "tool_use") {
              context.emit({ type: "agent.tool", data: { name: block.name } });
            }
          }
        } else if (event.type === "result") {
          results.push(event);
        }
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
      String(result.result ?? ""),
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
