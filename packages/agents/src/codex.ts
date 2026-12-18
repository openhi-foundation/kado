import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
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
import { checkConfig, READ_ONLY_DISALLOWED_TOOLS } from "./adapter";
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
import {
  codexSandboxForPhase,
  writeCodexHooksConfig,
} from "./hooks/codex-shim";
import { DEFAULT_CENTRAL_HOOK_EVENTS } from "./hooks/protocol";
import {
  assertNoLinks,
  copyDirNoFollow,
  readFileNoFollow,
  writeFileNoFollow,
} from "./safe-fs";
import { agentEnv, reapSandbox, sandboxedCommand } from "./sandbox";
import type { AgentSandbox } from "./sandbox";
import type { ModelTokens } from "./usage";
import { addTokens, countOf, NO_TOKENS, usageField } from "./usage";

const exec = promisify(execFile);

export const CODEX_SANDBOXES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;

export const CodexConfig = z.strictObject({
  bin: z.string().optional(),
  model: z.string().optional(),
  /** Defaults to workspace-write: Codex may edit the worktree only. */
  sandbox: z.enum(CODEX_SANDBOXES).optional(),
});
export type CodexConfig = z.infer<typeof CodexConfig>;

const WRITE_DISALLOWED_TOOL_NAMES = new Set<string>([
  ...READ_ONLY_DISALLOWED_TOOLS.map((t) => t.toLowerCase()),
  "patch",
]);

const CodexUsage = z.looseObject({
  input_tokens: JsonValue.optional(),
  cached_input_tokens: JsonValue.optional(),
  output_tokens: JsonValue.optional(),
});

