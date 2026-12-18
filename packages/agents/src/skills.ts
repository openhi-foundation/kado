import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  hasSkillShellExecution,
  normalizeSkillText,
  SKILL_DESCRIPTION_MAX,
  SKILL_FILE,
  SKILL_FILE_CONTENT_MAX,
  SKILL_FRONTMATTER_FIELDS,
  SKILL_LINES_WARN,
  SKILL_METADATA_ENTRIES_MAX,
  SKILL_METADATA_KEY_MAX,
  SKILL_METADATA_VALUE_MAX,
  SKILL_TOKENS_WARN,
  SKILL_TOTAL_BYTES_MAX,
  validateSkillBundlePath,
  validateSkillName,
  validateSkillReferenceTarget,
  type SkillCheck,
} from "@kado/protocol";
import { assertNoLinks, readFileNoFollow, writeFileNoFollow } from "./safe-fs";

export {
  hasSkillShellExecution,
  normalizeSkillText,
  SKILL_FRONTMATTER_FIELDS,
  SKILL_LINES_WARN,
  SKILL_TOKENS_WARN,
};
export type { SkillCheck } from "@kado/protocol";

/** Bun's runtime object, typed by the local Bun surface this package uses. */
const BunRuntime = (globalThis as unknown as { readonly Bun: KadoBun }).Bun;

/** Claude Code settings that keep skill text from running before hooks. */
export const CLAUDE_SKILL_GUARDRAILS = {
  disableSkillShellExecution: true,
  allowManagedPermissionRulesOnly: true,
} as const;

export interface SkillFile {
  readonly path: string;
  readonly content: string;
}

export type SkillSource =
  | { readonly kind: "inline"; readonly files: ReadonlyArray<SkillFile> }
  | { readonly kind: "reference"; readonly ref: string };

/** The part of a stored org skill the worker and CLI need. */
export interface SkillBundle {
  readonly name: string;
  readonly description?: string;
  readonly source: SkillSource;
}

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Record<string, string>;
  readonly allowedTools?: string;
}

const fail = (reason: string): SkillCheck => ({ ok: false, reason });
const OK: SkillCheck = { ok: true };

/** Every file and folder a path collides with, case-insensitively. */
export const checkSkillPaths = (paths: ReadonlyArray<string>): SkillCheck => {
  const exact = new Set<string>();
  const folded = new Map<string, string>();
  for (const path of paths) {
    if (exact.has(path)) return fail(`a path appears twice: ${path}`);
    exact.add(path);
    const lower = path.toLowerCase();
    const other = folded.get(lower);
    if (other !== undefined) {
      return fail(`${other} and ${path} differ only by letter case`);
    }
    folded.set(lower, path);
  }
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const other = folded.get(dir.toLowerCase());
      if (other !== undefined) {
        return fail(`${other} is both a file and a folder`);
      }
    }
  }
  return OK;
};

/**
 * Bun's YAML parser keeps the last duplicate key. Frontmatter is a security
 * boundary, so a repeated top-level key is refused rather than guessed at.
 */
const duplicateTopLevelKey = (frontmatter: string): string | undefined => {
  const seen = new Set<string>();
  for (const line of frontmatter.split("\n")) {
    if (/^[ \t]/.test(line) || line.startsWith("#")) continue;
    const match =
      /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s:#][^:]*?))[ \t]*:/.exec(
        line,
      );
    if (!match) continue;
    const key = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return undefined;
};

/**
 * Bun.markdown.render is the markdown parser Kado has; its callback shape is
 * still young, so it is isolated here. Callers get every link and image
 * target, in document order.
 */
