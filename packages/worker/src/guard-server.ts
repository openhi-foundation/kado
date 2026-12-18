import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { CentralHookResponse } from "@kado/agents";
import {
  DEFAULT_CENTRAL_HOOK_EVENTS,
  centralHookShimSource,
  openCodePluginSource,
  shellQuote,
  type HookEndpointConfig,
} from "@kado/agents";
import { BUILT_IN_ENGINES } from "@kado/protocol";
import {
  HookEventName,
  JsonValue,
  hostOf,
  type GuardDecision,
  type GuardReview,
} from "@kado/protocol";
import { z } from "zod";
import {
  checkControls,
  checkToolUse,
  compactObj,
  normalizeToolCall,
  parseHookPayload,
  proxyRefusal,
  targetOf,
  toToolCall,
  type RunGuard,
  type ToolCall,
} from "./guard";
import { centralDeny } from "./hook-engine";
import type { HookEngine } from "./hook-engine";

/** One decision the guard made, for the run's events. Never the input. */
export interface GuardEvent {
  readonly tool: string;
  readonly target: string;
  /** `log`: an enforcing guard would have refused it; egress only logs. */
  readonly verdict: GuardDecision["verdict"] | "log";
  readonly rule: string;
  readonly reason?: string;
  /** Sanitized hostname blocked by an egress rule, when known. */
  readonly host?: string;
}

/** A refusal that stops the run, with what it tried and what to do. */
export interface GuardStop extends GuardDecision {
  readonly action: { readonly tool: string; readonly target: string };
}

/** What a run's guard does beyond its rules. */
export interface GuardHooks {
  /**
   * Ask the coordinator's reviewer about a call that passed the rules but
   * leaves the task. Absent, such calls are refused.
   */
  readonly review?: (call: {
    tool: string;
    input: string;
    why: string;
  }) => Promise<GuardReview>;
  /** Every decision, for the run's events. */
  readonly onDecision: (event: GuardEvent) => void;
  /** A refusal: the worker stops the run. */
  readonly onDeny: (stop: GuardStop) => void;
  /**
   * Members' messages that arrived while the run went, handed over once:
   * after a tool call they reach the agent as added context.
   */
  readonly steering?: () => ReadonlyArray<{ author: string; body: string }>;
}

/** One run's way to the guard, valid until the run ends. */
export interface GuardGrant {
  /** The URL the hook posts each tool call to. */
  readonly url: string;
  close(): void;
}

interface RunEntry {
  guard: RunGuard;
  hooks: GuardHooks;
  stopped: boolean;
  hookEngine?: HookEngine;
}

/**
 * The longest tool input the reviewer model reads. It always reads the
 * whole input: a longer one is refused rather than cut, so padding can't
 * push a payload past what the reviewer sees. The coordinator's reviewer
 * uses the same window.
 */
export const REVIEW_WINDOW = 16_000;
/**
 * Maximum JSON body accepted on `/pre-tool-use` and `/hook/...` (4 MiB),
 * above the 1 MB central hook shim `tool_response` cap and large
 * `Write`/`Read`/`Bash` inputs while bounding per-request memory.
 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The hook Claude Code runs before each tool call, and after shell and
 * fetch calls. It posts the call to the worker's guard and prints the
 * answer; if the guard can't be reached before a call, it refuses, so a
 * missing guard never means an unchecked tool. After a call there's
 * nothing left to refuse, so it says nothing.
 */
export const GUARD_HOOK_SCRIPT = `// Kado's guard hook. Kado writes this file; the agent can't change it.
const url = process.argv[2];
let input = "";
for await (const chunk of process.stdin) input += chunk;
let event = "PreToolUse";
try { event = JSON.parse(input).hook_event_name || event; } catch {}
const refuse = (reason) => event === "PreToolUse"
  ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
  : {};
let out;
try {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: input, signal: AbortSignal.timeout(110000) });
  out = res.ok ? await res.json() : refuse("Kado's guard answered " + res.status + ", so this doesn't run.");
} catch { out = refuse("Kado's guard can't be reached, so this doesn't run."); }
process.stdout.write(JSON.stringify(out));
`;

