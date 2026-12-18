import { z } from "zod";
import {
  MAX_PHASE_CHECKS,
  MAX_PHASE_INSTRUCTIONS,
  MAX_PHASE_SKILLS,
  SafeRegexPattern,
  gflKeyword,
  unquoteGflLiteral,
} from "./gfl-values";
import {
  GflKeyword,
  GflKeywordList,
  GflStringList,
  lowerVars,
  matchAnchoredGlob,
  parseWithPrefix,
} from "./hooks";
import { globError } from "./glob";
import { outsideCodeFences } from "./questions";
import { ModelSize } from "./roles";
import type { GflWorkflow, WorkflowStep } from "./workflows";
import {
  Slug,
  StepId,
  StepKind,
  gflWorkflow,
  readGflStructure,
} from "./workflows";

/** Write authority granted to an agent during a single loop phase. */
export const PhaseWriteMode = z.enum([
  "deny",
  "artifacts-only",
  "scoped",
  "workspace",
]);
export const PHASE_WRITE_MODES = PhaseWriteMode.options;
export type PhaseWriteMode = z.infer<typeof PhaseWriteMode>;

/** Shell execution authority granted to an agent during a single loop phase. */
export const PhaseShellMode = z.enum([
  "deny",
  "read-only",
  "verify-only",
  "workspace",
]);
export const PHASE_SHELL_MODES = PhaseShellMode.options;
export type PhaseShellMode = z.infer<typeof PhaseShellMode>;

/** Network egress mode within Kado's non-overridable egress boundary. */
export const PhaseNetworkMode = z.enum(["deny", "egress-allowlist"]);
export const PHASE_NETWORK_MODES = PhaseNetworkMode.options;
export type PhaseNetworkMode = z.infer<typeof PhaseNetworkMode>;

/** How the worker drives phases across coding-agent sessions. */
export const SessionMode = z.enum([
  "single-session-hooks",
  "phase-sessions",
  "auto",
]);
export const SESSION_MODES = SessionMode.options;
export type SessionMode = z.infer<typeof SessionMode>;

export const DecisionEdgeKind = z.enum(["proceed", "retry", "hold"]);
export const DECISION_EDGE_KINDS = DecisionEdgeKind.options;
export type DecisionEdgeKind = z.infer<typeof DecisionEdgeKind>;

const hasUnsafeGlobPath = (pattern: string): boolean => {
  const t = pattern.trim();
  return (
    !t ||
    pattern.includes("\0") ||
    /^[a-zA-Z]:/.test(t) ||
    /^[\\/]/.test(t) ||
    t.split(/[\\/]/).some((s) => s === "..")
  );
};

const WritableGlob = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (p) => !hasUnsafeGlobPath(p),
    "writableGlob must be workspace-relative without '..' segments, drive letters, or NUL bytes",
  )
  .refine(
    (p) => !globError(p.replaceAll("\\", "/")),
    "writableGlob is not a valid glob",
  );

/** Raw un-defaulted permission fields so `.partial()` never clobbers omitted keys. */
const PhasePermissionsFields = {
  writes: PhaseWriteMode,
  writableGlobs: z.array(WritableGlob).max(50),
  shell: PhaseShellMode,
  allowedShellPatterns: z.array(SafeRegexPattern).max(50),
  network: PhaseNetworkMode,
  disallowedTools: z.array(z.string().min(1).max(80)).max(50),
  requireEvidence: z.array(z.string().min(1).max(80)).max(20),
};

const validateAgentLoopGraph = (
  loop: {
    start: string;
    phases: ReadonlyArray<{ id: string; next: ReadonlyArray<{ to: string }> }>;
  },
  ctx: z.RefinementCtx,
): void => {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const ids = new Set<string>();
  for (const [i, p] of loop.phases.entries()) {
    if (ids.has(p.id))
      issue(["phases", i, "id"], `duplicate phase id "${p.id}"`);
    ids.add(p.id);
  }
  if (!ids.has(loop.start))
    issue(["start"], `start phase "${loop.start}" does not exist in phases`);
  loop.phases.forEach((p, pi) =>
    p.next.forEach((e, ei) => {
      if (!ids.has(e.to))
        issue(
          ["phases", pi, "next", ei, "to"],
          `edge target "${e.to}" does not exist in phases`,
        );
    }),
  );
};