const renderMarkdown = (
  markdown: string,
  callbacks: {
    readonly link: (href: string) => void;
    readonly image: (src: string) => void;
  },
): unknown => {
  const api = (
    BunRuntime as unknown as {
      markdown: {
        render: (text: string, options: Record<string, unknown>) => unknown;
      };
    }
  ).markdown;
  const target = (
    args: ReadonlyArray<unknown>,
    key: string,
  ): string | undefined => {
    // Bun 1.4 passes the target in the callback's metadata argument. Also
    // accept an object-first shape so a callback change can't hide links.
    for (const candidate of [args[1], args[0]]) {
      if (candidate && typeof candidate === "object" && key in candidate) {
        const value = (candidate as Record<string, unknown>)[key];
        if (typeof value === "string") return value;
      }
    }
    return typeof args[0] === "string" ? args[0] : undefined;
  };
  return api.render(markdown, {
    link(...args: Array<unknown>) {
      const href = target(args, "href");
      if (href !== undefined) callbacks.link(href);
      return "";
    },
    image(...args: Array<unknown>) {
      const src = target(args, "src");
      if (src !== undefined) callbacks.image(src);
      return "";
    },
  });
};

/** Relative file references and https links a skill's markdown points at. */
export const markdownReferences = (markdown: string): ReadonlyArray<string> => {
  const refs: Array<string> = [];
  renderMarkdown(markdown, {
    link: (href) => refs.push(href),
    image: (src) => refs.push(src),
  });
  return refs;
};

const validateReference = (ref: string): SkillCheck => {
  const checked = validateSkillReferenceTarget(ref);
  if (!checked.ok) {
    return fail(`the file reference ${ref} ${checked.reason}`);
  }
  return OK;
};

export const validateMarkdownReferences = (markdown: string): SkillCheck => {
  let failure: SkillCheck = OK;
  renderMarkdown(markdown, {
    link: (href) => {
      if (failure.ok) failure = validateReference(href);
    },
    image: (src) => {
      if (failure.ok) failure = validateReference(src);
    },
  });
  return failure;
};

const textField = (
  value: unknown,
  name: string,
  max: number,
): { readonly value?: string; readonly error?: string } => {
  if (value === undefined) return {};
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > max) {
    return {
      error: `the frontmatter ${name} must be text of 1 to ${max} characters`,
    };
  }
  return { value: trimmed };
};

const metadataField = (
  value: unknown,
): { readonly value?: Record<string, string>; readonly error?: string } => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "the frontmatter metadata must map names to text" };
  }
  const entries = Object.entries(value);
  if (entries.length > SKILL_METADATA_ENTRIES_MAX) {
    return {
      error: `the frontmatter metadata has more than ${SKILL_METADATA_ENTRIES_MAX} entries`,
    };
  }
  const metadata: Record<string, string> = {};
  for (const [key, entry] of entries) {
    if (typeof entry !== "string") {
      return { error: "the frontmatter metadata must map names to text" };
    }
    if (key === "__proto__" || key === "constructor") {
      return { error: `the frontmatter metadata can't use ${key}` };
    }
    if (!key || key.length > SKILL_METADATA_KEY_MAX) {
      return {
        error: `a frontmatter metadata name must be 1 to ${SKILL_METADATA_KEY_MAX} characters`,
      };
    }
    if (entry.length > SKILL_METADATA_VALUE_MAX) {
      return {
        error: `a frontmatter metadata value is longer than ${SKILL_METADATA_VALUE_MAX} characters`,
      };
    }
    metadata[key] = entry;
  }
  return { value: metadata };
};

/**
 * Parse and validate the SKILL.md of a skill named `expectedName`. The same
 * rules run at CLI pack time and before worker materialization, so a bundle
 * stored by an older or bypassed writer still fails closed.
 */
