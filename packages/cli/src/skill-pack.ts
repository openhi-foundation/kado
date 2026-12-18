import { lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  SKILL_FILE,
  SKILL_FILE_CONTENT_MAX,
  SkillBody,
  hasSkillShellExecution,
  normalizeSkillText,
  validateSkillBundlePath,
} from "@kado/protocol";
import {
  checkSkillPaths,
  parseSkillMarkdown,
  validateMarkdownReferences,
  type SkillFile,
  type SkillFrontmatter,
} from "@kado/agents";
import { assertNoLinks } from "@kado/agents";

/** Bun's runtime object, typed by the local Bun surface this package uses. */
const BunRuntime = (globalThis as unknown as { readonly Bun: KadoBun }).Bun;

const JUNK_DIRS = new Set([".git", "node_modules", "__MACOSX"]);
const JUNK_FILES = new Set([".DS_Store", "Thumbs.db"]);

export interface PackedSkill {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Record<string, string>;
  readonly allowedTools?: string;
  readonly source: {
    readonly kind: "inline";
    readonly files: ReadonlyArray<SkillFile>;
  };
}

export type PackSkillResult =
  | {
      readonly ok: true;
      readonly skill: PackedSkill;
      readonly fixes: ReadonlyArray<string>;
      readonly warnings: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: string };

const fail = (reason: string): PackSkillResult => ({ ok: false, reason });

const isJunk = (path: string): boolean => {
  const parts = path.split("/");
  if (parts.some((part) => JUNK_DIRS.has(part))) return true;
  return JUNK_FILES.has(parts[parts.length - 1] ?? "");
};

const stripLeadingDotSlash = (path: string): string => {
  let out = path;
  while (out.startsWith("./")) out = out.slice(2);
  return out;
};

/**
 * Read a skill folder the way the library wants it: canonical paths, no
 * symlinks, no OS/editor junk, BOM-free LF text, and frontmatter from
 * SKILL.md. Security and shape problems stop the pack; quality problems
 * come back as warnings.
 */
export const packSkillDirectory = async (
  root: string,
  options?: {
    readonly name?: string;
    readonly allowShellExecution?: boolean;
  },
): Promise<PackSkillResult> => {
  const base = resolve(root);
  const info = await lstat(base).catch(() => undefined);
  if (!info?.isDirectory()) {
    return fail(`${root} isn't a folder`);
  }
  const fixes: Array<string> = [];
  const paths: Array<string> = [];
  const contents = new Map<string, string>();
  const glob = new BunRuntime.Glob("**/*");
  for await (const raw of glob.scan({
    cwd: base,
    onlyFiles: false,
    dot: true,
    followSymlinks: false,
  })) {
    let path = stripLeadingDotSlash(raw);
    if (!path) continue;
    if (isJunk(path)) {
      fixes.push(`skipped ${path}`);
      continue;
    }
    const full = join(base, ...path.split("/"));
    const entry = await lstat(full).catch(() => undefined);
    if (!entry) return fail(`${path} disappeared while packing`);
    if (entry.isSymbolicLink()) {
      return fail(`${path} is a symlink; Kado doesn't pack links`);
    }
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) return fail(`${path} isn't a regular file`);
    await assertNoLinks(base, full);
    if (entry.size > SKILL_FILE_CONTENT_MAX) {
      return fail(
        `${path} is ${entry.size} bytes; the most allowed is ${SKILL_FILE_CONTENT_MAX}`,
      );
    }
    path = stripLeadingDotSlash(path);
    const buffer = await BunRuntime.file(full).arrayBuffer();
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return fail(`${path} isn't UTF-8 text`);
    }
    const normalized = normalizeSkillText(content);
    if (normalized.fixes.length) {
      fixes.push(...normalized.fixes.map((fix) => `${path}: ${fix}`));
    }
    paths.push(path);
    contents.set(path, normalized.text);
  }
  if (!paths.includes(SKILL_FILE)) {
    return fail(`the folder needs ${SKILL_FILE} at its top`);
  }
  const collisions = checkSkillPaths(paths);
  if (!collisions.ok) return fail(collisions.reason);
  for (const path of paths) {
    const checked = validateSkillBundlePath(path);
    if (!checked.ok) return fail(`${path}: ${checked.reason}`);
    if (
      path
        .split("/")
        .some((segment) => segment.toLowerCase() === ".claude-plugin")
    ) {
      return fail(`${path}: .claude-plugin is not allowed in a skill`);
    }
  }

  const markdown = contents.get(SKILL_FILE)!;
  const parsed = parseSkillMarkdown(markdown, options?.name, {
    allowShellExecution: options?.allowShellExecution,
  });
  if (!parsed.ok) return fail(parsed.reason);
  const name = parsed.frontmatter.name;
  if (options?.name !== undefined && name !== options.name) {
    return fail(`the frontmatter name must be ${options.name}`);
  }
  const warnings = [...parsed.warnings];
  for (const path of paths) {
    if (path === SKILL_FILE || !/\.md$/i.test(path)) continue;
    const content = contents.get(path)!;
    if (
      options?.allowShellExecution !== true &&
      hasSkillShellExecution(content)
    ) {
      return fail(`${path} has a !\`cmd\` shell-execution block`);
    }
    // Reference checks apply to every markdown file, even when shell
    // execution is explicitly allowed.
    const references = validateMarkdownReferences(content);
    if (!references.ok) return fail(`${path}: ${references.reason}`);
  }

  const files = paths
    .slice()
    .sort()
    .map((path) => ({ path, content: contents.get(path)! }));
  const body = { source: { kind: "inline" as const, files } };
  const checked = SkillBody.safeParse(body);
  if (!checked.success) {
    return fail(checked.error.issues.map((issue) => issue.message).join("; "));
  }
  const frontmatter: SkillFrontmatter = parsed.frontmatter;
  return {
    ok: true,
    skill: {
      name,
      description: frontmatter.description,
      ...(frontmatter.license !== undefined && {
        license: frontmatter.license,
      }),
      ...(frontmatter.compatibility !== undefined && {
        compatibility: frontmatter.compatibility,
      }),
      ...(frontmatter.metadata !== undefined && {
        metadata: frontmatter.metadata,
      }),
      ...(frontmatter.allowedTools !== undefined && {
        allowedTools: frontmatter.allowedTools,
      }),
      source: { kind: "inline", files },
    },
    fixes,
    warnings,
  };
};

export interface SkillPushClient {
  call<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export interface PushedSkill {
  readonly name: string;
  readonly description: string;
  readonly fixes?: ReadonlyArray<string>;
  readonly warnings?: ReadonlyArray<string>;
}

/** Put a packed skill into an organization's library. */
export const pushSkill = async (
  client: SkillPushClient,
  owner: string,
  skill: PackedSkill,
): Promise<PushedSkill> =>
  client.call<PushedSkill>(
    "PUT",
    `/v1/me/orgs/${encodeURIComponent(owner)}/skills/${encodeURIComponent(skill.name)}`,
    { source: skill.source },
  );

/** A short human summary of the fixes and warnings a pack made. */
export const packMessages = (
  result: Extract<PackSkillResult, { ok: true }>,
): ReadonlyArray<string> => [
  ...result.fixes.map((fix) => `fixed: ${fix}`),
  ...result.warnings.map((warning) => `warning: ${warning}`),
];

/** The name a folder would get when it has no frontmatter name of its own. */
export const folderSkillName = (root: string): string =>
  basename(resolve(root));