const loopContracts = (strict: boolean) => {
  const o = strict ? z.strictObject : z.object;
  const F = PhasePermissionsFields;
  const s80 = z.string().min(1).max(80);
  const PhasePermissions = o({
    writes: F.writes.default("deny"),
    writableGlobs: F.writableGlobs.default([]),
    shell: F.shell.default("read-only"),
    allowedShellPatterns: F.allowedShellPatterns.default([]),
    network: F.network.default("egress-allowlist"),
    disallowedTools: F.disallowedTools.default([]),
    requireEvidence: F.requireEvidence.default([]),
  });
  const StepSkillRef = o({
    name: Slug,
    inject: z.enum(["always", "on-match"]).default("on-match"),
  });
  const StepCheck = o({
    name: s80,
    command: z.string().min(1).max(500).optional(),
    mode: z.enum(["advisory", "required"]).default("required"),
    runIn: z.enum(["agent", "worker", "ci"]).default("worker"),
  });
  const LoopEdge = o({
    label: z.string().min(1).max(60).optional(),
    to: StepId,
    kind: DecisionEdgeKind.optional(),
  });
  const CommandReceipt = o({
    name: s80,
    command: z.string().min(1).max(500),
    exitCode: z.int(),
    durationMs: z.int().min(0),
    status: z.enum(["passed", "failed", "skipped", "unavailable"]),
    outputSummary: z.string().max(2000).optional(),
  });
  const PhasePermissionsOverride = o(F).partial();
  const LoopPhase = o({
    id: StepId,
    title: z.string().min(1).max(200),
    kind: StepKind,
    phase: z.string().min(1).max(64),
    role: s80.optional(),
    description: z.string().max(4000).optional(),
    instructions: z.string().max(MAX_PHASE_INSTRUCTIONS).optional(),
    permissions: PhasePermissions,
    skills: z.array(StepSkillRef).max(MAX_PHASE_SKILLS).default([]),
    checks: z.array(StepCheck).max(MAX_PHASE_CHECKS).default([]),
    hooks: z.array(Slug).max(20).default([]),
    maxIterations: z.int().min(1).max(20).default(3),
    modelSize: ModelSize.optional(),
    next: z.array(LoopEdge).max(10).default([]),
  });
  return {
    PhasePermissions,
    StepSkillRef,
    StepCheck,
    LoopEdge,
    CommandReceipt,
    PhasePermissionsOverride,
    PhaseOverride: o({
      permissions: PhasePermissionsOverride.optional(),
      addChecks: z.array(StepCheck).max(MAX_PHASE_CHECKS).optional(),
      addSkills: z.array(Slug).max(20).optional(),
      instructions: z.string().max(4000).optional(),
      modelSize: ModelSize.optional(),
    }),
    LoopPhase,
    AgentLoopSpec: o({
      name: Slug,
      version: z.string().min(1).max(40).default("1"),
      description: z.string().max(4000).optional(),
      start: StepId,
      maxCycles: z.int().min(1).max(20).default(3),
      sessionMode: SessionMode.default("auto"),
      hookWorkflows: z.array(Slug).max(20).default([]),
      phases: z.array(LoopPhase).min(1).max(50),
    }).superRefine(validateAgentLoopGraph),
    PhaseEvidenceReceipt: o({
      phaseId: StepId,
      phase: z.string().min(1).max(64),
      cycle: z.int().min(1).max(100),
      status: z.enum(["passed", "failed", "held", "skipped"]),
      evidence: z.array(s80).max(50).default([]),
      commands: z.array(CommandReceipt).max(30).default([]),
      treeHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      completedAt: z.iso.datetime({ offset: true }),
    }),
  };
};

export const {
  PhasePermissions,
  StepSkillRef,
  StepCheck,
  LoopEdge,
  CommandReceipt,
  PhasePermissionsOverride,
  PhaseOverride,
  LoopPhase,
  AgentLoopSpec,
  PhaseEvidenceReceipt,
} = loopContracts(true);
export const {
  PhasePermissionsOverride: StoredPhasePermissionsOverride,
  PhaseOverride: StoredPhaseOverride,
  LoopPhase: StoredLoopPhase,
  AgentLoopSpec: StoredAgentLoopSpec,
  PhaseEvidenceReceipt: StoredPhaseEvidenceReceipt,
} = loopContracts(false);