export const parseSkillMarkdown = (
  raw: string,
  expectedName?: string,
  options?: { readonly allowShellExecution?: boolean },
):
  | {
      readonly ok: true;
      readonly frontmatter: SkillFrontmatter;
      readonly warnings: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: string } => {
  const { text } = normalizeSkillText(raw);
  if (!text.trim()) return { ok: false, reason: `${SKILL_FILE} is empty` };
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) {
    return {
      ok: false,
      reason: `${SKILL_FILE} must start with a --- frontmatter block`,
    };
  }
  const duplicate = duplicateTopLevelKey(match[1]);
  if (duplicate) {
    return {
      ok: false,
      reason: `the frontmatter has ${duplicate} twice`,
    };
  }
  let parsed: unknown;
  try {
    parsed = BunRuntime.YAML.parse(match[1]);
  } catch (error) {
    return {
      ok: false,
      reason: `the ${SKILL_FILE} frontmatter isn't valid YAML: ${
        error instanceof Error ? error.message.split("\n")[0] : String(error)
      }`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "the frontmatter must be a mapping" };
  }
  const fields = parsed as Record<string, unknown>;
  const unknown = Object.keys(fields).filter(
    (key) => !(SKILL_FRONTMATTER_FIELDS as ReadonlyArray<string>).includes(key),
  );
  if (unknown.length) {
    return {
      ok: false,
      reason: `the frontmatter has unknown fields: ${unknown.join(", ")}`,
    };
  }
  if (typeof fields.name !== "string") {
    return { ok: false, reason: "the frontmatter needs a name" };
  }
  const name = validateSkillName(fields.name);
  if (!name.ok) return { ok: false, reason: `the frontmatter ${name.reason}` };
  if (expectedName !== undefined && fields.name !== expectedName) {
    return {
      ok: false,
      reason: `the frontmatter name must be ${expectedName}`,
    };
  }
  if (typeof fields.description !== "string" || !fields.description.trim()) {
    return { ok: false, reason: "the frontmatter needs a description" };
  }
  const description = fields.description.trim();
  if (description.length > SKILL_DESCRIPTION_MAX) {
    return {
      ok: false,
      reason: `the frontmatter description is longer than ${SKILL_DESCRIPTION_MAX} characters`,
    };
  }
  const license = textField(fields.license, "license", 500);
  const compatibility = textField(fields.compatibility, "compatibility", 500);
  const allowedTools = textField(
    fields["allowed-tools"],
    "allowed-tools",
    2_000,
  );
  for (const field of [license, compatibility, allowedTools]) {
    if (field.error) return { ok: false, reason: field.error };
  }
  const metadata = metadataField(fields.metadata);
  if (metadata.error) return { ok: false, reason: metadata.error };
  if (options?.allowShellExecution !== true && hasSkillShellExecution(text)) {
    return {
      ok: false,
      reason: `${SKILL_FILE} has a !\`cmd\` shell-execution block`,
    };
  }
  const references = validateMarkdownReferences(text);
  if (!references.ok) return { ok: false, reason: references.reason };

  const warnings: Array<string> = [];
  const lines = text.split("\n").length;
  if (lines > SKILL_LINES_WARN) {
    warnings.push(
      `${SKILL_FILE} has ${lines} lines; keep it under ${SKILL_LINES_WARN} and move detail into references/`,
    );
  }
  const tokens = Math.ceil(text.length / 4);
  if (tokens > SKILL_TOKENS_WARN) {
    warnings.push(
      `${SKILL_FILE} is about ${tokens} tokens; keep it under ${SKILL_TOKENS_WARN}`,
    );
  }
  if (/^[a-z0-9]+$/.test(fields.name)) {
    warnings.push(
      `the name ${fields.name} is one generic word; Codex shows skill names without descriptions, so use a more specific name`,
    );
  }
  if (/[<>]/.test(description)) {
    warnings.push(
      "the description has < or >; Claude Code HTML-escapes them in its skill list",
    );
  }
  return {
    ok: true,
    frontmatter: {
      name: fields.name,
      description,
      ...(license.value !== undefined && { license: license.value }),
      ...(compatibility.value !== undefined && {
        compatibility: compatibility.value,
      }),
      ...(metadata.value !== undefined && { metadata: metadata.value }),
      ...(allowedTools.value !== undefined && {
        allowedTools: allowedTools.value,
      }),
    },
    warnings,
  };
};