/** The hook's file name, in the worker's own bin folder. */
export const GUARD_HOOK_FILE = "kado-guard-hook.mjs";
/** File names for Kado's central hook shim and OpenCode V2 plugin dir in worker bin. */
export const CENTRAL_HOOK_SHIM_FILE = "kado-central-hook.mjs";
export const OPENCODE_PLUGIN_DIR = "kado-opencode-plugin";
export const OPENCODE_PLUGIN_ENTRY = "index.js";

const writeReadOnlyScript = async (
  path: string,
  content: string,
): Promise<void> => {
  await chmod(path, 0o644).catch(() => undefined);
  await writeFile(path, content, "utf8");
  await chmod(path, 0o444);
};

/**
 * Write read-only (`0o444`) central hook shim and OpenCode plugin scripts into
 * the worker-owned bin folder so the agent can execute them but never edit them.
 */
export const writeCentralHookShims = async (
  binDir: string,
  baseUrl: string,
  options?: { readonly runtime?: string },
): Promise<HookEndpointConfig> => {
  const shimPath = join(binDir, CENTRAL_HOOK_SHIM_FILE);
  const openCodePluginPath = join(binDir, OPENCODE_PLUGIN_DIR);
  await mkdir(openCodePluginPath, { recursive: true });
  await Promise.all([
    rm(join(binDir, "kado-opencode-plugin.mjs"), { force: true }),
    chmod(openCodePluginPath, 0o755),
  ]);
  const endpoint: HookEndpointConfig = {
    url: baseUrl,
    shimPath,
    runtime: options?.runtime ?? process.execPath,
    openCodePluginPath,
    events: DEFAULT_CENTRAL_HOOK_EVENTS,
  };
  await Promise.all([
    writeReadOnlyScript(shimPath, centralHookShimSource()),
    writeReadOnlyScript(
      join(openCodePluginPath, OPENCODE_PLUGIN_ENTRY),
      openCodePluginSource(endpoint),
    ),
  ]);
  return endpoint;
};

/**
 * Write the hook where the agent can run it but not change it: the
 * worker's bin folder, which only the worker writes to. Returns its path.
 */
export const writeGuardHook = async (binDir: string): Promise<string> => {
  await mkdir(binDir, { recursive: true });
  const path = join(binDir, GUARD_HOOK_FILE);
  await writeReadOnlyScript(path, GUARD_HOOK_SCRIPT);
  return path;
};

/**
 * The hook's command line: the worker's own runtime by absolute path (the
 * agent can write to folders on its PATH), the script, and the run's URL.
 */
export const guardHookCommand = (
  script: string,
  url: string,
  runtime: string = process.execPath,
): string => [runtime, script, url].map(shellQuote).join(" ");

/** Claude Code's PreToolUse answer. */
const hookAnswer = (decision: "allow" | "deny", reason: string) => ({
  hookSpecificOutput: compactObj({
    hookEventName: "PreToolUse",
    permissionDecision: decision === "deny" ? "deny" : undefined,
    permissionDecisionReason: decision === "deny" ? reason : undefined,
  }),
});

const denyHttp = (
  res: ServerResponse,
  status: number,
  central: boolean,
  rule: string,
  reason: string,
  onFinish?: () => void,
) =>
  send(
    res,
    status,
    central ? centralDeny(rule, reason) : hookAnswer("deny", reason),
    onFinish,
  );

type GuardRun = Pick<RunEntry, "guard" | "hooks" | "stopped">;
type GuardResult = { decision: "allow" | "deny"; reason: string };

const refuseStop = (
  run: GuardRun,
  tool: string,
  target: string,
  stop: { rule: string; reason: string; remedy: string; host?: string },
): GuardResult => {
  const shared = compactObj({
    verdict: "deny" as const,
    rule: stop.rule,
    reason: stop.reason,
    host: stop.host,
  });
  run.hooks.onDecision({ tool, target, ...shared });
  if (!run.stopped) {
    run.stopped = true;
    run.hooks.onDeny({
      ...shared,
      remedy: stop.remedy,
      action: { tool, target },
    });
  }
  return {
    decision: "deny",
    reason: `${stop.reason} The run stops here and a person is told; don't try another way.`,
  };
};

/**
 * A small HTTP server on localhost that answers the agent's PreToolUse
 * hook: each run gets its own token in the URL, which stops working when
 * the run ends, like the model proxy's.
 */