export type PhasePermissions = z.infer<typeof PhasePermissions>;
export type StepSkillRef = z.infer<typeof StepSkillRef>;
export type StepCheck = z.infer<typeof StepCheck>;
export type LoopEdge = z.infer<typeof LoopEdge>;
export type CommandReceipt = z.infer<typeof CommandReceipt>;
export type PhasePermissionsOverride = z.infer<typeof PhasePermissionsOverride>;
export type PhaseOverride = z.infer<typeof PhaseOverride>;
export type LoopPhase = z.infer<typeof LoopPhase>;
export type AgentLoopSpec = z.infer<typeof AgentLoopSpec>;
export type PhaseEvidenceReceipt = z.infer<typeof PhaseEvidenceReceipt>;

export const PhaseTransitionResult = z.discriminatedUnion("allowed", [
  z.strictObject({
    allowed: z.literal(true),
    nextPhase: LoopPhase,
    nextCycle: z.int().min(1),
  }),
  z.strictObject({
    allowed: z.literal(false),
    reason: z.string(),
    missingEvidence: z.array(z.string()).optional(),
  }),
]);
export type PhaseTransitionResult = z.infer<typeof PhaseTransitionResult>;

const PhaseSkillInput = z.union([
  GflKeyword.transform((name) => ({ name })),
  z.object({ name: GflKeyword, inject: GflKeyword.optional() }),
]);

const PhaseVarsSchema = z.object({
  writes: GflKeyword.pipe(PhaseWriteMode).optional(),
  shell: GflKeyword.pipe(PhaseShellMode).optional(),
  network: GflKeyword.pipe(PhaseNetworkMode).optional(),
  "writable-globs": GflStringList.optional(),
  "allowed-shell": GflStringList.optional(),
  "disallowed-tools": GflKeywordList.optional(),
  "require-evidence": GflStringList.optional(),
  skills: z.array(PhaseSkillInput).max(MAX_PHASE_SKILLS).optional(),
  checks: z.array(StepCheck).max(MAX_PHASE_CHECKS).optional(),
  "max-iterations": z.int().min(1).max(20).optional(),
  phase: GflKeyword.pipe(z.string().min(1).max(64)).optional(),
  instructions: z.string().max(MAX_PHASE_INSTRUCTIONS).optional(),
  "model-size": GflKeyword.pipe(ModelSize).optional(),
  hooks: GflKeywordList.optional(),
});

const readPhase = (step: WorkflowStep): LoopPhase | { error: string } => {
  const prefix = `step "${step.id}"`;
  const v = parseWithPrefix(PhaseVarsSchema, lowerVars(step.variables), prefix);
  if ("error" in v) {
    return v;
  }
  return parseWithPrefix(
    LoopPhase,
    {
      id: step.id,
      title: step.title,
      kind: step.kind,
      phase:
        v.phase?.toLowerCase() ??
        step.title.trim().toLowerCase().replaceAll(/\s+/g, "-").slice(0, 64),
      role: step.role,
      description: step.description,
      instructions: v.instructions,
      permissions: {
        writes: v.writes,
        shell: v.shell,
        network: v.network,
        writableGlobs: v["writable-globs"],
        allowedShellPatterns: v["allowed-shell"],
        disallowedTools: v["disallowed-tools"],
        requireEvidence: v["require-evidence"],
      },
      skills: v.skills,
      checks: v.checks,
      hooks: v.hooks,
      maxIterations: v["max-iterations"],
      modelSize: v["model-size"],
      next: step.next.map(({ label, to }) => (label ? { label, to } : { to })),
    },
    prefix,
  );
};

/** Compile a GFL diagram into a validated, domain-agnostic AgentLoopSpec. */
export const readAgentLoop = (
  gfl: GflWorkflow,
  options?: { version?: string },
): AgentLoopSpec | { error: string } => {
  const read = readGflStructure(gfl);
  if ("error" in read) {
    return read;
  }
  const key = `"${gfl.key}"`;
  const v = parseWithPrefix(
    z.object({
      "max-cycles": z.int().min(1).max(20).optional(),
      "session-mode": GflKeyword.pipe(SessionMode).optional(),
      "hook-workflows": GflKeywordList.optional(),
    }),
    lowerVars(read.variables),
    key,
  );
  if ("error" in v) {
    return v;
  }
  const phases: LoopPhase[] = [];
  for (const step of read.steps) {
    const phase = readPhase(step);
    if ("error" in phase) {
      return phase;
    }
    phases.push(phase);
  }
  return parseWithPrefix(
    AgentLoopSpec,
    {
      name: gflKeyword(unquoteGflLiteral(gfl.key)),
      version: options?.version,
      description: gfl.description,
      start: read.start,
      maxCycles: v["max-cycles"],
      sessionMode: v["session-mode"],
      hookWorkflows: v["hook-workflows"],
      phases,
    },
    key,
  );
};

