import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JsonValue } from "@kado/protocol";
import { z } from "zod";
import type {
  AgentAdapter,
  ConfigCheck,
  Discovery,
  RunContext,
  RunResult,
} from "./adapter";
import { checkConfig } from "./adapter";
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
import {
  OpenCodePermissionRule,
  openCodePhasePermissions,
} from "./hooks/opencode-shim";
import { DEFAULT_CENTRAL_HOOK_EVENTS } from "./hooks/protocol";
import { LOCAL_PROVIDER, writeOpenCodeLocalConfig } from "./local";
import {
  addTokens,
  countOf,
  NO_TOKENS,
  usageField,
  type ModelTokens,
} from "./usage";

export const OpenCodeConfig = z.strictObject({
  bin: z.string().optional(),
  /** provider/model, as OpenCode expects. */
  model: z
    .string()
    .regex(/^[^/\s]+\/\S+$/, "model must look like provider/model")
    .optional(),
  agent: z.string().optional(),
  /**
   * Passes `--auto`, which approves every permission not explicitly denied
   * in OpenCode's own configuration. Off by default.
   */
  autoApprove: z.boolean().optional(),
  /** Backoff delays (ms) for retrying transient upstream model errors. */
  retryDelaysMs: z
    .array(z.number().nonnegative().max(60_000))
    .max(10)
    .optional(),
  /** OpenCode plugin API generation (constrained to V2 setup(ctx) plugins). */
  pluginApi: z.literal("v2").optional(),
});
export type OpenCodeConfig = z.infer<typeof OpenCodeConfig>;

const nonEmpty = (value: string | undefined): string | undefined =>
  value && value.length > 0 ? value : undefined;

const OpenCodeErrorDetail = z.looseObject({
  name: z.string().optional().catch(undefined),
  type: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  data: z
    .looseObject({ message: z.string().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

const OpenCodeTokens = z.looseObject({
  input: JsonValue.optional(),
  output: JsonValue.optional(),
  reasoning: JsonValue.optional(),
  cache: z
    .looseObject({
      read: JsonValue.optional(),
      write: JsonValue.optional(),
    })
    .optional()
    .catch(undefined),
});

const OpenCodePart = z.looseObject({
  type: z.string().optional().catch(undefined),
  text: z.string().optional().catch(undefined),
  tool: JsonValue.optional(),
  cost: z.number().optional().catch(undefined),
  tokens: OpenCodeTokens.optional().catch(undefined),
});

const OpenCodeBaseLine = z.looseObject({
  sessionID: z.string().optional().catch(undefined),
  type: z.string().optional().catch(undefined),
  part: OpenCodePart.optional().catch(undefined),
  error: OpenCodeErrorDetail.optional().catch(undefined),
  message: z.string().optional().catch(undefined),
});

const OpenCodeEvent = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("error"),
    error: OpenCodeErrorDetail.optional().catch(undefined),
    message: z.string().optional().catch(undefined),
  }),
  z.looseObject({
    type: z.literal("text"),
    part: OpenCodePart.optional().catch(undefined),
  }),
  z.looseObject({
    type: z.enum(["step_finish", "step-finish"]),
    part: OpenCodePart.optional().catch(undefined),
  }),
  z.looseObject({
    type: z.enum(["tool_use", "tool"]),
    part: OpenCodePart.optional().catch(undefined),
  }),
]);

const formatKindMessage = (
  kind: string | undefined,
  msg: string | undefined,
): string | undefined => {
  if (msg && kind && msg !== kind) {
    return `${kind}: ${msg}`;
  }

  return msg ?? kind;
};

const formatDetailError = (
  detail: z.infer<typeof OpenCodeErrorDetail>,
): string | undefined => {
  const dataMsg = nonEmpty(detail.data?.message);

  if (dataMsg) {
    return dataMsg;
  }

  const kind = nonEmpty(detail.type) ?? nonEmpty(detail.name);

  return formatKindMessage(kind, nonEmpty(detail.message));
};

const formatOpenCodeError = (
  detail: z.infer<typeof OpenCodeErrorDetail> | undefined,
  topMessage: string | undefined,
): string =>
  (detail ? formatDetailError(detail) : undefined) ??
  nonEmpty(topMessage) ??
  "opencode reported an error";