const validateBundlePaths = (files: ReadonlyArray<SkillFile>): SkillCheck => {
  if (files.length === 0) return fail("the bundle has no files");
  const paths = files.map((file) => file.path);
  const collisions = checkSkillPaths(paths);
  if (!collisions.ok) return collisions;
  for (const file of files) {
    const checked = validateSkillBundlePath(file.path);
    if (!checked.ok) {
      return fail(`${file.path}: ${checked.reason}`);
    }
    if (
      file.path
        .split("/")
        .some((segment) => segment.toLowerCase() === ".claude-plugin")
    ) {
      return fail(`${file.path}: .claude-plugin is not allowed in a skill`);
    }
    if (typeof file.content !== "string") {
      return fail(`${file.path} isn't text`);
    }
    if (file.content.length > SKILL_FILE_CONTENT_MAX) {
      return fail(`${file.path} is over ${SKILL_FILE_CONTENT_MAX} characters`);
    }
  }
  if (!paths.includes(SKILL_FILE)) {
    return fail(`the bundle needs a ${SKILL_FILE} at its top`);
  }
  return OK;
};

/** Validate one skill deeply enough to write it into a sandbox. */
export const validateSkillBundle = (
  skill: SkillBundle,
  options?: { readonly allowShellExecution?: boolean },
):
  | {
      readonly ok: true;
      readonly warnings: ReadonlyArray<string>;
      readonly frontmatter?: SkillFrontmatter;
    }
  | { readonly ok: false; readonly reason: string } => {
  const name = validateSkillName(skill.name);
  if (!name.ok) return { ok: false, reason: `${skill.name}: ${name.reason}` };
  if (skill.source.kind === "reference") return { ok: true, warnings: [] };
  const files = skill.source.files;
  const paths = validateBundlePaths(files);
  if (!paths.ok) return paths;
  const bytes = files.reduce(
    (sum, file) =>
      sum +
      Buffer.byteLength(file.path, "utf8") +
      Buffer.byteLength(file.content, "utf8"),
    0,
  );
  if (bytes > SKILL_TOTAL_BYTES_MAX) {
    return {
      ok: false,
      reason: `the skill is ${bytes} bytes; the most allowed is ${SKILL_TOTAL_BYTES_MAX}`,
    };
  }
  const markdown = files.find((file) => file.path === SKILL_FILE)!;
  const parsed = parseSkillMarkdown(markdown.content, skill.name, options);
  if (!parsed.ok) return parsed;
  const warnings = [...parsed.warnings];
  for (const file of files) {
    if (file.path === SKILL_FILE || !/\.md$/i.test(file.path)) continue;
    const text = normalizeSkillText(file.content).text;
    if (options?.allowShellExecution !== true && hasSkillShellExecution(text)) {
      return {
        ok: false,
        reason: `${file.path} has a !\`cmd\` shell-execution block`,
      };
    }
    // Markdown references are checked even when shell execution is
    // explicitly allowed: permission to run a command is not permission
    // to point a skill at a private address or a file outside the bundle.
    const references = validateMarkdownReferences(text);
    if (!references.ok) {
      return { ok: false, reason: `${file.path}: ${references.reason}` };
    }
  }
  return { ok: true, warnings, frontmatter: parsed.frontmatter };
};

export interface MaterializeSkillsOptions {
  /** The run's directory: the project folder, or the single worktree. */
  readonly workdir: string;
  readonly skills: ReadonlyArray<SkillBundle>;
  /** Which harness layouts to write. Both by default. */
  readonly targets?: ReadonlyArray<"claude" | "agents">;
  /** Only for a caller that has independently decided to trust the bundle. */
  readonly allowShellExecution?: boolean;
}

export interface MaterializeSkillsReport {
  readonly materialized: ReadonlyArray<string>;
  readonly skippedReferences: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  readonly fixes: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly digests: Readonly<Record<string, string>>;
}

const digestOf = (files: ReadonlyArray<SkillFile>): string => {
  const hash = new BunRuntime.CryptoHasher("sha256");
  for (const file of files) {
    hash.update(`${file.path}\0${file.content.length}\0${file.content}`);
  }
  return hash.digest("hex");
};

const targetDirFor = (
  workdir: string,
  target: "claude" | "agents",
  name: string,
): string =>
  join(workdir, target === "claude" ? ".claude" : ".agents", "skills", name);