const OODA_SPECS = [
  "Observe|Inspect the workspace, primary sources, and live state without modifying files.|2",
  "Orient|Synthesize findings, check existing definitions for reuse, and map constraints.|3",
  "Decide|Commit to a bounded plan with explicit acceptance checks, revise observations, or hold.|4:proceed,1:revise,7:hold|decision",
  "Act|Carry out the planned change within the workspace and safety boundary.|5|task|workspace|workspace",
  "Verify|Run checks against the resulting state without making unverified edits.|6:pass,1:retry,7:escalate|decision|deny|verify-only",
  "Done|All required phase checks passed.||milestone|deny|deny",
  "Hold|Paused awaiting clarification, approval, or manual intervention.||wait|deny|deny",
] as const;

/** Canonical built-in OODA agent loop expressed as a GFL workflow diagram. */
export const defaultOodaLoopGfl = (): GflWorkflow => ({
  ...gflWorkflow({
    key: "ooda-loop",
    title: "Default OODA agent loop",
    lanes: ["Agent"],
    steps: OODA_SPECS.map((row, i) => {
      const [
        title,
        description,
        edges,
        kindRaw = "task",
        writesRaw = "deny",
        shellRaw = "read-only",
      ] = row.split("|");
      const writes = PhaseWriteMode.parse(writesRaw);
      const shell = PhaseShellMode.parse(shellRaw);
      const variables: Record<string, string | string[]> = {
        ".phase": title.toLowerCase(),
        ".writes": writes,
        ".shell": shell,
      };
      if (writes === "deny" && shell !== "deny") {
        variables[".disallowed-tools"] = ["edit", "write", "create", "delete"];
      }
      const step: Parameters<typeof gflWorkflow>[0]["steps"][number] = {
        id: String(i + 1),
        title,
        description,
        kind: StepKind.parse(kindRaw),
        role: "Agent",
        variables,
      };
      if (edges) {
        step.next = edges.split(",").map((e) => {
          const [to, label] = e.split(":");
          return label ? { label, to } : { to };
        });
      }
      return step;
    }),
  }),
  description:
    "Default phase-gated OODA loop: Observe (read-only), Orient (read-only), Decide (read-only), Act (workspace), Verify (verify-only).",
  variables: { ".max-cycles": 3, ".session-mode": "auto" },
});

/** Compiled default OODA AgentLoopSpec derived from defaultOodaLoopGfl(). */
export const defaultOodaLoop = (): AgentLoopSpec => {
  const compiled = readAgentLoop(defaultOodaLoopGfl(), { version: "1" });
  if ("error" in compiled)
    throw new Error(`default OODA loop is invalid: ${compiled.error}`);
  return compiled;
};

/** Look up a phase by its step id. */
export const phaseById = (
  loop: AgentLoopSpec,
  id: string,
): LoopPhase | undefined => loop.phases.find((p) => p.id === id);

const RETRY_LABELS = new Set(["retry", "no", "revise"]);
const HOLD_LABELS = new Set(["hold", "escalate"]);

/** Classify an outgoing decision edge, honoring explicit `edge.kind` before topology/label. */
export const classifyDecisionEdge = (
  loop: AgentLoopSpec,
  fromIndex: number,
  edge: LoopEdge,
): DecisionEdgeKind => {
  const toIndex = loop.phases.findIndex((p) => p.id === edge.to);
  const label = edge.label?.toLowerCase() ?? "";
  return edge.kind
    ? edge.kind
    : (toIndex >= 0 && toIndex <= fromIndex) || RETRY_LABELS.has(label)
      ? "retry"
      : (toIndex >= 0 && loop.phases[toIndex]?.kind === "wait") ||
          HOLD_LABELS.has(label)
        ? "hold"
        : "proceed";
};

const DECISION_LINE_RE =
  /^\s*\*{0,2}Decision(?::\*{0,2}|\*{0,2}:)\s*(.+?)\s*$/i;