const isOutsideWorkdir = (workdir: string, targetDir: string): boolean => {
  const rel = relative(resolve(workdir), resolve(targetDir));

  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

const attachmentAllowDir = (context: RunContext): Array<string> => {
  const dir = context.attachments?.dir;

  return dir && isOutsideWorkdir(context.workdir, dir) ? [dir] : [];
};

const externalAllowPatterns = (context: RunContext): Array<string> => {
  const dirs = [
    ...(context.screenshotsDir && !context.qa ? [context.screenshotsDir] : []),
    ...attachmentAllowDir(context),
  ];

  return [...new Set(dirs.map((d) => `${d.replace(/\/+$/, "")}/**`))];
};

/**
 * OpenCode V2 through `opencode run --standalone --format json`, which prints
 * one JSON event per line. Uses `--standalone` so each run gets an isolated
 * server with its own `OPENCODE_CONFIG_CONTENT` and proxy environment rather
 * than attaching to a shared daemon.
 */
export class OpenCodeAdapter implements AgentAdapter {
  public readonly id = "opencode";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
    centralHooks: true,
    hookEvents: DEFAULT_CENTRAL_HOOK_EVENTS,
    contextInjection: true,
    pluginDriven: true,
  };

  public constructor(private readonly config: OpenCodeConfig = {}) {}

  private get bin() {
    return this.config.bin ?? "opencode";
  }

  public get pluginApi(): "v2" {
    return "v2";
  }

  /**
   * Even `opencode --version` writes logs and cache files under XDG_* dirs.
   * Use a unique temporary directory per probe and clean it up in `finally`
   * so another local user cannot pre-create untrusted XDG config or symlinks.
   */
  public async discover(): Promise<Discovery> {
    const base = await mkdtemp(join(tmpdir(), "kado-opencode-probe-"));
    const data = join(base, "data");
    const state = join(base, "state");
    const config = join(base, "config");
    const cache = join(base, "cache");
    try {
      for (const dir of [data, state, config, cache]) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }
      return await discoverBinary(this.bin, ["--version"], {
        XDG_DATA_HOME: data,
        XDG_STATE_HOME: state,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
        OPENCODE_LOG_LEVEL: "fatal",
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  public validateConfig(config: Record<string, JsonValue>): ConfigCheck {
    return checkConfig(OpenCodeConfig, config);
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

    const retryDelays = this.config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const basePrompt = context.resume?.prompt ?? buildPrompt(context);
    const runEnv = {
      ...context.env,
      ...local?.env,
      // LSP servers and an unbounded file watcher exhaust memory in worker
      // containers (OOM SIGKILL), so both are disabled/limited. A build run's
      // screenshots folder lies outside the workspace, where opencode would
      // otherwise ask before writing (and no one answers). Inline config
      // merges over the other config files.
      OPENCODE_CONFIG_CONTENT: withRuntimeLimits(
        context.env?.OPENCODE_CONFIG_CONTENT,
        externalAllowPatterns(context),
        context.disallowedTools,
        context.hookEndpoint?.openCodePluginPath,
        openCodePhasePermissions(context.activePhase?.permissions),
      ),
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
    };

    let processResult!: Awaited<ReturnType<typeof runProcess>>;
    let activeSession = context.resume?.sessionId;
    let sawProgress = false;
    for (let attempt = 0; ; attempt++) {
      error = undefined;
      lastText = "";
      let attemptProgress = false;
      const prompt =
        attempt === 0 || !activeSession || !sawProgress
          ? basePrompt
          : "Continue from where the upstream model request was interrupted.";
      processResult = await runProcess({
        ...processOptions(context),
        bin: this.bin,
        argv: [
          "run",
          "--standalone",
          "--format",
          "json",
          ...(model ? ["--model", model] : []),
          ...(this.config.agent ? ["--agent", this.config.agent] : []),
          ...(this.config.autoApprove ? ["--auto"] : []),
          ...(activeSession ? ["--session", activeSession] : []),
          "--",
          prompt,
        ],
        cwd: context.workdir,
        signal: context.signal,
        env: runEnv,
        onLine: (line) => {
          const raw = parseJson(line);
          if (!raw) {
            return;
          }

          const base = OpenCodeBaseLine.safeParse(raw);
          if (!base.success) {
            return;
          }

          if (base.data.sessionID) {
            sessionId = base.data.sessionID;
            activeSession = base.data.sessionID;
          }

          const parsed = OpenCodeEvent.safeParse({
            ...base.data,
            type: base.data.type ?? base.data.part?.type,
          });
          if (!parsed.success) {
            return;
          }

          const event = parsed.data;
          if (event.type === "error") {
            error = formatOpenCodeError(event.error, event.message);
          } else if (event.type === "text" && event.part?.text !== undefined) {
            attemptProgress = true;
            lastText = event.part.text;
          } else if (
            event.type === "step_finish" ||
            event.type === "step-finish"
          ) {
            attemptProgress = true;
            const used = event.part?.tokens;
            tokens = addTokens(tokens, {
              inputTokens: countOf(used?.input),
              // Reasoning tokens are billed as output.
              outputTokens: countOf(used?.output) + countOf(used?.reasoning),
              cacheReadTokens: countOf(used?.cache?.read),
              cacheWriteTokens: countOf(used?.cache?.write),
            });
            const partCost = event.part?.cost;
            cost += partCost !== undefined && partCost > 0 ? partCost : 0;
          } else if (event.type === "tool_use" || event.type === "tool") {
            attemptProgress = true;
            const toolName = event.part?.tool;
            context.emit({
              type: "agent.tool",
              data: toolName !== undefined ? { name: toolName } : {},
            });
          }
        },
      });
      if (attemptProgress) sawProgress = true;
      if (processResult.aborted || processResult.signal !== null) break;
      const failedText = error ?? processResult.stderrTail;
      if (
        (error || processResult.exitCode !== 0) &&
        attempt < retryDelays.length &&
        isTransientModelError(failedText)
      ) {
        try {
          await delay(retryDelays[attempt], undefined, {
            signal: context.signal,
          });
        } catch {
          return {
            status: "canceled",
            summary: "canceled",
            sessionId,
            ...usageField(model, tokens, cost),
          };
        }

        continue;
      }
      break;
    }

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
    const text = lastText.trim();
    if (
      !text &&
      (context.assignment.kind === "converse" ||
        context.assignment.kind === "compact")
    ) {
      return {
        status: "failed",
        summary: "opencode exited without a reply",
        sessionId,
        ...usageField(model, tokens, cost),
      };
    }
    return {
      status: "completed",
      summary: text ? finalSummary(text, context.assignment) : "",
      sessionId,
      ...usageField(model, tokens, cost),
    };
  }
}

const DEFAULT_RETRY_DELAYS_MS: ReadonlyArray<number> = [3000, 8000];

const TRANSIENT_MODEL_ERROR =
  /bedrock is unable to process your request|internalServerException|serviceUnavailableException|throttlingException|tooManyRequestsException|modelTimeoutException|service unavailable|(?:status(?:\s+code)?|http(?:\/\d(?:\.\d)?)?|statusCode"?)\s*[:=]?\s*(429|500|502|503|504)\b|(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b|socket (?:connection was closed|hang up)|network connection reset|fetch failed/i;

export const isTransientModelError = (message: string | undefined): boolean =>
  Boolean(message && TRANSIENT_MODEL_ERROR.test(message));

/** Paths opencode's file watcher skips; watching them exhausts worker memory. */
export const OPENCODE_WATCHER_IGNORE = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/lib/**",
  "**/.turbo/**",
  "**/.next/**",
  "**/cdk.out/**",
  "**/build/**",
  "**/coverage/**",
  "**/.venv/**",
  "**/__pycache__/**",
  "**/playwright-report/**",
  "**/test-results/**",
  "**/.cache/**",
];

const OpenCodeInlineConfig = z.looseObject({
  permissions: z.array(OpenCodePermissionRule).catch([]),
  plugins: z.array(z.string()).catch([]),
  watcher: z
    .looseObject({
      ignore: z.array(z.string()).catch([]),
    })
    .catch({ ignore: [] }),
});

const OPENCODE_DISALLOWED_ACTIONS: Record<
  string,
  ReadonlyArray<"edit" | "write" | "patch">
> = {
  edit: ["edit", "patch"],
  multiedit: ["edit", "patch"],
  notebookedit: ["edit", "patch"],
  write: ["write"],
  patch: ["patch"],
};

const openCodeDisallowedRules = (
  disallowedTools: ReadonlyArray<string> | undefined,
): Array<OpenCodePermissionRule> => {
  if (!disallowedTools?.length) {
    return [];
  }

  const actions = [
    ...new Set(
      disallowedTools.flatMap(
        (tool) => OPENCODE_DISALLOWED_ACTIONS[tool.toLowerCase()] ?? [],
      ),
    ),
  ];

  return actions.map((action) => ({
    action,
    resource: "*",
    effect: "deny",
  }));
};

/**
 * Disables LSP and limits the file watcher in inline config, denies external
 * directory access by default while allowing explicit worker-provisioned
 * paths, and maps disallowed write tools to OpenCode permission denies.
 */
function withRuntimeLimits(
  existing: string | undefined,
  allowPatterns: ReadonlyArray<string> = [],
  disallowedTools?: ReadonlyArray<string>,
  pluginPath?: string,
  phasePermissions?: ReadonlyArray<OpenCodePermissionRule>,
): string {
  const raw = existing ? parseJson(existing) : undefined;
  const {
    permissions: existingPermissions,
    plugins: existingPlugins,
    watcher,
    ...rest
  } = OpenCodeInlineConfig.parse(raw ?? {});

  const plugins = pluginPath
    ? [...new Set([...existingPlugins, pluginPath])]
    : existingPlugins;

  // In OpenCode V2, last matching permission rule wins. Prepend the baseline
  // external_directory deny rule before existingPermissions so targeted allows
  // only cover explicit worker-provisioned paths and phase/disallowedTools
  // rules win last.
  const permissions: Array<OpenCodePermissionRule> = [
    { action: "external_directory", resource: "*", effect: "deny" },
    ...existingPermissions,
    ...allowPatterns.map((resource): OpenCodePermissionRule => ({
      action: "external_directory",
      resource,
      effect: "allow",
    })),
    ...(phasePermissions ?? []),
    ...openCodeDisallowedRules(disallowedTools),
  ];

  return JSON.stringify({
    ...rest,
    permissions,
    ...(plugins.length > 0 ? { plugins } : {}),
    lsp: false,
    watcher: {
      ...watcher,
      ignore: [...new Set([...watcher.ignore, ...OPENCODE_WATCHER_IGNORE])],
    },
  });
}
