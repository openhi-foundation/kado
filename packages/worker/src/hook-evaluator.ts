import { SWE_VERIFY_COMMAND_PATTERNS } from "@kado/protocol";
import {
  GlobError,
  HOOK_DECISION_RANK,
  isValidRegex,
  matchAnchoredGlob,
  matchesGlob,
  toRelativePosix,
  type CanonicalTool,
  type HookDecision,
  type HookEvaluationResult,
  type HookEventName,
  type HookPolicySpec,
  type HookRule,
  type LoopPhase,
  type NormalizedToolCall,
  type SkillCatalogEntry,
} from "@kado/protocol";
import {
  classifyShellCommand,
  compactObj,
  isCodeExecCall,
  isWriteOp,
} from "./guard";

const ALLOW_RESULT: HookEvaluationResult = {
  decision: "allow",
  stopAttempt: false,
  messages: [],
  injectedSkills: [],
  matchedRules: [],
};

export interface PhaseEvalOptions {
  readonly workdir?: string;
  readonly screenshotsDir?: string;
  readonly attachmentsDir?: string;
  readonly readOnlyTools?: ReadonlySet<string> | ReadonlyArray<string>;
  readonly verifyCommandPatterns?: ReadonlyArray<string>;
  readonly codemode?: boolean;
}

const normalizeToken = (raw: string): string =>
  raw
    .trim()
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replaceAll(/[\s_]+/g, "-");

const phaseDeny = (
  phase: string,
  slug: string,
  reason: string,
): HookEvaluationResult => ({
  decision: "deny",
  rule: `phase:${phase}:${slug}`,
  reason,
  stopAttempt: false,
  messages: [],
  injectedSkills: [],
  matchedRules: [`phase:${phase}:${slug}`],
});

const opsOfCall = (call: NormalizedToolCall): Set<CanonicalTool> =>
  new Set<CanonicalTool>([call.tool, ...call.targets.map((t) => t.op)]);

const checkPhaseWriteTargets = (
  phase: LoopPhase,
  call: NormalizedToolCall,
  opts?: PhaseEvalOptions,
): HookEvaluationResult | null => {
  const perms = phase.permissions;
  const deny = (slug: string, reason: string) =>
    phaseDeny(phase.phase, slug, reason);
  if (perms.writes === "deny")
    return deny(
      "writes-denied",
      `file modifications are denied during phase "${phase.phase}"`,
    );
  if (!call.targets.length)
    return deny(
      "unknown-target",
      `write target could not be verified inside workspace for phase "${phase.phase}"`,
    );
  const scoped =
    perms.writes === "artifacts-only" ||
    perms.writes === "scoped" ||
    perms.writableGlobs.length > 0;
  for (const target of call.targets) {
    const rel = toRelativePosix(target.path, opts?.workdir, false);
    if (rel === null) {
      const inExt =
        !scoped &&
        [opts?.screenshotsDir, opts?.attachmentsDir].some((d) =>
          Boolean(d && toRelativePosix(target.path, d, false)),
        );
      if (inExt) continue;
      return deny(
        "path-escape",
        `target "${target.path}" escapes the workspace during phase "${phase.phase}"`,
      );
    }
    if (
      scoped &&
      !perms.writableGlobs.some((g) =>
        safeGlob(() => matchAnchoredGlob(rel, g), false),
      )
    )
      return deny(
        "outside-writable-globs",
        `target "${rel}" is outside writable globs for phase "${phase.phase}"`,
      );
  }
  return null;
};

/** A glob that cannot be evaluated matches nothing for an allowlist and everything for an enforcing rule. */
const safeGlob = (match: () => boolean, onInvalid: boolean): boolean => {
  try {
    return match();
  } catch (e) {
    if (e instanceof GlobError) return onInvalid;
    throw e;
  }
};

/**
 * Pure deterministic enforcement of a LoopPhase's permissions against a
 * normalized tool call. Returns a `deny` result if blocked, else `null`.
 */
export const evaluatePhasePermissions = (
  phase: LoopPhase,
  call: NormalizedToolCall,
  opts?: PhaseEvalOptions,
): HookEvaluationResult | null => {
  const perms = phase.permissions;
  const deny = (slug: string, reason: string) =>
    phaseDeny(phase.phase, slug, reason);
  const deniedSet = new Set(perms.disallowedTools.map(normalizeToken));
  const ops = opsOfCall(call);
  if (
    deniedSet.has(normalizeToken(call.rawTool)) ||
    [...ops].some((op) => deniedSet.has(op))
  ) {
    return deny(
      "disallowed-tool",
      `tool "${call.rawTool}" (${call.tool}) is disallowed during phase "${phase.phase}"`,
    );
  }
  if (
    isCodeExecCall(call.rawTool, opts?.codemode) &&
    (perms.writes !== "workspace" ||
      perms.shell !== "workspace" ||
      perms.network === "deny")
  ) {
    return deny(
      "execute-denied",
      `Code Mode execute is denied during phase "${phase.phase}" because it cannot be verified by POSIX shell rules`,
    );
  }
  if (
    perms.writes !== "workspace" &&
    (call.tool === "mcp" || call.tool === "other") &&
    !new Set(opts?.readOnlyTools).has(call.rawTool)
  ) {
    return deny(
      "tool-denied",
      `unrecognized or MCP tool "${call.rawTool}" is denied in "${perms.writes}" write phase "${phase.phase}"`,
    );
  }
  if ([...ops].some(isWriteOp)) {
    const writeDenial = checkPhaseWriteTargets(phase, call, opts);
    if (writeDenial) return writeDenial;
  }
  if (call.tool === "shell") {
    const shellCheck = classifyShellCommand(
      call.command ?? "",
      perms.shell,
      perms.allowedShellPatterns,
      opts?.verifyCommandPatterns ?? SWE_VERIFY_COMMAND_PATTERNS,
    );
    if (!shellCheck.ok) return deny("shell-denied", shellCheck.reason);
  }
  return call.tool === "network" && perms.network === "deny"
    ? deny(
        "network-denied",
        `network access is denied during phase "${phase.phase}"`,
      )
    : null;
};

