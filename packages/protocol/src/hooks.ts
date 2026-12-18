import { z } from "zod";
import { globError, globMatches, posixBasename } from "./glob";
import {
  GflBoolean,
  MAX_HOOK_RULES,
  MAX_SKILL_CATALOG,
  SafeRegexPattern,
  gflKeyword,
  normalizeGflVars,
  readPrimaryStepAction,
  unquoteGflLiteral,
} from "./gfl-values";
import type { JsonValue } from "./json";
import type { GflWorkflow, WorkflowStep } from "./workflows";
import { Slug, readGflStructure } from "./workflows";

/** Canonical lifecycle events supported by Kado's central hook engine. */
export const HOOK_EVENTS = [
  "session-start",
  "prompt-submit",
  "pre-tool",
  "post-tool",
  "stop",
  "session-end",
] as const;
export const HookEventName = z.enum(HOOK_EVENTS);
export type HookEventName = z.infer<typeof HookEventName>;

/** Harness-independent canonical tool categories. */
export const CANONICAL_TOOLS = [
  "read",
  "edit",
  "write",
  "create",
  "delete",
  "search",
  "shell",
  "network",
  "browser",
  "mcp",
  "other",
] as const;
export const CanonicalTool = z.enum(CANONICAL_TOOLS);
export type CanonicalTool = z.infer<typeof CanonicalTool>;

/** Six-level hook decision ladder; higher precedence wins and `deny` short-circuits. */
export const HOOK_DECISIONS = [
  "allow",
  "advise",
  "nudge",
  "inject",
  "hold",
  "deny",
] as const;
export const HookDecision = z.enum(HOOK_DECISIONS);
export type HookDecision = z.infer<typeof HookDecision>;
export const HOOK_DECISION_RANK: Readonly<Record<HookDecision, number>> = {
  allow: 0,
  advise: 1,
  nudge: 2,
  inject: 3,
  hold: 4,
  deny: 5,
};

/** How repeated firings of an advisory/nudge/inject rule are deduplicated. */
export const HOOK_DEDUPE_MODES = [
  "none",
  "once-per-session",
  "once-per-phase",
  "once-per-target",
] as const;
export const HookDedupeMode = z.enum(HOOK_DEDUPE_MODES);
export type HookDedupeMode = z.infer<typeof HookDedupeMode>;

/** Validate that a regex pattern compiles cleanly and is not ReDoS-prone. */
export const isValidRegex = (pattern: string): boolean =>
  SafeRegexPattern.safeParse(pattern).success;

/** A skill document resolved from factory config and injectable by hooks. */
export const SkillCatalogEntry = z.strictObject({
  name: Slug,
  summary: z.string().max(500).optional(),
  content: z.string().min(1).max(64_000),
});
export const StoredSkillCatalogEntry = z.object(SkillCatalogEntry.def.shape);
export type SkillCatalogEntry = z.infer<typeof SkillCatalogEntry>;

const enforceEnforcingRule = (
  rule: { readonly decision: HookDecision; readonly dedupe: HookDedupeMode },
  ctx: z.RefinementCtx,
): void => {
  if (
    (rule.decision === "deny" || rule.decision === "hold") &&
    rule.dedupe !== "none"
  )
    ctx.addIssue({
      code: "custom",
      path: ["dedupe"],
      message: `${rule.decision} rules cannot be deduplicated`,
    });
};

/** One GFL-configured central hook rule (`deny`/`hold` always fail closed, no dedupe). */
export const HookRule = z
  .strictObject({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(200),
    events: z.array(HookEventName).min(1).max(HOOK_EVENTS.length),
    phases: z.array(z.string().min(1).max(64)).max(50).default(["*"]),
    tools: z.array(CanonicalTool).max(20).default([]),
    pathGlobs: z
      .array(
        z
          .string()
          .min(1)
          .max(200)
          .refine((g) => !globError(prepGlob(g)), "invalid path glob"),
      )
      .max(50)
      .default([]),
    commandPatterns: z.array(SafeRegexPattern).max(30).default([]),
    decision: HookDecision,
    dedupe: HookDedupeMode.default("none"),
    skill: Slug.optional(),
    message: z.string().max(4000).optional(),
    reason: z.string().max(1000).optional(),
    stopAttempt: z.boolean().default(false),
  })
  .superRefine(enforceEnforcingRule);
