import {
  SKILL_DESCRIPTION_MAX,
  SKILL_FILE,
  SKILL_FRONTMATTER_FIELDS,
  SKILL_LINES_WARN,
  SKILL_METADATA_ENTRIES_MAX,
  SKILL_METADATA_KEY_MAX,
  SKILL_METADATA_VALUE_MAX,
  SKILL_TOKENS_WARN,
  hasSkillShellExecution,
  normalizeSkillText,
  validateSkillReferenceTarget,
  type Skill,
  type SkillBody,
} from "@kado/protocol";
import { parse } from "yaml";

/**
 * Markdown link targets, including the forms a plain inline-link regex
 * misses: autolinks (`<https://...>`) and reference-style definitions
 * (`[1]: https://...`). Reference-style usages point at these definitions.
 */
const MARKDOWN_TARGETS: ReadonlyArray<RegExp> = [
  /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g,
  /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^ <>]*)>/g,
  /^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?([^\s>]+)>?/gm,
];

/** Links in a skill may be https or a relative path; never http/private. */
const unsafeReference = (text: string): string | undefined => {
  for (const pattern of MARKDOWN_TARGETS) {
    for (const match of text.matchAll(pattern)) {
      const ref = match[1];
      if (!ref) continue;
      const checked = validateSkillReferenceTarget(ref);
      if (!checked.ok) return `${ref}: ${checked.reason}`;
    }
  }
  return undefined;
};

export type PreparedSkill =
  | {
      ok: true;
      skill: Omit<Skill, "name" | "updatedAt" | "updatedBy">;
      /** Lossless changes made to what was sent. */
      fixes: Array<string>;
      /** Things worth fixing that don't block the put. */
      warnings: Array<string>;
    }
  | { ok: false; reason: string };

const fail = (reason: string): PreparedSkill => ({ ok: false, reason });

/**
 * Turns a validated body into the skill to store. An inline bundle's
 * description and optional fields come from its SKILL.md frontmatter, whose
 * name must be the skill's name. A BOM and CRLF line ends are removed from
 * the bundle's files; everything else wrong is refused, not fixed.
 */
export const prepareSkill = (name: string, body: SkillBody): PreparedSkill => {
  if (body.source.kind === "reference") {
    return {
      ok: true,
      skill: {
        description: (body.description ?? "").trim(),
        source: body.source,
      },
      fixes: [],
      warnings: [],
    };
  }
  const fixes: Array<string> = [];
  const warnings: Array<string> = [];
  const files = body.source.files.map((f) => {
    const normalized = normalizeSkillText(f.content);
    fixes.push(...normalized.fixes.map((fix) => `${fix} (${f.path})`));
    return { path: f.path, content: normalized.text };
  });
  const text = files.find((f) => f.path === SKILL_FILE)?.content ?? "";
  for (const file of files) {
    if (!/\.md$/i.test(file.path)) continue;
    if (hasSkillShellExecution(file.content)) {
      return fail(`${file.path} has a !\`cmd\` shell-execution block`);
    }
    const unsafe = unsafeReference(file.content);
    if (unsafe) return fail(`${file.path}: ${unsafe}`);
  }
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) {
    return fail(`${SKILL_FILE} must start with a --- frontmatter block`);
  }
  let meta: unknown;
  try {
    meta = parse(match[1], { maxAliasCount: 0 });
  } catch (error) {
    return fail(
      `the ${SKILL_FILE} frontmatter isn't valid YAML: ${(error as Error).message.split("\n")[0]}`,
    );
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return fail(`the ${SKILL_FILE} frontmatter must be a mapping`);
  }
  const m = meta as Record<string, unknown>;
  const unknown = Object.keys(m).filter(
    (k) => !(SKILL_FRONTMATTER_FIELDS as ReadonlyArray<string>).includes(k),
  );
  if (unknown.length) {
    return fail(`the frontmatter has unknown fields: ${unknown.join(", ")}`);
  }
  if (typeof m.name !== "string" || m.name !== name) {
    return fail(`the frontmatter name must be ${name}`);
  }
  if (typeof m.description !== "string" || !m.description.trim()) {
    return fail("the frontmatter needs a description");
  }
  const description = m.description.trim();
  if (description.length > SKILL_DESCRIPTION_MAX) {
    return fail(
      `the frontmatter description is longer than ${SKILL_DESCRIPTION_MAX} characters`,
    );
  }
  const optional = (key: string, max: number): string | undefined | Error => {
    const value = m[key];
    if (value === undefined) return undefined;
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || trimmed.length > max) {
      return new Error(
        `the frontmatter ${key} must be text of 1 to ${max} characters`,
      );
    }
    return trimmed;
  };
  const license = optional("license", 500);
  const compatibility = optional("compatibility", 500);
  const allowedTools = optional("allowed-tools", 2_000);
  for (const v of [license, compatibility, allowedTools]) {
    if (v instanceof Error) return fail(v.message);
  }
  let metadata: Record<string, string> | undefined;
  if (m.metadata !== undefined) {
    const entries =
      m.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata)
        ? Object.entries(m.metadata)
        : undefined;
    if (!entries || entries.some(([, v]) => typeof v !== "string")) {
      return fail("the frontmatter metadata must map names to text");
    }
    if (entries.length > SKILL_METADATA_ENTRIES_MAX) {
      return fail(
        `the frontmatter metadata has more than ${SKILL_METADATA_ENTRIES_MAX} entries`,
      );
    }
    for (const [k, v] of entries as Array<[string, string]>) {
      if (k === "__proto__" || k === "constructor") {
        return fail(`the frontmatter metadata can't use ${k}`);
      }
      if (!k || k.length > SKILL_METADATA_KEY_MAX) {
        return fail(
          `a frontmatter metadata name must be 1 to ${SKILL_METADATA_KEY_MAX} characters`,
        );
      }
      if (v.length > SKILL_METADATA_VALUE_MAX) {
        return fail(
          `a frontmatter metadata value is longer than ${SKILL_METADATA_VALUE_MAX} characters`,
        );
      }
    }
    metadata = Object.fromEntries(entries as Array<[string, string]>);
  }
  const lines = text.split("\n").length;
  if (lines > SKILL_LINES_WARN) {
    warnings.push(
      `${SKILL_FILE} has ${lines} lines; keep it under ${SKILL_LINES_WARN} and move detail into references/`,
    );
  }
  if (Math.ceil(text.length / 4) > SKILL_TOKENS_WARN) {
    warnings.push(
      `${SKILL_FILE} is about ${Math.ceil(text.length / 4)} tokens; keep it under ${SKILL_TOKENS_WARN}`,
    );
  }
  return {
    ok: true,
    skill: {
      description,
      ...(license !== undefined && { license: license as string }),
      ...(compatibility !== undefined && {
        compatibility: compatibility as string,
      }),
      ...(metadata && { metadata }),
      ...(allowedTools !== undefined && {
        allowedTools: allowedTools as string,
      }),
      source: { kind: "inline", files },
    },
    fixes,
    warnings,
  };
};