const ruleMatches = (
  rule: HookRule,
  ctx: {
    readonly event: HookEventName;
    readonly phase?: LoopPhase;
    readonly call?: NormalizedToolCall;
    readonly workdir?: string;
  },
): boolean => {
  const { event, phase, call, workdir } = ctx;
  const enforcing = rule.decision === "deny" || rule.decision === "hold";
  if (
    !rule.events.includes(event) ||
    (phase?.hooks.length && !enforcing && !phase.hooks.includes(rule.id))
  ) {
    return false;
  }
  const p = phase?.phase.toLowerCase();
  const id = phase?.id.toLowerCase();
  if (
    !rule.phases.includes("*") &&
    (!phase ||
      !rule.phases.some((x) => x.toLowerCase() === p || x.toLowerCase() === id))
  ) {
    return false;
  }
  if (
    rule.tools.length &&
    (!call || !rule.tools.some((t) => opsOfCall(call).has(t)))
  ) {
    return false;
  }
  if (
    rule.pathGlobs.length &&
    (!call?.targets.length ||
      !call.targets.some((t) => {
        const norm = toRelativePosix(t.path, workdir, true);
        return norm === null
          ? enforcing
          : rule.pathGlobs.some((g) =>
              safeGlob(() => matchesGlob(norm, g), enforcing),
            );
      }))
  ) {
    return false;
  }
  const cmd = call?.command ?? "";
  return (
    !rule.commandPatterns.length ||
    rule.commandPatterns.some((pat) =>
      isValidRegex(pat) ? new RegExp(pat, "i").test(cmd) : enforcing,
    )
  );
};

const dedupeKeyFor = (
  rule: HookRule,
  phase: LoopPhase | undefined,
  call: NormalizedToolCall | undefined,
): string | undefined =>
  rule.decision === "deny" || rule.decision === "hold" || rule.dedupe === "none"
    ? undefined
    : rule.dedupe === "once-per-session"
      ? `session:${rule.id}`
      : rule.dedupe === "once-per-phase"
        ? `phase:${phase?.id ?? "none"}:${rule.id}`
        : `target:${rule.id}:${call?.targets.map((t) => t.path).join(",") ?? call?.command ?? ""}`;

export interface EvaluateHookEventInput extends PhaseEvalOptions {
  readonly policy?: HookPolicySpec;
  readonly phase?: LoopPhase;
  readonly event: HookEventName;
  readonly call?: NormalizedToolCall;
  readonly dedupeSeen?: Set<string>;
}

/**
 * Evaluate phase permissions FIRST, then GFL-configured hook rules in order.
 * Short-circuits immediately on the first `deny` preserving its exact rule
 * and reason. Higher decision precedence wins across non-deny rules.
 */
export const evaluateHookEvent = (
  input: EvaluateHookEventInput,
): HookEvaluationResult => {
  const phaseDenial =
    input.event === "pre-tool" && input.phase && input.call
      ? evaluatePhasePermissions(input.phase, input.call, input)
      : null;
  if (phaseDenial) return phaseDenial;
  const policy = input.policy;
  if (!policy?.rules.length) return ALLOW_RESULT;
  const skillsByName = new Map(policy.skills.map((s) => [s.name, s]));
  let decision: HookDecision = "allow";
  let topRule: string | undefined;
  let topReason: string | undefined;
  let stopAttempt = false;
  const messages: string[] = [];
  const injectedSkills: SkillCatalogEntry[] = [];
  const seenSkills = new Set<string>();
  const matchedRules: string[] = [];
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, input)) continue;
    const dKey = dedupeKeyFor(rule, input.phase, input.call);
    if (dKey && input.dedupeSeen?.has(dKey)) continue;
    if (dKey) input.dedupeSeen?.add(dKey);
    matchedRules.push(rule.id);
    const reason = rule.reason ?? rule.message ?? rule.title;
    if (rule.decision === "deny") {
      return {
        decision: "deny",
        rule: rule.id,
        reason,
        stopAttempt: rule.stopAttempt,
        messages,
        injectedSkills,
        matchedRules,
      };
    }
    if (HOOK_DECISION_RANK[rule.decision] > HOOK_DECISION_RANK[decision]) {
      decision = rule.decision;
      topRule = rule.id;
      topReason = reason;
    }
    if (rule.stopAttempt) stopAttempt = true;
    if (rule.message) messages.push(rule.message);
    if (rule.skill && !seenSkills.has(rule.skill)) {
      const entry = skillsByName.get(rule.skill);
      if (entry) {
        injectedSkills.push(entry);
        seenSkills.add(rule.skill);
      }
    }
  }
  return compactObj({
    decision,
    rule: topRule,
    reason: topReason,
    stopAttempt,
    messages,
    injectedSkills,
    matchedRules,
  });
};