export const StoredHookRule = z
  .object(HookRule.def.shape)
  .superRefine(enforceEnforcingRule);
export type HookRule = z.infer<typeof HookRule>;

/** Compiled hook policy pinned onto an assignment (strict operator write schema). */
export const HookPolicySpec = z.strictObject({
  name: Slug,
  version: z.string().min(1).max(40).default("1"),
  rules: z.array(HookRule).max(MAX_HOOK_RULES).default([]),
  skills: z.array(SkillCatalogEntry).max(MAX_SKILL_CATALOG).default([]),
});
export const StoredHookPolicySpec = z.object({
  ...HookPolicySpec.def.shape,
  rules: z.array(StoredHookRule).max(MAX_HOOK_RULES).default([]),
  skills: z.array(StoredSkillCatalogEntry).max(MAX_SKILL_CATALOG).default([]),
});
export type HookPolicySpec = z.infer<typeof HookPolicySpec>;

export const ToolTargetOp = z.enum([
  "read",
  "create",
  "edit",
  "delete",
  "write",
]);
export const NormalizedToolTarget = z.strictObject({
  path: z.string(),
  op: ToolTargetOp,
});

/** Normalized representation of a tool invocation from any agent harness. */
export const NormalizedToolCall = z.strictObject({
  harness: z.string(),
  rawTool: z.string(),
  tool: CanonicalTool,
  targets: z.array(NormalizedToolTarget),
  command: z.string().optional(),
  url: z.string().optional(),
});
export type NormalizedToolCall = z.infer<typeof NormalizedToolCall>;

/** Deterministic output of evaluating phase permissions and hook rules. */
export const HookEvaluationResult = z.strictObject({
  decision: HookDecision,
  rule: z.string().optional(),
  reason: z.string().optional(),
  stopAttempt: z.boolean(),
  messages: z.array(z.string()),
  injectedSkills: z.array(SkillCatalogEntry),
  matchedRules: z.array(z.string()),
});
export type HookEvaluationResult = z.infer<typeof HookEvaluationResult>;

/** Resolve a target path relative to `workdir` strictly, rejecting escapes. */
export const toRelativePosix = (
  target: string,
  workdir?: string,
  allowInternalDotDot = false,
): string | null => {
  const posix = target.replaceAll("\\", "/").trim();
  if (!posix || posix.includes("\0") || /^[a-zA-Z]:/.test(posix)) return null;
  const normWork = workdir?.replaceAll("\\", "/").replace(/\/+$/, "");
  const candidate =
    normWork && posix === normWork
      ? ""
      : normWork && posix.startsWith(`${normWork}/`)
        ? posix.slice(normWork.length + 1)
        : posix.startsWith("/")
          ? null
          : posix;
  if (candidate === null) return null;
  const segs: string[] = [];
  for (const part of candidate.split("/")) {
    if (part === "..") {
      if (!allowInternalDotDot || !segs.length) return null;
      segs.pop();
    } else if (part && part !== ".") segs.push(part);
  }
  return segs.join("/");
};

