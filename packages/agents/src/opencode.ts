import type {
  AgentAdapter,
  ConfigCheck,
  Discovery,
  RunContext,
  RunResult,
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
import { LOCAL_PROVIDER, writeOpenCodeLocalConfig } from "./local";
import {
  addTokens,
  countOf,
  NO_TOKENS,
  usageField,
  type ModelTokens,
} from "./usage";

export interface OpenCodeConfig {
  readonly bin?: string;
  /** provider/model, as OpenCode expects. */
  readonly model?: string;
  readonly agent?: string;
  /**
   * Passes `--auto`, which approves every permission not explicitly denied
   * in OpenCode's own configuration. Off by default.
   */
  readonly autoApprove?: boolean;
}

/**
 * OpenCode through `opencode run --format json`, which prints one JSON event
 * per line. Built from OpenCode 1.18's documented flags; event handling is
 * deliberately loose (text parts become the summary, error events fail the
 * run) until a real run confirms the exact shapes.
 */
export class OpenCodeAdapter implements AgentAdapter {
  public readonly id = "opencode";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
  };

  public constructor(private readonly config: OpenCodeConfig = {}) {}

  private get bin() {
    return this.config.bin ?? "opencode";
  }

  public discover(): Promise<Discovery> {
    return discoverBinary(this.bin);
  }

  public validateConfig(config: Record<string, unknown>): ConfigCheck {
    if (
      config.model !== undefined &&
      !/^[^/\s]+\/\S+$/.test(String(config.model))
    ) {
      return { ok: false, problems: ["model must look like provider/model"] };
    }
    return { ok: true, problems: [] };
  }

  public async run(context: RunContext): Promise<RunResult> {
    let sessionId: string | undefined;
    let lastText = "";
    let error: string | undefined;
    // Each step's tokens and cost, as OpenCode reports them.
    let tokens: ModelTokens = NO_TOKENS;
    let cost = 0;
    // A local model: a provider config of Kado's own, in the run's scratch.
    const local = context.localModel
      ? await writeOpenCodeLocalConfig(context.localModel, context.scratchDir)
      : undefined;
    const model = context.localModel
      ? `${LOCAL_PROVIDER}/${context.localModel.model}`
      : (context.model ?? this.config.model);

    const processResult = await runProcess({
      ...processOptions(context),
      bin: this.bin,
      argv: [
        "run",
        "--format",
        "json",
        "--dir",
        context.workdir,
        ...(model ? ["--model", model] : []),
        ...(this.config.agent ? ["--agent", this.config.agent] : []),
        ...(this.config.autoApprove ? ["--auto"] : []),
        ...(context.resume ? ["--session", context.resume.sessionId] : []),
        "--",
        context.resume?.prompt ??
          buildPrompt(
            context.assignment,
            context.attachments,
            context.environment,
          ),
      ],
      cwd: context.workdir,
      signal: context.signal,
      env: { ...context.env, ...local?.env },
      onLine: (line) => {
        const event = parseJson(line);
        if (!event) return;
        if (typeof event.sessionID === "string") sessionId = event.sessionID;
        const part = (event.part ?? {}) as Record<string, unknown>;
        const type = String(event.type ?? part.type ?? "");
        if (type === "error") {
          error = String(
            (event.error as { message?: string } | undefined)?.message ??
              event.message ??
              "opencode reported an error",
          );
        } else if (type === "text" && typeof part.text === "string") {
          lastText = part.text;
        } else if (/^step[-_]finish$/.test(type)) {
          const used = (part.tokens ?? {}) as Record<string, unknown>;
          const cache = (used.cache ?? {}) as Record<string, unknown>;
          tokens = addTokens(tokens, {
            inputTokens: countOf(used.input),
            // Reasoning tokens are billed as output.
            outputTokens: countOf(used.output) + countOf(used.reasoning),
            cacheReadTokens: countOf(cache.read),
            cacheWriteTokens: countOf(cache.write),
          });
          cost +=
            typeof part.cost === "number" && part.cost > 0 ? part.cost : 0;
        } else if (type === "tool_use" || type === "tool") {
          context.emit({ type: "agent.tool", data: { name: part.tool } });
        }
      },
    });

    if (processResult.aborted) {
      return {
        status: "canceled",
        summary: "canceled",
        sessionId,
        ...usageField(model, tokens, cost),
      };
    }
    if (error || processResult.exitCode !== 0) {
      return {
        status: "failed",
        summary: truncate(
          error ??
            `opencode exited with ${processResult.exitCode ?? processResult.signal}: ${lastLines(processResult.stderrTail)}`,
        ),
        sessionId,
        ...usageField(model, tokens, cost),
      };
    }
    return {
      status: "completed",
      summary: finalSummary(
        lastText.trim() || "opencode finished",
        context.assignment,
      ),
      sessionId,
      ...usageField(model, tokens, cost),
    };
  }
}
