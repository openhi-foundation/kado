import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { GuardDecision, GuardReview } from "@kado/protocol";
import { hostOf } from "@kado/protocol";
import {
  checkToolUse,
  proxyRefusal,
  targetOf,
  type RunGuard,
  type ToolCall,
} from "./guard";

/** One decision the guard made, for the run's events. Never the input. */
export interface GuardEvent {
  readonly tool: string;
  readonly target: string;
  /** `log`: an enforcing guard would have refused it; egress only logs. */
  readonly verdict: GuardDecision["verdict"] | "log";
  readonly rule: string;
  readonly reason?: string;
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

/** The tools whose output can show the egress proxy refused a host. */
const PROXY_TOOLS = new Set(["Bash", "WebFetch"]);

/** One run's way to the guard, valid until the run ends. */
export interface GuardGrant {
  /** The URL the hook posts each tool call to. */
  readonly url: string;
  close(): void;
}

/**
 * The longest tool input the reviewer model reads. It always reads the
 * whole input: a longer one is refused rather than cut, so padding can't
 * push a payload past what the reviewer sees. The coordinator's reviewer
 * uses the same window.
 */
export const REVIEW_WINDOW = 16_000;

const MAX_BODY_BYTES = 32 * 1024 * 1024;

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
try {
  event = JSON.parse(input).hook_event_name || event;
} catch {}
const refuse = (reason) =>
  event === "PreToolUse"
    ? {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }
    : {};
let out;
try {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: input,
    signal: AbortSignal.timeout(110000),
  });
  out = res.ok ? await res.json() : refuse("Kado's guard answered " + res.status + ", so this doesn't run.");
} catch {
  out = refuse("Kado's guard can't be reached, so this doesn't run.");
}
process.stdout.write(JSON.stringify(out));
`;

/** The hook's file name, in the worker's own bin folder. */
export const GUARD_HOOK_FILE = "kado-guard-hook.mjs";

/**
 * Write the hook where the agent can run it but not change it: the
 * worker's bin folder, which only the worker writes to. Returns its path.
 */
export const writeGuardHook = async (binDir: string): Promise<string> => {
  await mkdir(binDir, { recursive: true });
  const path = join(binDir, GUARD_HOOK_FILE);
  // Written again for each run, so it's always Kado's own.
  await chmod(path, 0o644).catch(() => undefined);
  await writeFile(path, GUARD_HOOK_SCRIPT);
  await chmod(path, 0o444);
  return path;
};

const quote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * The hook's command line: the worker's own runtime by absolute path (the
 * agent can write to folders on its PATH), the script, and the run's URL.
 */
export const guardHookCommand = (
  script: string,
  url: string,
  runtime: string = process.execPath,
): string => [runtime, script, url].map(quote).join(" ");

/** Claude Code's PreToolUse answer. */
const hookAnswer = (decision: "allow" | "deny", reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    // Allow only means "no objection": the agent's permission settings
    // still apply after it.
    ...(decision === "deny"
      ? { permissionDecision: "deny", permissionDecisionReason: reason }
      : {}),
  },
});

/**
 * A small HTTP server on localhost that answers the agent's PreToolUse
 * hook: each run gets its own token in the URL, which stops working when
 * the run ends, like the model proxy's.
 */
export class GuardServer {
  private server?: Server;
  private readonly runs = new Map<
    string,
    { guard: RunGuard; hooks: GuardHooks; stopped: boolean }
  >();

  public constructor(
    private readonly log: (
      message: string,
      data?: Record<string, unknown>,
    ) => void = () => undefined,
  ) {}

  public async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.log("guard error", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent) {
          send(
            res,
            200,
            hookAnswer("deny", "Kado's guard failed, so this doesn't run."),
          );
        } else {
          res.destroy();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
  }

  public async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.runs.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  public get url(): string {
    const address = this.server?.address() as AddressInfo | null | undefined;
    if (!address) throw new Error("the guard isn't started");
    return `http://127.0.0.1:${address.port}`;
  }

  /** A run's guard, until `close`. */
  public open(guard: RunGuard, hooks: GuardHooks): GuardGrant {
    const token = randomBytes(24).toString("hex");
    this.runs.set(token, { guard, hooks, stopped: false });
    return {
      url: `${this.url}/${token}/pre-tool-use`,
      close: () => {
        this.runs.delete(token);
      },
    };
  }

  /** Decide one call: the rules, then the reviewer for what leaves the task. */
  public async decide(
    run: { guard: RunGuard; hooks: GuardHooks; stopped: boolean },
    call: ToolCall,
  ): Promise<{ decision: "allow" | "deny"; reason: string }> {
    const target = targetOf(call);
    const stop = (rule: string, reason: string, remedy: string) => {
      run.hooks.onDecision({
        tool: call.tool,
        target,
        verdict: "deny",
        rule,
        reason,
      });
      // The first refusal stops the run; the agent may have a few calls in
      // flight, which are refused too.
      if (!run.stopped) {
        run.stopped = true;
        run.hooks.onDeny({
          verdict: "deny",
          rule,
          reason,
          remedy,
          action: { tool: call.tool, target },
        });
      }
      return {
        decision: "deny" as const,
        reason: `${reason} The run stops here and a person is told; don't try another way.`,
      };
    };
    if (run.stopped) {
      return {
        decision: "deny",
        reason: "The run is stopping after a refusal.",
      };
    }
    const check = checkToolUse(call, run.guard);
    if (check.verdict === "deny") {
      return stop(check.rule, check.reason, check.remedy);
    }
    if (check.verdict === "allow") {
      run.hooks.onDecision({
        tool: call.tool,
        target,
        ...(check.wouldDeny
          ? { verdict: "log" as const, reason: check.wouldDeny }
          : { verdict: "allow" as const }),
        rule: check.rule,
      });
      return { decision: "allow", reason: "" };
    }
    // Passed the rules but leaves the task: the reviewer judges it.
    if (!run.hooks.review) {
      return stop(
        "reviewer",
        `${check.why} needs review, and no reviewer is available.`,
        "Reply here to allow it, or with how to go on without it.",
      );
    }
    const input = JSON.stringify(call.input);
    if (input.length > REVIEW_WINDOW) {
      return stop(
        "reviewer-window",
        `${check.why} needs review, and its input is ${input.length} characters, more than the ${REVIEW_WINDOW} the reviewer reads whole.`,
        "Split it into smaller steps, or reply here to allow it.",
      );
    }
    let review: GuardReview;
    try {
      review = await run.hooks.review({
        tool: call.tool,
        input,
        why: check.why,
      });
    } catch {
      return stop(
        "reviewer",
        `${check.why} needs review, and the reviewer couldn't be reached.`,
        "Reply here to allow it, or with how to go on without it.",
      );
    }
    if (review.verdict === "allow") {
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
    return stop(
      "reviewer",
      `Kado's reviewer ${review.verdict === "ask" ? "wants a person to decide on" : "refused"} ${check.why}: ${review.reason}`,
      review.verdict === "ask"
        ? "Reply here to allow it, or with how to go on without it."
        : "If it's part of the task, reply here saying so and the run carries on.",
    );
  }

  /** Messages waiting for the agent, as PostToolUse added context. */
  private steering(run: { hooks: GuardHooks }): Record<string, unknown> {
    const messages = run.hooks.steering?.() ?? [];
    if (messages.length === 0) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: [
          "A member of the team sent this while you work. It adjusts your task; Kado's guard rules still apply to everything you do.",
          // Each body is quoted as data, so a member can't write another
          // member's "From" line into it.
          ...messages.map(
            (m) => `From @${m.author}: ${JSON.stringify(m.body)}`,
          ),
        ].join("\n\n"),
      },
    };
  }

  /**
   * After a call ran: when its output shows the egress proxy refused a
   * host, the run stops the same way as a refusal before a call, naming
   * the host and how an owner adds it.
   */
  public after(
    run: { guard: RunGuard; hooks: GuardHooks; stopped: boolean },
    call: ToolCall,
    response: unknown,
  ): Record<string, unknown> {
    // Only shell and fetch output can show a refused host; for any other
    // tool the response isn't read, just checked for waiting messages.
    const refused = PROXY_TOOLS.has(call.tool)
      ? proxyRefusal(call, responseText(response), run.guard)
      : undefined;
    if (!refused) return this.steering(run);
    const target = targetOf(call);
    run.hooks.onDecision({
      tool: call.tool,
      target,
      verdict: "deny",
      rule: refused.rule,
      reason: refused.reason,
    });
    if (!run.stopped) {
      run.stopped = true;
      run.hooks.onDeny({
        verdict: "deny",
        rule: refused.rule,
        reason: refused.reason,
        remedy: refused.remedy,
        action: { tool: call.tool, target },
      });
    }
    return {
      decision: "block",
      reason: `${refused.reason} The run stops here and a person is told; don't try another way.`,
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const [, token, action] = url.pathname.split("/");
    const run = token ? this.runs.get(token) : undefined;
    if (!run || action !== "pre-tool-use" || req.method !== "POST") {
      send(res, 403, hookAnswer("deny", "This run has no guard here."));
      return;
    }
    const body = await readBody(req);
    let parsed: {
      tool_name?: unknown;
      tool_input?: unknown;
      hook_event_name?: unknown;
      tool_response?: unknown;
    } = {};
    try {
      parsed = body ? (JSON.parse(body.toString("utf8")) as typeof parsed) : {};
    } catch {
      parsed = {};
    }
    if (typeof parsed.tool_name !== "string") {
      send(
        res,
        200,
        hookAnswer("deny", "Kado's guard couldn't read this call."),
      );
      return;
    }
    const input =
      parsed.tool_input && typeof parsed.tool_input === "object"
        ? (parsed.tool_input as Record<string, unknown>)
        : {};
    if (parsed.hook_event_name === "PostToolUse") {
      send(
        res,
        200,
        this.after(
          run,
          { tool: parsed.tool_name, input },
          parsed.tool_response,
        ),
      );
      return;
    }
    const { decision, reason } = await this.decide(run, {
      tool: parsed.tool_name,
      input,
    });
    send(res, 200, hookAnswer(decision, reason));
  }
}

/** A tool's result as text: a shell's output, a fetch's content. */
const responseText = (response: unknown): string => {
  if (typeof response === "string") return response;
  if (response && typeof response === "object") {
    const r = response as Record<string, unknown>;
    const parts = [r.stdout, r.stderr, r.output, r.result, r.content].filter(
      (p): p is string => typeof p === "string",
    );
    return parts.length ? parts.join("\n") : JSON.stringify(response);
  }
  return "";
};

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const readBody = (req: IncomingMessage): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });
