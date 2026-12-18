import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { CentralHookRequest } from "@kado/agents";
import type { CentralHookResponse } from "@kado/agents";
import {
  formatEvidenceToken,
  toRelativePosix,
  type CommandReceipt,
  type HookEventName,
  type HookPolicySpec,
  type JsonValue,
  type LoopPhase,
  type NormalizedToolCall,
} from "@kado/protocol";
import type { z } from "zod";
import {
  compactObj,
  isWriteOp,
  parseHookPayload,
  refineWriteTargets,
  toToolCall,
  type ParsedHookCall,
  type ParsedHookRequest,
  type ToolCall,
} from "./guard";
import { evaluateHookEvent, type PhaseEvalOptions } from "./hook-evaluator";

type HookHarness = z.infer<typeof CentralHookRequest.shape.harness>;

export interface HookEngineCallbacks {
  /** Non-overridable Kado security guard check (secrets, decoys, egress, controls). */
  readonly securityCheck: (call: ToolCall) => Promise<{
    readonly decision: "allow" | "deny";
    readonly reason: string;
  }>;
  /** Optional post-tool security check (e.g. proxy refusal + steering). */
  readonly postToolCheck?: (
    call: ToolCall,
    response: JsonValue | undefined,
  ) => { readonly blocked?: string; readonly additionalContext?: string };
  /** Emit structured lifecycle events for coordinator observability. */
  readonly onEvent?: (type: string, data: Record<string, JsonValue>) => void;
  /** Optional hook to immediately stop the attempt on `stopAttempt: true`. */
  readonly onStopAttempt?: (reason: string) => void;
}

export type HookEngineOptions = Omit<PhaseEvalOptions, "workdir" | "codemode">;

const safeRealpath = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

const verifyWriteTargets = (
  workdir: string,
  call: NormalizedToolCall,
  opts?: HookEngineOptions,
): { existing: Set<string>; err?: string } => {
  const existing = new Set<string>();
  const fail = (err: string) => ({ existing, err });
  const writes = call.targets.filter((t) => isWriteOp(t.op));
  if (!writes.length) return { existing };
  const rootReal = safeRealpath(workdir);
  if (!rootReal) return fail(`Workspace "${workdir}" could not be resolved.`);
  const roots = [workdir, opts?.screenshotsDir, opts?.attachmentsDir].flatMap(
    (d, i) => {
      const r = d ? (i ? safeRealpath(d) : rootReal) : undefined;
      return r && d ? [[r, d] as const] : [];
    },
  );
  for (const t of writes) {
    let [dirReal, rel] = [rootReal, t.path];
    if (isAbsolute(t.path)) {
      const hit = roots
        .map(
          ([r, d]) =>
            [
              r,
              [r, resolve(d)].find(
                (x) => t.path === x || t.path.startsWith(`${x}${sep}`),
              ),
            ] as const,
        )
        .find(([, p]) => p !== undefined);
      if (!hit || hit[1] === undefined)
        return fail(`Write target "${t.path}" resolves outside the workspace.`);
      [dirReal, rel] = [hit[0], t.path.slice(hit[1].length)];
    }
    const outside = `Write target "${t.path}" resolves outside the allowed directory.`;
    let cursor = dirReal;
    let live = dirReal;
    let missing = false;
    for (const part of rel.split(/[\\/]/)) {
      if (part === "..") {
        if (missing || cursor === dirReal) return fail(outside);
        cursor = dirname(cursor);
        live = cursor;
      } else if (part && part !== ".") {
        cursor = `${cursor}${sep}${part}`;
        if (!missing) {
          try {
            if (lstatSync(cursor).isSymbolicLink())
              return fail(
                `Write target "${t.path}" traverses symlink "${cursor}".`,
              );
            live = cursor;
          } catch {
            missing = true;
          }
        }
      }
    }
    const real = safeRealpath(live);
    if (!real || (real !== dirReal && !real.startsWith(`${dirReal}${sep}`)))
      return fail(outside);
    if (
      t.op === "write" &&
      existsSync(isAbsolute(t.path) ? t.path : resolve(rootReal, t.path))
    )
      existing.add(t.path);
  }
  return { existing };
};

export const centralDeny = (
  rule: string,
  reason: string,
  stopAttempt = false,
): CentralHookResponse => ({
  decision: "deny",
  rule,
  reason,
  stopAttempt,
  injectedSkills: [],
});

/**
 * Per-attempt central hook engine bridging all agent harnesses into Kado's
 * security guard (FIRST, non-overridable), active phase permissions, GFL hook
 * rules, contextual skill injection, and bounded stop-gate verification.
 */
export class HookEngine {
  private activePhase: LoopPhase | undefined;
  private readonly dedupeSeen = new Set<string>();
  private stopBlocks = 0;
  private statusEvidence = new Set<string>();
  private readonly observed = new Set<string>();
  private lastCheckReceipts: ReadonlyArray<CommandReceipt> = [];

  public constructor(
    private readonly policy: HookPolicySpec | undefined,
    private readonly workdir: string,
    private readonly callbacks: HookEngineCallbacks,
    private readonly options?: HookEngineOptions,
  ) {}

  public setActivePhase(phase: LoopPhase | undefined): void {
    this.activePhase = phase;
    this.observed.clear();
    this.setPhaseStatus({ evidence: [] });
  }

  public setPhaseStatus(input: {
    readonly evidence: ReadonlyArray<string>;
    readonly checkReceipts?: ReadonlyArray<CommandReceipt>;
  }): void {
    this.stopBlocks = 0;
    this.statusEvidence = new Set(input.evidence);
    this.lastCheckReceipts = input.checkReceipts ?? [];
  }

  /** Return deduplicated evidence observed during the active phase. */
  public observedEvidence = (): ReadonlyArray<string> =>
    [...new Set([...this.statusEvidence, ...this.observed])].slice(0, 50);

  public getPhase = (): LoopPhase | undefined => this.activePhase;

  private emit(type: string, data: Record<string, JsonValue | undefined>) {
    this.callbacks.onEvent?.(type, compactObj(data));
  }

  private respond(
    harness: HookHarness,
    event: HookEventName,
    call?: NormalizedToolCall,
    opts?: { readonly codemode?: boolean; readonly postContext?: string },
  ): CentralHookResponse {
    const ev = evaluateHookEvent({
      ...this.options,
      policy: this.policy,
      phase: this.activePhase,
      event,
      call,
      workdir: this.workdir,
      codemode: opts?.codemode,
      dedupeSeen: this.dedupeSeen,
    });
    const cb = this.callbacks;
    if (ev.decision !== "allow") {
      this.emit("hook.decision", {
        harness,
        event,
        decision: ev.decision,
        rule: ev.rule,
        phase: this.activePhase?.phase,
        tool: call?.tool,
      });
      if (ev.stopAttempt && /^(?:deny|hold)$/.test(ev.decision))
        cb.onStopAttempt?.(ev.reason ?? "Stopped by central hook policy.");
      if (ev.decision === "nudge")
        this.emit("skill.nudged", { harness, rules: [...ev.matchedRules] });
    }
    if (ev.injectedSkills.length)
      this.emit("skill.injected", {
        harness,
        skills: ev.injectedSkills.map((s) => s.name),
      });
    const ctx = opts?.postContext
      ? [opts.postContext, ...ev.messages]
      : ev.messages;
    return compactObj({
      decision: ev.decision,
      rule: ev.rule,
      reason: ev.reason,
      stopAttempt: ev.stopAttempt,
      additionalContext: ctx.length ? ctx.join("\n\n") : undefined,
      injectedSkills: ev.injectedSkills,
    });
  }

  private deny(
    harness: HookHarness,
    event: HookEventName,
    rule: string,
    reason: string,
    extra?: {
      layer?: string;
      tool?: string;
      phase?: string;
      stopAttempt?: boolean;
    },
  ): CentralHookResponse {
    this.emit("hook.decision", {
      harness,
      event,
      decision: "deny",
      rule,
      reason,
      ...extra,
    });
    return centralDeny(rule, reason, extra?.stopAttempt);
  }

