import {
  HOOK_EVENTS,
  HookDecision,
  HookEventName,
  JsonValue,
  SkillCatalogEntry,
  Slug,
} from "@kado/protocol";
import type { HookEventName as HookEventNameType } from "@kado/protocol";
import { z } from "zod";

/** Canonical hook event list supported by Kado's central hook shims. */
export const DEFAULT_CENTRAL_HOOK_EVENTS: ReadonlyArray<HookEventNameType> =
  HOOK_EVENTS;

/** Decisions that permit execution to continue (everything else fails closed). */
export const ALLOW_DECISIONS = new Set<string>([
  "allow",
  "advise",
  "nudge",
  "inject",
]);

/** Endpoint handed to adapters so shims call back into the worker's HookEngine. */
export interface HookEndpointConfig {
  /** Base URL of the worker's loopback hook server (e.g. `http://127.0.0.1:4321/<token>`). */
  readonly url: string;
  /** Path to the read-only (`0o444`) central hook CLI shim (`kado-central-hook.mjs`). */
  readonly shimPath: string;
  /** Absolute path to the Node/Bun runtime used to execute command shims. */
  readonly runtime?: string;
  /** Optional path to the read-only (`0o444`) OpenCode V2 plugin directory (`kado-opencode-plugin/index.js`). */
  readonly openCodePluginPath?: string;
  /** Canonical events wired into the harness. */
  readonly events: ReadonlyArray<HookEventNameType>;
}

/** Request payload POSTed by per-harness shims to `/<token>/hook/<harness>/<event>`. */
export const CentralHookRequest = z.strictObject({
  harness: Slug,
  event: HookEventName,
  raw: JsonValue.optional(),
});
export type CentralHookRequest = z.infer<typeof CentralHookRequest>;

/** Response returned by the worker's HookEngine to any harness shim. */
export const CentralHookResponse = z.strictObject({
  decision: HookDecision,
  rule: z.string().optional(),
  reason: z.string().optional(),
  stopAttempt: z.boolean().default(false),
  additionalContext: z.string().optional(),
  injectedSkills: z.array(SkillCatalogEntry).default([]),
});
export type CentralHookResponse = z.infer<typeof CentralHookResponse>;

/** Command hook entry in Claude Code `--settings` and Codex `hooks.json`. */
export const CommandHookEntry = z.strictObject({
  type: z.literal("command"),
  command: z.string(),
  timeout: z.number(),
  onFailure: z.enum(["block", "ignore"]).optional(),
});
export type CommandHookEntry = z.infer<typeof CommandHookEntry>;

/** Matcher group wrapping one or more command hook entries. */
export const HookMatcherGroup = z.strictObject({
  matcher: z.string().optional(),
  hooks: z.array(CommandHookEntry),
});
export type HookMatcherGroup = z.infer<typeof HookMatcherGroup>;

/** Map from PascalCase native hook event name to matcher groups. */
export const HookEventMap = z.record(z.string(), z.array(HookMatcherGroup));
export type HookEventMap = z.infer<typeof HookEventMap>;

/** PascalCase native event names shared by Claude Code and Codex hooks.json. */
export const NATIVE_HOOK_EVENT_NAMES: Readonly<
  Partial<Record<HookEventNameType, string>>
> = {
  "session-start": "SessionStart",
  "prompt-submit": "UserPromptSubmit",
  "pre-tool": "PreToolUse",
  "post-tool": "PostToolUse",
  stop: "Stop",
  "session-end": "SessionEnd",
};

/**
 * Self-contained, zero-dependency ESM script invoked by Claude Code and Codex
 * command hooks. POSTs the raw native event JSON to the worker's loopback hook
 * server and renders the harness-specific stdout reply.
 *
 * Security invariants:
 * - Explicitly allowlists `["allow", "advise", "nudge", "inject"]`; missing,
 *   malformed, or unknown decisions fail closed on all enforcing events
 *   (`session-start`, `prompt-submit`, `pre-tool`, `post-tool`, `stop`).
 * - Per-event timeout is strictly shorter than the harness command timeout so
 *   the shim always emits structured deny/block JSON before being killed.
 * - Emits `hookSpecificOutput` ONLY on events whose Codex 0.177.4 wire struct
 *   declares it (`PreToolUse`, `UserPromptSubmit`, `PostToolUse`).
 */