/** Extract the last valid `Decision: <label>` directive outside fenced code blocks. */
export const parseDecisionOutcome = (
  summary: string,
  allowedLabels: ReadonlyArray<string>,
): string | undefined => {
  if (!allowedLabels.length || !summary) return undefined;
  const lines = summary.trimEnd().split("\n");
  const outside = outsideCodeFences(lines);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!outside[i]) continue;
    const raw = DECISION_LINE_RE.exec(lines[i])?.[1];
    if (raw) {
      const lower = raw
        .replaceAll(/^[`"'*]+|[`"'*]+$/g, "")
        .replaceAll(/[.!?,;:]+$/g, "")
        .replaceAll(/^[`"'*]+|[`"'*]+$/g, "")
        .trim()
        .toLowerCase();
      return allowedLabels.find((l) => l.toLowerCase() === lower);
    }
  }
  return undefined;
};

export interface PhaseTransitionInput {
  readonly loop: AgentLoopSpec;
  readonly fromId: string;
  readonly toId: string;
  readonly providedEvidence: ReadonlyArray<string>;
  readonly outcomeLabel?: string;
  readonly cycle?: number;
}

const denyPhase = (reason: string): PhaseTransitionResult => ({
  allowed: false,
  reason,
});

/** Validate a phase transition fail-closed against edges, evidence, and maxCycles. */
export const canTransitionPhase = (
  input: PhaseTransitionInput,
): PhaseTransitionResult => {
  const { loop, fromId, toId, outcomeLabel, cycle = 1 } = input;
  const from = phaseById(loop, fromId);
  const nextPhase = phaseById(loop, toId);
  if (!from || !nextPhase) {
    return denyPhase(
      `unknown ${!from ? `source phase "${fromId}"` : `target phase "${toId}"`}`,
    );
  }
  if (!Number.isInteger(cycle) || cycle < 1) {
    return denyPhase(`invalid cycle "${String(cycle)}": expected integer >= 1`);
  }
  if (from.kind === "decision" && outcomeLabel === undefined) {
    return denyPhase(
      `decision phase "${from.phase}" requires an explicit outcome label`,
    );
  }
  if (
    !from.next.some(
      (e) =>
        e.to === toId &&
        (outcomeLabel === undefined ||
          e.label?.toLowerCase() === outcomeLabel.toLowerCase()),
    )
  ) {
    return denyPhase(
      `no edge from "${from.id}" (${from.phase}) to "${nextPhase.id}" (${nextPhase.phase})${outcomeLabel ? ` for outcome "${outcomeLabel}"` : ""}`,
    );
  }
  const isLoopBack =
    loop.phases.findIndex((p) => p.id === nextPhase.id) <=
    loop.phases.findIndex((p) => p.id === from.id);
  const nextCycle = isLoopBack ? cycle + 1 : cycle;
  if (nextCycle > loop.maxCycles) {
    return denyPhase(
      `cycle limit exceeded (${nextCycle} > ${loop.maxCycles}) transitioning from "${from.phase}" to "${nextPhase.phase}"`,
    );
  }
  if (!isLoopBack && nextPhase.kind !== "wait") {
    const provided = new Set(input.providedEvidence);
    const missing = from.permissions.requireEvidence.filter(
      (r) => !provided.has(r),
    );
    if (missing.length) {
      return {
        allowed: false,
        reason: `phase "${from.phase}" is missing required evidence: ${missing.join(", ")}`,
        missingEvidence: missing,
      };
    }
  }
  return { allowed: true, nextPhase, nextCycle };
};

const checkCap = <T>(items: T[], max: number, label: string): T[] => {
  if (items.length > max)
    throw new Error(`${label} (${items.length}) exceeds maximum of ${max}`);
  return items;
};

const unionUnique = (a: ReadonlyArray<string>, b?: ReadonlyArray<string>) => [
  ...new Set([...a, ...(b ?? [])]),
];

const stripRelPrefix = (glob: string): string =>
  glob.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");

const isGlobCoveredBy = (overrideGlob: string, baseGlob: string): boolean => {
  const normO = stripRelPrefix(overrideGlob);
  const normB = stripRelPrefix(baseGlob);
  return (
    normB === "**" ||
    normB === normO ||
    (normB.endsWith("/**")
      ? normO.startsWith(normB.slice(0, -2))
      : !/[*?[{]/.test(normO) && matchAnchoredGlob(normO, normB))
  );
};

const narrowList = (
  base: ReadonlyArray<string>,
  override: ReadonlyArray<string> | undefined,
  opts: {
    readonly skipWhenEmpty: boolean;
    readonly covers: (o: string, b: string) => boolean;
    readonly isValid?: (s: string) => boolean;
  },
): { readonly patterns: string[]; readonly emptyIntersection: boolean } => {
  const { skipWhenEmpty, covers, isValid } = opts;
  if (skipWhenEmpty && !base.length) {
    return { patterns: [], emptyIntersection: false };
  }
  const vb = isValid ? base.filter(isValid) : [...base];
  if (!override?.length) {
    return { patterns: vb, emptyIntersection: base.length > 0 && !vb.length };
  }
  const vo = isValid ? override.filter(isValid) : [...override];
  if (!vo.length) return { patterns: [], emptyIntersection: true };
  if (!base.length) return { patterns: vo, emptyIntersection: false };
  const patterns = vo.filter((o) => vb.some((b) => covers(o, b)));
  return { patterns, emptyIntersection: !patterns.length };
};

const minMode = <T extends string>(
  base: T,
  ov: T | undefined,
  order: ReadonlyArray<T>,
): T =>
  ov !== undefined && order.indexOf(ov) < order.indexOf(base) ? ov : base;

/** Monotonically tighten phase permissions; disjoint globs/patterns fail closed to `"deny"`. */
export const tightenPermissions = (
  base: PhasePermissions,
  ov: PhasePermissionsOverride,
): PhasePermissions => {
  const nw = narrowList(base.writableGlobs, ov.writableGlobs, {
    skipWhenEmpty: base.writes !== "workspace",
    covers: isGlobCoveredBy,
    isValid: (g) => !hasUnsafeGlobPath(g),
  });
  const ns = narrowList(base.allowedShellPatterns, ov.allowedShellPatterns, {
    skipWhenEmpty: base.shell !== "workspace",
    covers: (o, b) => o === b,
  });
  const writes = nw.emptyIntersection
    ? "deny"
    : minMode(base.writes, ov.writes, PHASE_WRITE_MODES);
  const shell = ns.emptyIntersection
    ? "deny"
    : minMode(base.shell, ov.shell, PHASE_SHELL_MODES);
  const u = unionUnique;
  return {
    writes,
    writableGlobs: writes === "deny" ? [] : nw.patterns,
    shell,
    allowedShellPatterns: shell === "deny" ? [] : ns.patterns,
    network: minMode(base.network, ov.network, PHASE_NETWORK_MODES),
    disallowedTools: checkCap(
      u(base.disallowedTools, ov.disallowedTools),
      50,
      "disallowedTools",
    ),
    requireEvidence: checkCap(
      u(base.requireEvidence, ov.requireEvidence),
      20,
      "requireEvidence",
    ),
  };
};

/** Clamp a repository `AgentLoopSpec` unbypassably against an org baseline. */
export const tightenAgainstOrgBaseline = (
  repoLoop: AgentLoopSpec,
  orgBaseline: AgentLoopSpec,
): AgentLoopSpec => {
  const repoNames = new Set(repoLoop.phases.map((p) => p.phase));
  const dropped = orgBaseline.phases.find(
    (p) =>
      p.checks.some((c) => c.mode === "required") && !repoNames.has(p.phase),
  );
  if (dropped)
    throw new Error(
      `repository agent loop "${repoLoop.name}" drops org phase "${dropped.phase}" which carries required checks`,
    );
  const nonTerminal = orgBaseline.phases.filter((p) => p.kind !== "milestone");
  const strictest = (nonTerminal.length ? nonTerminal : orgBaseline.phases)
    .map((p) => p.permissions)
    .reduce(tightenPermissions);
  const orgByPhase = new Map(orgBaseline.phases.map((p) => [p.phase, p]));
  return {
    ...repoLoop,
    maxCycles: Math.min(repoLoop.maxCycles, orgBaseline.maxCycles),
    phases: repoLoop.phases.map((rp) => {
      const op = orgByPhase.get(rp.phase);
      const orgReq = op?.checks.filter((c) => c.mode === "required") ?? [];
      const orgReqNames = new Set(orgReq.map((c) => c.name));
      return {
        ...rp,
        permissions: tightenPermissions(
          op ? op.permissions : strictest,
          rp.permissions,
        ),
        checks: checkCap(
          [...orgReq, ...rp.checks.filter((c) => !orgReqNames.has(c.name))],
          MAX_PHASE_CHECKS,
          `phase "${rp.phase}" checks`,
        ),
      };
    }),
  };
};