  private async handlePreTool(
    harness: HookHarness,
    call: ParsedHookCall | undefined,
  ): Promise<CentralHookResponse> {
    const fail = (
      rule: string,
      reason: string,
      tool?: string,
      stopAttempt?: boolean,
    ) =>
      this.deny(harness, "pre-tool", rule, reason, {
        layer: "security",
        tool,
        stopAttempt,
      });
    if (!call)
      return fail(
        "kado:malformed-tool-call",
        "Pre-tool hook payload is missing tool name.",
      );
    const sec = await this.callbacks.securityCheck(toToolCall(call));
    if (sec.decision === "deny")
      return fail("kado:security-guard", sec.reason, call.rawTool, true);
    const { existing, err } = verifyWriteTargets(
      this.workdir,
      call.normalized,
      this.options,
    );
    if (err) return fail("kado:symlink-escape", err, call.normalized.tool);
    return this.respond(
      harness,
      "pre-tool",
      refineWriteTargets(call.normalized, existing),
      { codemode: call.codemode },
    );
  }

  private checkStopGate(harness: HookHarness): CentralHookResponse | undefined {
    const p = this.activePhase;
    if (!p || this.stopBlocks >= 3) return undefined;
    const failed: string[] = [];
    const available = new Set(this.observedEvidence());
    for (const c of this.lastCheckReceipts) {
      if (c.status === "failed")
        failed.push(
          c.outputSummary
            ? `${c.name} (${c.outputSummary.slice(0, 120)})`
            : c.name,
        );
      else if (c.status === "passed") {
        const tok = formatEvidenceToken("check", c.name);
        if (tok) available.add(tok);
      }
    }
    const missing = p.permissions.requireEvidence.filter(
      (r) => !available.has(r),
    );
    if (!failed.length && !missing.length) return undefined;
    this.stopBlocks += 1;
    const msg = [
      failed.length && `failed checks: ${failed.join(", ")}`,
      missing.length && `missing evidence: ${missing.join(", ")}`,
    ]
      .filter(Boolean)
      .join("; ");
    return this.deny(
      harness,
      "stop",
      `phase:${p.phase}:stop-gate`,
      `Cannot leave phase "${p.phase}" (${msg}).`,
      { phase: p.phase },
    );
  }

  private handlePostTool(
    harness: HookHarness,
    payload: ParsedHookRequest,
  ): CentralHookResponse {
    const c = payload.call;
    const post =
      c && this.callbacks.postToolCheck?.(toToolCall(c), payload.toolResponse);
    if (post?.blocked && c) {
      this.callbacks.onStopAttempt?.(post.blocked);
      return this.deny(
        harness,
        "post-tool",
        "kado:post-tool-security",
        post.blocked,
        { layer: "post-tool-security", tool: c.rawTool, stopAttempt: true },
      );
    }
    const res = this.respond(harness, "post-tool", c?.normalized, {
      codemode: c?.codemode,
      postContext: post?.additionalContext,
    });
    if (c && !/^(?:deny|hold)$/.test(res.decision) && !payload.isFailedPostTool)
      this.recordObserved(c.normalized);
    return res;
  }

  public async handle(
    harness: HookHarness,
    event: HookEventName,
    rawBody: unknown,
  ): Promise<CentralHookResponse> {
    const parsed = CentralHookRequest.safeParse({
      harness,
      event,
      raw: rawBody,
    });
    const payload = parsed.success
      ? parseHookPayload(harness, parsed.data.raw)
      : undefined;
    if (!payload) {
      if (event === "post-tool")
        this.callbacks.onStopAttempt?.("Malformed post-tool hook request.");
      return {
        decision: event !== "session-end" ? "deny" : "allow",
        reason: "Malformed central hook request.",
        stopAttempt: event === "post-tool",
        injectedSkills: [],
      };
    }
    if (event === "pre-tool") return this.handlePreTool(harness, payload.call);
    if (event === "post-tool") return this.handlePostTool(harness, payload);
    return (
      (event === "stop" && this.checkStopGate(harness)) ||
      this.respond(harness, event, payload.call?.normalized, {
        codemode: payload.call?.codemode,
      })
    );
  }

  private recordObserved(call: NormalizedToolCall): void {
    const add = (k: "read" | "write" | "command", v: string) => {
      const tok = formatEvidenceToken(k, v);
      if (tok) this.observed.add(tok);
    };
    for (const t of call.targets)
      add(
        isWriteOp(t.op) ? "write" : "read",
        toRelativePosix(t.path, this.workdir, true) ?? t.path,
      );
    const write = isWriteOp(call.tool);
    if (
      !call.targets.length &&
      (write || call.tool === "read" || call.tool === "search")
    )
      add(write ? "write" : "read", call.rawTool);
    if (call.tool === "shell" && call.command) add("command", call.command);
  }
}