const CodexEvent = z.looseObject({
  type: JsonValue.optional(),
  thread_id: z.string().optional().catch(undefined),
  session_id: z.string().optional().catch(undefined),
  usage: CodexUsage.optional().catch(undefined),
  item: z
    .looseObject({ type: JsonValue.optional() })
    .optional()
    .catch(undefined),
  msg: z
    .looseObject({
      type: JsonValue.optional(),
      session_id: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/** Where Codex keeps its settings and sessions. */
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");

const codexTurnTokens = (usage: z.infer<typeof CodexUsage>) => {
  const cached = countOf(usage.cached_input_tokens);

  return {
    inputTokens: Math.max(0, countOf(usage.input_tokens) - cached),
    outputTokens: countOf(usage.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
};

const codexRawKind = (
  event: z.infer<typeof CodexEvent>,
): JsonValue | undefined => event.item?.type ?? event.msg?.type ?? event.type;

const codexEventKind = (event: z.infer<typeof CodexEvent>): string =>
  jsonText.parse(codexRawKind(event)) || "unknown";

const codexSessionOf = (
  event: z.infer<typeof CodexEvent>,
): string | undefined =>
  event.thread_id ?? event.session_id ?? event.msg?.session_id;

const codexCompletedTokens = (
  event: z.infer<typeof CodexEvent>,
): ModelTokens | undefined =>
  event.type === "turn.completed" && event.usage
    ? codexTurnTokens(event.usage)
    : undefined;

const parseCodexLine = (
  line: string,
): z.infer<typeof CodexEvent> | undefined => {
  const raw = parseJson(line);
  const parsed = raw ? CodexEvent.safeParse(raw) : undefined;

  return parsed?.success ? parsed.data : undefined;
};

/**
 * Codex through `codex exec`. Core flags (`--json`, `-C`, `--sandbox`, `-c`,
 * `--output-last-message`, stdin `-`) work across old (0.8) and current
 * (0.177+) releases; `resume` and central-hook runs
 * (`--dangerously-bypass-hook-trust`) target newer releases (0.173.0+).
 * Events provide type, session id, and `turn.completed` usage, while the final
 * summary comes from the last-message file.
 */
export class CodexAdapter implements AgentAdapter {
  public readonly id = "codex";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
    centralHooks: true,
    hookEvents: DEFAULT_CENTRAL_HOOK_EVENTS,
    contextInjection: true,
  };

  public constructor(private readonly config: CodexConfig = {}) {}

  private get bin() {
    return this.config.bin ?? "codex";
  }

  /**
   * Even `codex --version` writes into CODEX_HOME (tmp/arg0-linux). The
   * worker probes as its own user, so in Kado's image that would leave a
   * folder in the agent's home the agent can't clear, and every later run's
   * home reset fails. The probe gets a home of its own instead.
   */
  public async discover(): Promise<Discovery> {
    const home = await mkdtemp(join(tmpdir(), "kado-codex-probe-"));
    try {
      return await discoverBinary(this.bin, ["--version"], {
        CODEX_HOME: home,
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  public validateConfig(config: Record<string, JsonValue>): ConfigCheck {
    return checkConfig(CodexConfig, config);
  }

  public async run(context: RunContext): Promise<RunResult> {
    // Codex writes its last message here: in the run's scratch folder,
    // which the sandbox user can write to, when there is one.
    const scratch = await mkdtemp(
      join(context.scratchDir ?? tmpdir(), "kado-codex-"),
    );
    if (context.sandbox) {
      await chmod(scratch, 0o2770);
    }
    const lastMessage = join(scratch, "last-message.txt");
    let failed = false;
    let sessionId: string | undefined;
    // Each turn's usage, which Codex reports as its input (cached part
    // included) and output.
    let tokens = NO_TOKENS;
    const model = context.model ?? this.config.model;
    const effectiveSandbox = codexSandboxForPhase(
      this.config.sandbox ?? "workspace-write",
      context.activePhase?.permissions,
    );
    const sourceCodexHome = context.env?.CODEX_HOME ?? codexHome();
    let isolatedCodexHome: string | undefined;

    const blocksWrites = (context.disallowedTools ?? []).some((tool) =>
      WRITE_DISALLOWED_TOOL_NAMES.has(tool.toLowerCase()),
    );
    const sandbox = blocksWrites ? "read-only" : effectiveSandbox;
    const useKadoProvider =
      context.modelCredentials === "proxy" ||
      Boolean(context.env?.OPENAI_BASE_URL);

    try {
      if (context.hookEndpoint) {
        isolatedCodexHome = join(scratch, "codex-home");
        await mkdir(isolatedCodexHome, { recursive: true });
        await chmod(isolatedCodexHome, context.sandbox ? 0o3770 : 0o700);
        await copyCodexConfigFiles({
          sourceCodexHome,
          scratch,
          isolatedCodexHome,
          sandbox: Boolean(context.sandbox),
          skipAuth: context.modelCredentials === "proxy",
        });
        if (context.resume) {
          // Only hydrate sessions/, never state_*.sqlite* (state_5.sqlite caches stale absolute rollout_path).
          await copyDirNoFollow({
            sourceBase: dirname(sourceCodexHome),
            source: join(sourceCodexHome, "sessions"),
            targetBase: scratch,
            target: join(isolatedCodexHome, "sessions"),
            fileMode: context.sandbox ? 0o660 : undefined,
            dirMode: context.sandbox ? 0o2770 : undefined,
            skipSymlinks: true,
            ignoreMissing: true,
          });
        }
        await writeCodexHooksConfig(isolatedCodexHome, context.hookEndpoint);
      }
      const processResult = await runProcess({
        ...processOptions(context),
        bin: this.bin,
        argv: [
          "exec",
          "--json",
          "-C",
          context.workdir,
          "--sandbox",
          sandbox,
          "-c",
          'approval_policy="never"',
          ...(context.skillsMaterialized
            ? ["-c", "omit_skill_descriptions=false"]
            : []),
          ...(useKadoProvider
            ? [
                "-c",
                'model_provider="kado_openai"',
                "-c",
                'model_providers.kado_openai.name="OpenAI"',
                ...(context.env?.OPENAI_BASE_URL
                  ? [
                      "-c",
                      `model_providers.kado_openai.base_url=${JSON.stringify(context.env.OPENAI_BASE_URL)}`,
                    ]
                  : []),
                "-c",
                `model_providers.kado_openai.env_key=${JSON.stringify(
                  context.env?.CODEX_API_KEY ||
                    (context.modelCredentials !== "proxy" &&
                      process.env.CODEX_API_KEY)
                    ? "CODEX_API_KEY"
                    : "OPENAI_API_KEY",
                )}`,
                "-c",
                'model_providers.kado_openai.wire_api="responses"',
                "-c",
                "model_providers.kado_openai.supports_websockets=false",
              ]
            : []),
          // The workspace-write sandbox can't write outside the workspace.
          ...(context.screenshotsDir && !context.qa
            ? ["--add-dir", context.screenshotsDir]
            : []),
          "--output-last-message",
          lastMessage,
          ...((context.model ?? this.config.model)
            ? ["--model", (context.model ?? this.config.model)!]
            : []),
          ...(context.hookEndpoint ? ["--dangerously-bypass-hook-trust"] : []),
          // Newer releases resume a session; older ones fail here, and the
          // worker starts afresh with the question and answer instead.
          ...(context.resume ? ["resume", context.resume.sessionId] : []),
          "-",
        ],
        cwd: context.workdir,
        signal: context.signal,
        env: isolatedCodexHome
          ? { ...context.env, CODEX_HOME: isolatedCodexHome }
          : context.env,
        stdin: context.resume?.prompt ?? buildPrompt(context),
        onLine: (line) => {
          const event = parseCodexLine(line);

          if (!event) {
            return;
          }

          sessionId = codexSessionOf(event) ?? sessionId;
          const turn = codexCompletedTokens(event);

          if (turn) {
            tokens = addTokens(tokens, turn);
          }

          const kind = codexEventKind(event);

          if (/error|fail/i.test(kind)) {
            failed = true;
          }
          if (/exec|patch|tool|command|file/i.test(kind)) {
            context.emit({ type: "agent.tool", data: { name: kind } });
          }
        },
      });

      if (processResult.aborted) {
        return {
          status: "canceled",
          summary: "canceled",
          sessionId,
          ...usageField(model, tokens),
        };
      }
      // Never through a symlink the agent left: it could point at the
      // worker's own files, and the summary is posted.
      const summary = finalSummary(
        (
          (await readFileNoFollow(
            context.scratchDir ?? tmpdir(),
            lastMessage,
          ).catch(() => undefined)) ?? ""
        )
          .toString("utf8")
          .trim(),
        context.assignment,
      );
      if (processResult.exitCode !== 0 || (failed && !summary)) {
        return {
          status: "failed",
          summary: truncate(
            summary ||
              `codex exited with ${processResult.exitCode ?? processResult.signal}: ${lastLines(processResult.stderrTail)}`,
          ),
          sessionId,
          ...usageField(model, tokens),
        };
      }
      return {
        status: "completed",
        summary: summary || "codex finished",
        sessionId,
        ...usageField(model, tokens),
      };
    } finally {
      try {
        if (isolatedCodexHome) {
          await syncCodexSessions(
            scratch,
            isolatedCodexHome,
            sourceCodexHome,
          ).catch(() => undefined);
        }
      } finally {
        await removeScratchDir(scratch, context.sandbox);
      }
    }
  }

  /** Codex keeps a session as a rollout file under its sessions folder. */
  public async exportSession(sessionId: string): Promise<Array<SessionFile>> {
    const base = dirname(codexHome());
    const root = join(codexHome(), "sessions");
    await assertNoLinks(base, root);
    const found: Array<SessionFile> = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(
        () => [],
      )) {
        const path = join(dir, entry.name);
        const relative = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path, relative);
        } else if (entry.isFile() && entry.name.includes(sessionId)) {
          const content = await readFileNoFollow(base, path);
          if (content) {
            found.push({ path: relative, content });
          }
        }
      }
    };
    await walk(root, "");
    return found;
  }

  public async importSession(
    _sessionId: string,
    files: ReadonlyArray<SessionFile>,
  ): Promise<void> {
    const root = join(codexHome(), "sessions");
    for (const file of files) {
      const path = join(root, file.path);
      if (!path.startsWith(root)) {
        continue;
      }
      await writeFileNoFollow(dirname(codexHome()), path, file.content);
    }
  }
}

interface CopyCodexConfigOptions {
  readonly sourceCodexHome: string;
  readonly scratch: string;
  readonly isolatedCodexHome: string;
  readonly sandbox: boolean;
  readonly skipAuth: boolean;
}

const copyCodexConfigFile = async (
  file: "auth.json" | "config.toml",
  options: CopyCodexConfigOptions,
): Promise<void> => {
  const content = await readFileNoFollow(
    dirname(options.sourceCodexHome),
    join(options.sourceCodexHome, file),
  );

  if (content === undefined) {
    return;
  }

  const dest = join(options.isolatedCodexHome, file);
  const mode =
    file === "auth.json" ? (options.sandbox ? 0o640 : 0o600) : undefined;

  await writeFileNoFollow(options.scratch, dest, content, { mode });
};

const copyCodexConfigFiles = async (
  options: CopyCodexConfigOptions,
): Promise<void> => {
  const files = options.skipAuth
    ? (["config.toml"] as const)
    : (["auth.json", "config.toml"] as const);

  for (const file of files) {
    await copyCodexConfigFile(file, options);
  }
};

/**
 * Remove a run's scratch folder without clobbering the completed `RunResult`.
 * When `sandbox` is active, the agent process (running as `sandbox.user`)
 * may leave `0700` subdirectories anywhere inside `scratch` (such as
 * `tmp/arg0-linux`) that the worker cannot traverse or unlink directly; fall
 * back to `sandbox.user` to clear `scratch` before retrying `rm`.
 */
const removeScratchDir = async (
  scratch: string,
  sandbox: AgentSandbox | undefined,
): Promise<void> => {
  try {
    await rm(scratch, { recursive: true, force: true });

    return;
  } catch {
    if (!sandbox) {
      return;
    }
  }

  const cmd = sandboxedCommand(
    sandbox,
    "/bin/sh",
    [
      "-c",
      'find "$1" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf -- "$1"',
      "kado-rm-codex-home",
      scratch,
    ],
    undefined,
  );

  try {
    await exec(cmd.bin, cmd.argv, {
      timeout: 10_000,
      env: agentEnv({ base: {}, sandbox }),
    });
  } catch {
    await reapSandbox(sandbox).catch(() => undefined);
  }

  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
};

/**
 * Copy regular rollout files created inside an isolated `CODEX_HOME/sessions`
 * back into `sourceCodexHome/sessions` without following symlinks.
 */
const syncCodexSessions = async (
  scratch: string,
  isolatedCodexHome: string,
  sourceCodexHome: string,
): Promise<void> => {
  await copyDirNoFollow({
    sourceBase: scratch,
    source: join(isolatedCodexHome, "sessions"),
    targetBase: dirname(sourceCodexHome),
    target: join(sourceCodexHome, "sessions"),
    skipSymlinks: true,
    ignoreMissing: true,
  });
};