export class GuardServer {
  private server?: Server;
  private readonly host: string;
  private readonly runs = new Map<string, RunEntry>();

  public constructor(
    private readonly log: (
      message: string,
      data?: Record<string, unknown>,
    ) => void = () => undefined,
    options?: { readonly host?: string },
  ) {
    this.host = options?.host ?? "127.0.0.1";
  }

  public async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        this.log("guard error", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const c = /^\/[^/]+\/hook\//.test(req.url ?? "");
        denyHttp(
          res,
          c ? 500 : 200,
          c,
          "kado:guard-error",
          "Kado's guard failed, so this doesn't run.",
        );
      });
    });
    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(0, this.host, () => res());
    });
    this.server = server;
  }

  public async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.runs.clear();
    if (server)
      await new Promise<void>((res) => {
        server.close(() => res());
      });
  }

  public get port(): number | undefined {
    return (this.server?.address() as AddressInfo | null | undefined)?.port;
  }

  public get url(): string {
    if (!this.port) throw new Error("the guard isn't started");
    return `http://127.0.0.1:${this.port}`;
  }

  /** Host address this GuardServer binds on `start()`. */
  public get boundHost(): string {
    return this.host;
  }

  /** A run's guard, until `close`. */
  public open(
    guard: RunGuard,
    hooks: GuardHooks,
    hookEngine?: HookEngine,
  ): GuardGrant {
    const token = randomBytes(24).toString("hex");
    const blockedLoopbackPorts = this.port
      ? new Set([...guard.blockedLoopbackPorts, this.port])
      : guard.blockedLoopbackPorts;
    this.runs.set(token, {
      guard: { ...guard, blockedLoopbackPorts },
      hooks,
      stopped: false,
      hookEngine,
    });
    return {
      url: `${this.url}/${token}/pre-tool-use`,
      close: () => void this.runs.delete(token),
    };
  }

  /** Run's loopback base URL (`http://127.0.0.1:<port>/<token>`) for central hooks. */
  public baseUrlOf(grant: GuardGrant): string {
    return grant.url.replace(/\/pre-tool-use$/, "");
  }

  private runForGrant(grant: GuardGrant): RunEntry | undefined {
    const token = URL.canParse(grant.url)
      ? new URL(grant.url).pathname.split("/")[1]
      : undefined;
    return token ? this.runs.get(token) : undefined;
  }

  /** Attach or replace a HookEngine on an open grant. */
  public attachHookEngine(grant: GuardGrant, hookEngine: HookEngine): void {
    const run = this.runForGrant(grant);
    if (run) run.hookEngine = hookEngine;
  }

  /** Decide one call against the grant's shared run entry. */
  public decideForGrant(
    grant: GuardGrant,
    call: ToolCall,
  ): Promise<GuardResult> {
    const run = this.runForGrant(grant);
    return run
      ? this.decide(run, call)
      : Promise.resolve({ decision: "deny", reason: "Guard grant is closed." });
  }

  /** Run post-tool security checks (proxy refusal + steering) on the shared run entry. */
  public afterForGrant(
    grant: GuardGrant,
    call: ToolCall,
    response: JsonValue | undefined,
  ): { blocked?: string; additionalContext?: string } {
    const run = this.runForGrant(grant);
    return run
      ? this.postOutcome(run, call, response)
      : { blocked: "Guard grant is closed." };
  }

  /** Decide one call: the rules, then the reviewer for what leaves the task. */
  public async decide(run: GuardRun, call: ToolCall): Promise<GuardResult> {
    if (run.stopped)
      return {
        decision: "deny",
        reason: "The run is stopping after a refusal.",
      };
    const target = targetOf(call);
    const controlled = await checkControls(call, run.guard, run.guard.role);
    if (controlled?.verdict === "deny")
      return refuseStop(run, call.tool, target, controlled);
    let check = checkToolUse(call, run.guard);
    if (controlled?.verdict === "review" && check.verdict === "allow")
      check = controlled;
    if (check.verdict === "deny")
      return refuseStop(run, call.tool, target, check);
    if (check.verdict === "allow") {
      run.hooks.onDecision(
        compactObj({
          tool: call.tool,
          target,
          verdict: (check.wouldDeny
            ? "log"
            : "allow") satisfies GuardEvent["verdict"],
          rule: check.rule,
          reason: check.wouldDeny,
        }),
      );
      return { decision: "allow", reason: "" };
    }
    return this.requestReview(run, call, target, check.why);
  }

  private async requestReview(
    run: GuardRun,
    call: ToolCall,
    target: string,
    why: string,
  ): Promise<GuardResult> {
    const ask = "Reply here to allow it, or with how to go on without it.";
    const fail = (reason: string, rule = "reviewer", remedy = ask) =>
      refuseStop(run, call.tool, target, { rule, reason, remedy });
    if (!run.hooks.review)
      return fail(`${why} needs review, and no reviewer is available.`);
    const input = JSON.stringify(call.input);
    if (input.length > REVIEW_WINDOW) {
      return fail(
        `${why} needs review, and its input is ${input.length} characters, more than the ${REVIEW_WINDOW} the reviewer reads whole.`,
        "reviewer-window",
        "Split it into smaller steps, or reply here to allow it.",
      );
    }
    let review: GuardReview;
    try {
      review = await run.hooks.review({ tool: call.tool, input, why });
    } catch {
      return fail(`${why} needs review, and the reviewer couldn't be reached.`);
    }
    if (review.verdict !== "allow") {
      return fail(
        `Kado's reviewer ${review.verdict === "ask" ? "wants a person to decide on" : "refused"} ${why}: ${review.reason}`,
        "reviewer",
        review.verdict === "ask"
          ? ask
          : "If it's part of the task, reply here saying so and the run carries on.",
      );
    }
    const host =
      typeof call.input.url === "string" ? hostOf(call.input.url) : undefined;
    if (host) run.guard.hostsUsed.add(host);
    run.hooks.onDecision({
      tool: call.tool,
      target,
      verdict: "allow",
      rule: "reviewer",
      reason: review.reason,
    });
    return { decision: "allow", reason: "" };
  }

  private postOutcome(
    run: GuardRun,
    call: ToolCall,
    response: JsonValue | undefined,
  ): { blocked?: string; additionalContext?: string } {
    const n = normalizeToolCall("generic", call.tool, call.input, {
      codemode: call.codemode,
    });
    const refused =
      n.tool === "shell" || n.tool === "network"
        ? proxyRefusal(call, responseText(response), run.guard)
        : undefined;
    if (refused) {
      const raw = targetOf(call);
      const t =
        refused.host && !raw.toLowerCase().includes(refused.host)
          ? (raw ? `${raw} ${refused.host}` : refused.host).slice(0, 200)
          : raw;
      return { blocked: refuseStop(run, call.tool, t, refused).reason };
    }
    const msgs = run.hooks.steering?.() ?? [];
    if (!msgs.length) return {};
    return {
      additionalContext: [
        "A member of the team sent this while you work. It adjusts your task; Kado's guard rules still apply to everything you do.",
        ...msgs.map((m) => `From @${m.author}: ${JSON.stringify(m.body)}`),
      ].join("\n\n"),
    };
  }

  /**
   * After a call ran: when its output shows the egress proxy refused a
   * host, the run stops the same way as a refusal before a call, naming
   * the host and how an owner adds it.
   */
  public after(
    run: GuardRun,
    call: ToolCall,
    response: JsonValue | undefined,
  ): Record<string, JsonValue> {
    const out = this.postOutcome(run, call, response);
    if (out.blocked) return { decision: "block", reason: out.blocked };
    return out.additionalContext
      ? {
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: out.additionalContext,
          },
        }
      : {};
  }

  private async readJsonBody(
    req: IncomingMessage,
    res: ServerResponse,
    central: boolean,
  ): Promise<JsonValue | undefined> {
    try {
      const body = await readBody(req);
      const parsed = body.length
        ? JsonValue.safeParse(JSON.parse(body.toString("utf8")))
        : undefined;
      return parsed?.success ? parsed.data : {};
    } catch (error) {
      if (
        !(error instanceof PayloadTooLargeError) &&
        !(error instanceof SyntaxError)
      )
        throw error;
      if (error instanceof SyntaxError && !central) return {};
      const large = error instanceof PayloadTooLargeError;
      denyHttp(
        res,
        large ? 413 : 400,
        central,
        large ? "kado:payload-too-large" : "kado:malformed-request",
        large
          ? `${central ? "Central hook" : "Guard"} request body exceeded the size limit.`
          : "Central hook request body is not valid JSON.",
        large ? () => req.destroy() : undefined,
      );
      return undefined;
    }
  }

  private async handleCentralHook(
    req: IncomingMessage,
    res: ServerResponse,
    run: RunEntry | undefined,
    segments: ReadonlyArray<string>,
  ): Promise<void> {
    const fail = (status: number, rule: string, reason: string) =>
      denyHttp(res, status, true, rule, reason);
    if (!run?.hookEngine)
      return fail(
        403,
        "kado:no-guard",
        "This run has no central hook guard here.",
      );
    if (req.method !== "POST")
      return fail(405, "kado:method-not-allowed", "Central hook expects POST.");
    const h = z.enum(BUILT_IN_ENGINES).safeParse(segments[3]);
    const e = HookEventName.safeParse(segments[4]);
    if (segments.length !== 5 || !h.success || !e.success)
      return fail(
        400,
        "kado:invalid-hook-route",
        "Invalid central hook harness or event.",
      );
    const body = await this.readJsonBody(req, res, true);
    if (body === undefined) return;
    const raw =
      body && typeof body === "object" && !Array.isArray(body) && "raw" in body
        ? body.raw
        : body;
    send(res, 200, await run.hookEngine.handle(h.data, e.data, raw));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const deny = (s: number, msg: string) =>
      send(res, s, hookAnswer("deny", msg));
    const rawUrl = req.url ?? "/";
    if (!URL.canParse(rawUrl, "http://127.0.0.1"))
      return deny(400, "Invalid guard request URL.");
    const segments = new URL(rawUrl, "http://127.0.0.1").pathname.split("/");
    const [, token, action] = segments;
    const run = token ? this.runs.get(token) : undefined;
    if (action === "hook")
      return this.handleCentralHook(req, res, run, segments);
    if (!run || action !== "pre-tool-use" || req.method !== "POST")
      return deny(403, "This run has no guard here.");
    const body = await this.readJsonBody(req, res, false);
    if (body === undefined) return;
    const parsed = parseHookPayload("generic", body);
    if (!parsed?.call)
      return deny(200, "Kado's guard couldn't read this call.");
    const call = toToolCall(parsed.call);
    if (parsed.hookEventName === "PostToolUse")
      return send(res, 200, this.after(run, call, parsed.toolResponse));
    const { decision, reason } = await this.decide(run, call);
    send(res, 200, hookAnswer(decision, reason));
  }
}