export const centralHookShimSource = (): string => `#!/usr/bin/env node
const args = process.argv.slice(2);
const readFlag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const harness = readFlag("--harness") ?? "claude";
const event = readFlag("--event") ?? "pre-tool";
const url = readFlag("--url") ?? process.env.KADO_HOOK_URL;

const ALLOW_SET = new Set(${JSON.stringify([...ALLOW_DECISIONS])});
const NATIVE_EVENTS = ${JSON.stringify(NATIVE_HOOK_EVENT_NAMES)};
const ENFORCING_EVENTS = new Set(["session-start", "prompt-submit", "pre-tool", "post-tool", "stop"]);
const CONTEXT_EVENTS = new Set(["pre-tool", "post-tool", "prompt-submit"]);

const renderFailClosed = (reason) => {
  if (event === "pre-tool") return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  if (event === "stop" || event === "prompt-submit" || event === "post-tool") return JSON.stringify({ decision: "block", reason });
  return event === "session-start" ? JSON.stringify({ continue: false, stopReason: reason }) : "{}";
};

const writeFailClosedAndExit = (reason) => {
  if (event === "session-end") {
    process.stderr.write(\`kado-central-hook: \${reason}\\n\`);
    process.stdout.write("{}");
    process.exit(0);
  }
  process.stdout.write(renderFailClosed(reason));
  process.exit(ENFORCING_EVENTS.has(event) ? 0 : 1);
};

const formatAdditionalContext = (reply) => {
  const parts = [];
  if (typeof reply?.additionalContext === "string" && reply.additionalContext.trim()) parts.push(reply.additionalContext.trim());
  if (Array.isArray(reply?.injectedSkills)) {
    for (const s of reply.injectedSkills) if (s?.name && s?.content) parts.push(\`## Skill: \${s.name}\\n\\n\${s.content}\`);
  }
  return parts.join("\\n\\n");
};

const renderResponse = (reply) => {
  const decision = typeof reply?.decision === "string" ? reply.decision : undefined;
  const reason = typeof reply?.reason === "string" && reply.reason.trim() ? reply.reason : "Blocked by Kado central hook policy.";
  const additionalContext = formatAdditionalContext(reply);
  const nativeEvent = NATIVE_EVENTS[event];
  if (!decision || !ALLOW_SET.has(decision)) {
    if (decision !== "deny" && decision !== "hold") {
      if (event === "session-end") return "{}";
      if (!ENFORCING_EVENTS.has(event)) process.exitCode = 1;
      return renderFailClosed(\`Invalid decision "\${String(decision)}" from Kado central hook server.\`);
    }
    return renderFailClosed(decision === "hold" && !reason.startsWith("Needs operator approval:") ? \`Needs operator approval: \${reason}\` : reason);
  }
  // Codex SessionStart / Stop / SessionEnd wire structs reject hookSpecificOutput under #[serde(deny_unknown_fields)].
  if (additionalContext && nativeEvent && CONTEXT_EVENTS.has(event)) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: nativeEvent, additionalContext } });
  }
  return "{}";
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
};

let rawInput = {};
try {
  const text = await readStdin();
  if (text) rawInput = JSON.parse(text);
} catch { writeFailClosedAndExit("Invalid JSON received by Kado central hook shim."); }
if (!url) writeFailClosedAndExit("Kado central hook endpoint is not configured.");

const capToolResponse = (value) =>
  typeof value !== "string" || value.length <= 1_000_000 ? value : value.slice(0, 500_000) + "\\n...[truncated]...\\n" + value.slice(-500_000);

const timeoutMs = event === "pre-tool" ? 110_000 : event === "session-end" && harness === "codex" ? 2_500 : 25_000;
try {
  const endpoint = \`\${url.replace(/\\/+$/, "")}/hook/\${encodeURIComponent(harness)}/\${encodeURIComponent(event)}\`;
  const payloadRaw = event === "post-tool" && rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) && "tool_response" in rawInput
    ? { ...rawInput, tool_response: capToolResponse(rawInput.tool_response) }
    : rawInput;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ harness, event, raw: payloadRaw }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) writeFailClosedAndExit(\`Kado central hook server returned HTTP \${res.status}.\`);
  const reply = await res.json();
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) writeFailClosedAndExit("Invalid JSON response from Kado central hook server.");
  process.stdout.write(renderResponse(reply));
} catch (err) {
  writeFailClosedAndExit(\`Kado central hook request failed: \${err instanceof Error ? err.message : String(err)}\`);
}
`;

/** Quote an argument safely for POSIX shell execution in hook config commands. */
export const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Build the command string that invokes the central hook shim using
 * `endpoint.runtime` (absolute `process.execPath` on host runs, or `"node"`
 * inside container images mirroring `guardHookCommand`).
 */
export const buildShimCommand = (
  endpoint: HookEndpointConfig,
  harness: "claude" | "codex" | "opencode",
  event: HookEventNameType,
): string =>
  [
    shellQuote(endpoint.runtime ?? process.execPath),
    shellQuote(endpoint.shimPath),
    "--harness",
    shellQuote(harness),
    "--event",
    shellQuote(event),
    "--url",
    shellQuote(endpoint.url),
  ].join(" ");

const buildHookMatcherGroup = (
  endpoint: HookEndpointConfig,
  harness: "claude" | "codex",
  event: HookEventNameType,
): HookMatcherGroup => {
  const group: HookMatcherGroup = {
    hooks: [
      {
        type: "command",
        command: buildShimCommand(endpoint, harness, event),
        timeout: event === "pre-tool" ? 120 : 30,
      },
    ],
  };

  if (event === "pre-tool" || event === "post-tool") {
    group.matcher = "*";
  }

  return group;
};

/** Shared hook-group map builder for Claude Code and Codex command hooks. */
export const buildHookEventMap = (
  endpoint: HookEndpointConfig,
  harness: "claude" | "codex",
): HookEventMap => {
  const hooks: HookEventMap = {};

  for (const event of endpoint.events) {
    const native = NATIVE_HOOK_EVENT_NAMES[event];

    if (native) {
      hooks[native] = [buildHookMatcherGroup(endpoint, harness, event)];
    }
  }

  return hooks;
};