const ensureAbsent = async (path: string): Promise<void> => {
  const existing = await lstat(path).catch(() => undefined);
  if (existing) {
    throw new Error(`${path} already exists; refusing to replace it`);
  }
};

/**
 * Project org skills into the folders Claude Code, Codex and OpenCode
 * discover. Every path is checked first, every write is O_NOFOLLOW, and
 * scripts keep their executable bit. A bad bundle fails the whole
 * materialization rather than leaving a half-written skill behind.
 */
export const materializeSkills = async (
  options: MaterializeSkillsOptions,
): Promise<MaterializeSkillsReport> => {
  const targets = options.targets ?? (["claude", "agents"] as const);
  const validated: Array<{
    readonly skill: SkillBundle;
    readonly files: ReadonlyArray<SkillFile>;
    readonly warnings: ReadonlyArray<string>;
  }> = [];
  for (const skill of options.skills) {
    const checked = validateSkillBundle(skill, options);
    if (!checked.ok) throw new Error(checked.reason);
    if (skill.source.kind === "reference") continue;
    validated.push({
      skill,
      files: skill.source.files,
      warnings: checked.warnings,
    });
  }

  // Names must not collide with each other or with a target already on disk.
  const names = new Set<string>();
  const targetsWritten: Array<string> = [];
  for (const { skill } of validated) {
    if (names.has(skill.name)) {
      throw new Error(`two skills are named ${skill.name}`);
    }
    names.add(skill.name);
    for (const target of targets) {
      const dir = targetDirFor(options.workdir, target, skill.name);
      targetsWritten.push(dir);
    }
  }
  for (const dir of targetsWritten) {
    await assertNoLinks(options.workdir, dir);
    await ensureAbsent(dir);
  }

  const materialized: Array<string> = [];
  const skippedReferences: Array<string> = [];
  const filesWritten: Array<string> = [];
  const fixes: Array<string> = [];
  const warnings: Array<string> = [];
  const digests: Record<string, string> = {};
  for (const skill of options.skills) {
    if (skill.source.kind === "reference") {
      skippedReferences.push(skill.name);
    }
  }
  for (const entry of validated) {
    const { skill } = entry;
    warnings.push(...entry.warnings);
    digests[skill.name] = digestOf(entry.files);
    materialized.push(skill.name);
    for (const target of targets) {
      const dir = targetDirFor(options.workdir, target, skill.name);
      for (const file of entry.files) {
        const normalized = normalizeSkillText(file.content);
        if (normalized.fixes.length) {
          fixes.push(
            ...normalized.fixes.map(
              (fix) => `${target}/${skill.name}/${file.path}: ${fix}`,
            ),
          );
        }
        const path = join(dir, ...file.path.split("/"));
        const executable =
          file.path.split("/")[0] === "scripts" ? 0o775 : 0o664;
        await writeFileNoFollow(options.workdir, path, normalized.text, {
          mode: executable,
        });
        filesWritten.push(path);
      }
    }
  }
  return {
    materialized,
    skippedReferences,
    files: filesWritten,
    fixes,
    warnings,
    digests,
  };
};

/**
 * Merge Kado's skill guardrails into the agent home's user settings. Only
 * the worker's managed sandbox home is ever written; a laptop's own
 * ~/.claude/settings.json is left alone.
 */
export const writeClaudeSkillGuardrails = async (
  home: string,
): Promise<void> => {
  const path = join(home, ".claude", "settings.json");
  const existing = await readFileNoFollow(home, path);
  let settings: Record<string, unknown> = {};
  if (existing) {
    const text = existing.toString("utf8").trim();
    if (text) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`${path} isn't valid JSON; refusing to replace it`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${path} must hold a JSON object`);
      }
      settings = parsed as Record<string, unknown>;
    }
  }
  await writeFileNoFollow(
    home,
    path,
    `${JSON.stringify({ ...settings, ...CLAUDE_SKILL_GUARDRAILS }, null, 2)}\n`,
    { mode: 0o664 },
  );
};
