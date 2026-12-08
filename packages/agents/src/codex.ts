import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentAdapter,
  ConfigCheck,
  Discovery,
  RunContext,
  RunResult,
  SessionFile,
} from "./adapter";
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
import { assertNoLinks, readFileNoFollow, writeFileNoFollow } from "./safe-fs";
import { addTokens, countOf, NO_TOKENS, usageField } from "./usage";

export const CODEX_SANDBOXES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;

export interface CodexConfig {
  readonly bin?: string;
  readonly model?: string;
  /** Defaults to workspace-write: Codex may edit the worktree only. */
  readonly sandbox?: (typeof CODEX_SANDBOXES)[number];
}

/** Where Codex keeps its settings and sessions. */
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");

/**
 * Codex through `codex exec`. Uses only flags present in both old (0.8) and
 * current (0.164) releases: `--json`, `-C`, `--sandbox`, and
 * `--output-last-message`, with the prompt on stdin. The JSONL event shape
 * changed between releases, so events are read for their type only and the
 * summary comes from the last-message file.
 */
export class CodexAdapter implements AgentAdapter {
  public readonly id = "codex";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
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
    const home = join(tmpdir(), `kado-codex-probe-${process.getuid?.() ?? 0}`);
    await mkdir(home, { recursive: true, mode: 0o700 });
    return discoverBinary(this.bin, ["--version"], { CODEX_HOME: home });
  }

  public validateConfig(config: Record<string, unknown>): ConfigCheck {
    const sandbox = config.sandbox;
    if (
      sandbox !== undefined &&
      !CODEX_SANDBOXES.includes(sandbox as CodexConfig["sandbox"] & string)
    ) {
      return {
        ok: false,
        problems: [`sandbox must be one of ${CODEX_SANDBOXES.join(", ")}`],
      };
    }
    return { ok: true, problems: [] };
  }

  public async run(context: RunContext): Promise<RunResult> {
    // Codex writes its last message here: in the run's scratch folder,
    // which the sandbox user can write to, when there is one.
    const scratch = await mkdtemp(
      join(context.scratchDir ?? tmpdir(), "kado-codex-"),
    );
    if (context.sandbox) await chmod(scratch, 0o2770);
    const lastMessage = join(scratch, "last-message.txt");
    let failed = false;
    let sessionId: string | undefined;
    // Each turn's usage, which Codex reports as its input (cached part
    // included) and output.
    let tokens = NO_TOKENS;
    const model = context.model ?? this.config.model;

    try {
      const processResult = await runProcess({
        ...processOptions(context),
        bin: this.bin,
        argv: [
          "exec",
          "--json",
          "-C",
          context.workdir,
          "--sandbox",
          this.config.sandbox ?? "workspace-write",
          "--output-last-message",
          lastMessage,
          ...((context.model ?? this.config.model)
            ? ["--model", (context.model ?? this.config.model)!]
            : []),
          // Newer releases resume a session; older ones fail here, and the
          // worker starts afresh with the question and answer instead.
          ...(context.resume ? ["resume", context.resume.sessionId] : []),
          "-",
        ],
        cwd: context.workdir,
        signal: context.signal,
        env: context.env,
        stdin:
          context.resume?.prompt ??
          buildPrompt(
            context.assignment,
            context.attachments,
            context.environment,
          ),
        onLine: (line) => {
          const event = parseJson(line);
          if (!event) return;
          const id =
            event.thread_id ??
            event.session_id ??
            (event.msg as { session_id?: unknown } | undefined)?.session_id;
          if (typeof id === "string") sessionId = id;
          const used = event.usage as Record<string, unknown> | undefined;
          if (event.type === "turn.completed" && used) {
            const cached = countOf(used.cached_input_tokens);
            tokens = addTokens(tokens, {
              inputTokens: Math.max(0, countOf(used.input_tokens) - cached),
              outputTokens: countOf(used.output_tokens),
              cacheReadTokens: cached,
              cacheWriteTokens: 0,
            });
          }
          // Current releases nest the action in item.type; 0.8 used msg.type.
          const kind = String(
            (event.item as { type?: string } | undefined)?.type ??
              (event.msg as { type?: string } | undefined)?.type ??
              event.type ??
              "unknown",
          );
          if (/error|fail/i.test(kind)) failed = true;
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
      await rm(scratch, { recursive: true, force: true });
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
          if (content) found.push({ path: relative, content });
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
      if (!path.startsWith(root)) continue;
      await writeFileNoFollow(dirname(codexHome()), path, file.content);
    }
  }
}
