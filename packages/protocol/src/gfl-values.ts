import { z } from "zod";

/** Shared GFL compilation limits across loop, hook, and repository schemas. */
export const MAX_HOOK_RULES = 100;

export const MAX_SKILL_CATALOG = 50;

export const MAX_PHASE_CHECKS = 20;

export const MAX_PHASE_SKILLS = 30;

export const MAX_PHASE_INSTRUCTIONS = 10_000;

export const MAX_EVIDENCE_LENGTH = 80;

/**
 * Unquote a GFL string literal matching `@graphlabshq/gfl`'s `unquoteGflString`
 * (`\"` -> `"`, `\\` -> `\`), preserving leading `.` on globs/paths/regexes.
 */
export const unquoteGflLiteral = (raw: string): string => {
  const trimmed = raw.trim();
  const quoted = /^"(.*)"$/s.exec(trimmed);

  return quoted ? quoted[1].replaceAll(/\\(["\\])/g, "$1") : trimmed;
};

/**
 * Strip a leading `:` from a GFL keyword/symbol token (never `.`, so paths,
 * dotfiles, globs, and regexes starting with `.` stay intact).
 */
export const gflKeyword = (raw: string): string => {
  const trimmed = raw.trim();

  return trimmed.startsWith(":") ? trimmed.slice(1) : trimmed;
};

/**
 * Normalize a GFL variable map by stripping a leading `.` from variable
 * keys only, leaving all values untouched.
 */
export const normalizeGflVars = <T>(
  vars: Readonly<Record<string, T>> | undefined,
): Record<string, T> => {
  if (!vars) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(vars).map(([key, value]) => [
      key.startsWith(".") ? key.slice(1) : key,
      value,
    ]),
  );
};

export interface StepActionEntry {
  readonly on?: string;
  readonly calls?: string;
}

export interface StepActionsContainer {
  readonly action?: StepActionEntry;
  readonly actions?: ReadonlyArray<StepActionEntry>;
}

const isPrimaryAction = (action: StepActionEntry | undefined): boolean =>
  action !== undefined &&
  (!action.on ||
    gflKeyword(unquoteGflLiteral(action.on)).toLowerCase() === "in-progress");

const primaryCalls = (
  action: StepActionEntry | undefined,
): string | undefined => (isPrimaryAction(action) ? action?.calls : undefined);

/**
 * Read the primary `calls` target from a step's `action` or `actions[]`
 * (matching omitted `on` or `on: :in-progress`), unquoted with `unquoteGflLiteral`.
 */
export const readPrimaryStepAction = (
  step: StepActionsContainer,
): string | undefined => {
  const direct =
    primaryCalls(step.action) ??
    step.actions?.find((entry) => primaryCalls(entry) !== undefined)?.calls;

  return direct !== undefined ? unquoteGflLiteral(direct) : undefined;
};

/**
 * GFL boolean value: native boolean or stringified/keyword boolean (`"true"`,
 * `"false"`, `":true"`, `":false"`), decoded via Zod 4 `z.stringbool()`.
 */
export const GflBoolean = z.union([
  z.boolean(),
  z
    .string()
    .transform((value) => gflKeyword(unquoteGflLiteral(value)))
    .pipe(z.stringbool()),
]);
export type GflBoolean = z.infer<typeof GflBoolean>;

const REPEAT_QUANTIFIER_RE = /^(?:[+*]|\{\d+,(?:\d+)?\})/;

const INNER_REPEAT_RE = /[+*?]|\{\d+,(?:\d+)?\}/;

const GROUP_PREFIX_RE = /^\?(?:[:=!]|<[!=]|<[^>]+>)/;

const INNERMOST_GROUP_RE = /\(([^()]*)\)/;

const groupReplacementToken = (hasRepeat: boolean, hasAlt: boolean): string => {
  if (hasRepeat) {
    return "x+";
  }

  return hasAlt ? "x|y" : "x";
};

const nextCollapsedPattern = (
  stripped: string,
  match: RegExpExecArray,
): string | undefined => {
  const body = match[1].replace(GROUP_PREFIX_RE, "");
  const after = stripped.slice(match.index + match[0].length);
  const outerRepeat = REPEAT_QUANTIFIER_RE.test(after);
  const innerRepeat = INNER_REPEAT_RE.test(body);
  const hasAlt = body.includes("|");

  if (outerRepeat && (innerRepeat || hasAlt)) {
    return undefined;
  }

  const token = groupReplacementToken(innerRepeat || outerRepeat, hasAlt);

  return (
    stripped.slice(0, match.index) +
    token +
    after.replace(REPEAT_QUANTIFIER_RE, "")
  );
};

const hasUnsafeCollapsedGroup = (stripped: string): boolean => {
  const match = INNERMOST_GROUP_RE.exec(stripped);

  if (!match) {
    return false;
  }

  const next = nextCollapsedPattern(stripped, match);

  return next === undefined ? true : hasUnsafeCollapsedGroup(next);
};

const hasUnsafeQuantifier = (pattern: string): boolean =>
  hasUnsafeCollapsedGroup(
    pattern.replaceAll(/\\./g, "x").replaceAll(/\[(?:\^?\])?[^\]]*\]/g, "x"),
  );

const isSafeRegex = (pattern: string): boolean => {
  try {
    const compiled = new RegExp(pattern, "i");

    return Boolean(compiled) && !hasUnsafeQuantifier(pattern);
  } catch {
    return false;
  }
};

/**
 * Bounded regex pattern string (1..200 chars) that compiles cleanly with `"i"`
 * and rejects nested quantifiers / quantified alternations prone to ReDoS.
 */
export const SafeRegexPattern = z
  .string()
  .min(1)
  .max(200)
  .refine(
    isSafeRegex,
    "invalid regular expression or unsafe nested quantifier",
  );
export type SafeRegexPattern = z.infer<typeof SafeRegexPattern>;

/**
 * Format a canonical bounded evidence token (`<prefix>:<normalized value>`),
 * collapsing whitespace and capping at `MAX_EVIDENCE_LENGTH` (80 chars).
 * Returns `""` when `prefix` or `value` is blank.
 */
export const formatEvidenceToken = (prefix: string, value: string): string => {
  const cleanPrefix = prefix.trim();
  const cleanValue = value.trim().replaceAll(/\s+/g, " ");

  if (!cleanPrefix || !cleanValue) {
    return "";
  }

  return `${cleanPrefix}:${cleanValue}`.slice(0, MAX_EVIDENCE_LENGTH);
};