/** A tool's result as text: a shell's output, a fetch's content. */
const responseText = (r: JsonValue | undefined): string => {
  if (typeof r === "string") return r;
  if (!r || typeof r !== "object" || Array.isArray(r)) return "";
  const parts = ["stdout", "stderr", "output", "result", "content"].flatMap(
    (k) => (typeof r[k] === "string" ? [r[k]] : []),
  );
  return parts.length ? parts.join("\n") : JSON.stringify(r);
};

const send = (
  res: ServerResponse,
  status: number,
  body: CentralHookResponse | Record<string, JsonValue>,
  onFinish?: () => void,
) => {
  res.writeHead(
    status,
    onFinish
      ? { "content-type": "application/json", connection: "close" }
      : { "content-type": "application/json" },
  );
  res.end(JSON.stringify(body), onFinish);
};

class PayloadTooLargeError extends Error {}
const bodyTooLarge = () =>
  new PayloadTooLargeError("Request body exceeded size limit");

const readBody = (req: IncomingMessage): Promise<Buffer> => {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES)
    return Promise.reject(bodyTooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    let done = false;
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      chunks.length = 0;
      req.pause();
      reject(err);
    };
    req.on("data", (c: Buffer) =>
      (size += c.length) > MAX_BODY_BYTES
        ? fail(bodyTooLarge())
        : chunks.push(c),
    );
    req.on("end", () => {
      if (!done && (done = true)) resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
    req.on("close", () => {
      if (!done && !req.complete) fail(new Error("Request aborted"));
    });
  });
};