const prepGlob = (raw: string): string => {
  return raw
    .replaceAll("\\", "/")
    .replaceAll(/\/(?:\.\/)+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
};

const runGlob = (
  relPath: string,
  glob: string,
  allowBasename: boolean,
): boolean => {
  const rel = prepGlob(relPath);
  const pat = prepGlob(glob);
  return Boolean(
    rel &&
    pat &&
    (globMatches(rel, pat) ||
      (allowBasename &&
        !pat.includes("/") &&
        globMatches(posixBasename(rel), pat))),
  );
};

/** Strict case-sensitive anchored glob match for allowlists (`writableGlobs`). */
export const matchAnchoredGlob = (relPath: string, glob: string): boolean =>
  runGlob(relPath, glob, false);

/** Case-sensitive hook glob match allowing basename matching when pattern has no `/`. */
export const matchesGlob = (relPath: string, glob: string): boolean =>
  runGlob(relPath, glob, true);

const gflList = <T extends z.ZodType<string>>(item: T) =>
  z
    .union([item, z.array(item)])
    .transform((v) => (Array.isArray(v) ? v : [v]).filter((s) => s.length > 0));

/** GFL string value with literal unquoting while preserving leading `.` on dotfiles/globs. */
export const GflString = z
  .string()
  .transform((s) => unquoteGflLiteral(s).trim());
export const GflStringList = gflList(GflString);
/** GFL keyword/symbol value stripping only leading `:` (never `.`). */
export const GflKeyword = GflString.transform(gflKeyword);
export const GflKeywordList = gflList(GflKeyword);

export const lowerVars = (
  vars: Readonly<Record<string, JsonValue>> | undefined,
): Record<string, JsonValue> =>
  Object.fromEntries(
    Object.entries(normalizeGflVars(vars)).map(([k, v]) => [
      k.toLowerCase(),
      v,
    ]),
  );

export const formatFirstIssue = (prefix: string, error: z.ZodError): string => {
  const issue = error.issues[0];
  const path = issue?.path.length ? ` .${issue.path.join(".")}` : "";
  return `${prefix}${path}: ${issue?.message ?? "invalid"}`;
};

export const parseWithPrefix = <T extends z.ZodType>(
  schema: T,
  raw: unknown,
  prefix: string,
): z.infer<T> | { error: string } => {
  const res = schema.safeParse(raw);
  return res.success
    ? res.data
    : { error: formatFirstIssue(prefix, res.error) };
};

const parseActionDecision = (step: WorkflowStep): string | undefined => {
  const calls = readPrimaryStepAction(step);
  const cleaned = calls ? gflKeyword(calls).toLowerCase() : "";
  return cleaned.startsWith("hook:")
    ? cleaned.slice("hook:".length)
    : undefined;
};

const HookVarsSchema = z.object({
  events: GflKeywordList.pipe(
    z.array(HookEventName).min(1).max(HOOK_EVENTS.length),
  ),
  decision: GflKeyword.pipe(HookDecision),
  phases: GflKeywordList.optional(),
  tools: GflKeywordList.pipe(z.array(CanonicalTool)).optional(),
  paths: GflStringList.optional(),
  commands: GflStringList.optional(),
  dedupe: GflKeyword.pipe(HookDedupeMode).optional(),
  skill: GflKeyword.pipe(Slug).optional(),
  message: z.string().max(4000).optional(),
  reason: z.string().max(1000).optional(),
  "stop-attempt": GflBoolean.optional(),
});

export const readHookRule = (
  step: WorkflowStep,
): HookRule | { error: string } => {
  const prefix = `hook step "${step.id}"`;
  const v = lowerVars(step.variables);
  const vars = parseWithPrefix(
    HookVarsSchema,
    {
      ...v,
      events: v.events ?? v.event,
      decision: v.decision ?? parseActionDecision(step),
      tools: v.tools ?? v.tool,
      paths: v.paths ?? v["path-globs"],
      commands: v.commands ?? v["command-patterns"],
    },
    prefix,
  );
  if ("error" in vars) return vars;
  return parseWithPrefix(
    HookRule,
    {
      id: gflKeyword(unquoteGflLiteral(step.id)),
      title: step.title,
      events: vars.events,
      phases: vars.phases,
      tools: vars.tools,
      pathGlobs: vars.paths,
      commandPatterns: vars.commands,
      decision: vars.decision,
      dedupe: vars.dedupe,
      skill: vars.skill,
      message: vars.message,
      reason: vars.reason,
      stopAttempt: vars["stop-attempt"],
    },
    prefix,
  );
};

/** Compile a GFL diagram into a validated HookPolicySpec. */
export const readHookWorkflow = (
  gfl: GflWorkflow,
  options?: { version?: string; skills?: ReadonlyArray<SkillCatalogEntry> },
): HookPolicySpec | { error: string } => {
  const read = readGflStructure(gfl);
  if ("error" in read) return read;
  const rules: HookRule[] = [];
  for (const step of read.steps) {
    if (step.kind === "milestone") continue;
    const rule = readHookRule(step);
    if ("error" in rule) return rule;
    rules.push(rule);
  }
  return parseWithPrefix(
    HookPolicySpec,
    {
      name: gflKeyword(unquoteGflLiteral(gfl.key)),
      version: options?.version,
      rules,
      skills: options?.skills ? [...options.skills] : undefined,
    },
    `"${gfl.key}"`,
  );
};
