import { z } from "zod";
import { internalHost } from "./kado-orgs";

export const SKILL_NAME_MAX = 64;
export const SKILL_PATH_MAX = 256;
export const SKILL_DESCRIPTION_MAX = 1024;
/** The file a skill bundle must hold. */
export const SKILL_FILE = "SKILL.md";
export const SKILL_BUNDLE_FILES_MAX = 50;
export const SKILL_FILE_CONTENT_MAX = 100_000;
/** Bytes of description, paths and content per skill; DynamoDB items stop at 400KB. */
export const SKILL_TOTAL_BYTES_MAX = 256 * 1024;
/** Skills one organization may keep. */
export const SKILLS_PER_ORG_MAX = 50;
export const SKILL_METADATA_ENTRIES_MAX = 50;
export const SKILL_METADATA_KEY_MAX = 64;
export const SKILL_METADATA_VALUE_MAX = 1024;

/** The six frontmatter fields an Agent Skill may carry. */
export const SKILL_FRONTMATTER_FIELDS = [
  "name",
  "description",
  "license",
  "compatibility",
  "metadata",
  "allowed-tools",
] as const;

/** Progressive-disclosure budgets from the Agent Skills specification. */
export const SKILL_LINES_WARN = 500;
export const SKILL_TOKENS_WARN = 5_000;

/**
 * Claude Code runs `!`cmd`` and ```! blocks while a skill loads, before any
 * PreToolUse hook can see them. Kept here so every writer of an org skill
 * (CLI, coordinator, worker) refuses the same syntax.
 */
export const SHELL_BLOCK = /!`[^`\n]*`|^```[ \t]*!/m;

/** Whether markdown text carries a skill shell-execution block. */
export const hasSkillShellExecution = (text: string): boolean =>
  SHELL_BLOCK.test(text);

/** Lossless fixes made before a skill is stored or materialized. */
export const normalizeSkillText = (
  content: string,
): { readonly text: string; readonly fixes: ReadonlyArray<string> } => {
  const fixes: Array<string> = [];
  let text = content;
  if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
    fixes.push("removed the byte order mark");
  }
  if (text.includes("\r\n")) {
    text = text.replaceAll("\r\n", "\n");
    fixes.push("changed to \\n line ends");
  }
  return { text, fixes };
};

/**
 * Names a harness or Kado itself keeps for its own skills. Claude Code
 * reserves these; an organization skill may not shadow them.
 */
export const SKILL_RESERVED_NAMES: ReadonlyArray<string> = [
  "synced",
  "anthropic-skills",
  "ship",
  "ship-local",
  "steward",
];

/** A reserved name, including Claude's `anthropic-skills:*` namespace. */
export const isReservedSkillName = (name: string): boolean =>
  SKILL_RESERVED_NAMES.includes(name) || name.startsWith("anthropic-skills:");

/** Whether a value passed, or the reason it didn't. */
export type SkillCheck = { ok: true } | { ok: false; reason: string };

const fail = (reason: string): SkillCheck => ({ ok: false, reason });
const OK: SkillCheck = { ok: true };

/** A skill's name: lowercase letters, digits and dashes. */
export const validateSkillName = (name: unknown): SkillCheck => {
  if (typeof name !== "string") return fail("the name must be text");
  if (name.length === 0) return fail("the name is empty");
  if (name.length > SKILL_NAME_MAX) {
    return fail(`the name is longer than ${SKILL_NAME_MAX} characters`);
  }
  if (isReservedSkillName(name)) return fail("the name is reserved");
  if (name.includes("\0")) return fail("the name has a null byte");
  if (name.includes("\\")) return fail("the name has a backslash");
  if (name.includes("..")) return fail("the name has ..");
  if (/\s/.test(name)) return fail("the name has a space");
  if (name.includes("/")) return fail("the name has a slash");
  if (/[A-Z]/.test(name)) return fail("the name has an uppercase letter");
  if (!/^[a-z0-9-]+$/.test(name)) {
    return fail("the name may only have lowercase letters, digits and dashes");
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    return fail("the name can't start or end with a dash");
  }
  if (name.includes("--")) return fail("the name has consecutive dashes");
  return OK;
};

/**
 * A path inside a skill bundle, or a reference to one: relative, with
 * `/`-separated segments of letters, digits, dots, dashes and underscores.
 * Uppercase is allowed (SKILL.md), unlike in names.
 */
export const validateSkillPath = (path: unknown): SkillCheck => {
  if (typeof path !== "string") return fail("the path must be text");
  if (path.length === 0) return fail("the path is empty");
  if (path.length > SKILL_PATH_MAX) {
    return fail(`the path is longer than ${SKILL_PATH_MAX} characters`);
  }
  if (path.includes("\0")) return fail("the path has a null byte");
  if (path.includes("\\")) return fail("the path has a backslash");
  if (/\s/.test(path)) return fail("the path has a space");
  if (path.startsWith("/")) return fail("the path is absolute");
  if (path.startsWith("~")) return fail("the path starts with ~");
  if (/^[A-Za-z]:/.test(path)) return fail("the path is absolute");
  if (path.includes("%")) return fail("the path has an encoded character");
  for (const segment of path.split("/")) {
    if (segment === "") return fail("the path has an empty segment");
    if (segment === "..") return fail("the path has a .. segment");
    if (segment === ".") return fail("the path has a . segment");
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) {
      return fail(
        "the path may only have letters, digits, dots, dashes, underscores and slashes",
      );
    }
    // Symlink-like tricks: "..", ".", "...." and other dots-only segments,
    // plus leading/trailing-dot forms like "a/.. " (spaces) or "..%2f"
    // (percent), are all refused by the rules above and this one.
    if (/^\.+$/.test(segment)) return fail("the path has a dots-only segment");
  }
  return OK;
};

/**
 * A file path inside an inline bundle: a valid path that is also free of
 * hidden files, key and secret files and dependency folders. `.env.example`
 * is the one hidden file allowed.
 */
export const validateSkillBundlePath = (path: unknown): SkillCheck => {
  const checked = validateSkillPath(path);
  if (!checked.ok) return checked;
  const segments = (path as string).split("/");
  for (const [i, segment] of segments.entries()) {
    if (segment.toLowerCase() === ".env.example" && i === segments.length - 1) {
      continue;
    }
    if (segment.startsWith(".")) {
      return fail(`the path has a hidden file or folder (${segment})`);
    }
    if (segment.toLowerCase() === "node_modules") {
      return fail("the path has a node_modules folder");
    }
    if (/\.(pem|key|p12|pfx)$/i.test(segment)) {
      return fail(`the path names a key file (${segment})`);
    }
  }
  return OK;
};

/**
 * A reference's target: an https URL, or a relative path. URLs to localhost,
 * loopback, link-local/metadata and private-range hosts are refused. A host
 * name that resolves to such an address can't be seen here, so whatever
 * fetches a reference later must still enforce its own egress rules.
 */
export const validateSkillReference = (ref: unknown): SkillCheck => {
  if (typeof ref !== "string") return fail("the reference must be text");
  if (/^http:\/\//i.test(ref)) return fail("the reference URL must be https");
  if (/^https:\/\//i.test(ref)) {
    if (ref.length > 2_000) return fail("the reference URL is too long");
    if (/[\0\s\\]/.test(ref))
      return fail("the reference URL has a bad character");
    try {
      const url = new URL(ref);
      if (url.username || url.password) {
        return fail("the reference URL has credentials");
      }
      const host = url.hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "")
        .toLowerCase();
      if (
        host === "" ||
        !host.includes(".") ||
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host.includes(":") ||
        /^\d+$/.test(host) ||
        internalHost(host)
      ) {
        return fail("the reference URL points at a local or private host");
      }
    } catch {
      return fail("the reference is not a valid URL");
    }
    return OK;
  }
  return validateSkillPath(ref);
};

const REFERENCE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * A markdown link target in a skill: an https URL, a relative file path,
 * an in-document anchor, or a mailto:/tel: contact link. Every other URI
 * scheme (http:, file:, javascript:, data:, ...) is refused rather than
 * being treated as a path. Relative links may start with `./` and may
 * carry a `#section` fragment, neither of which is part of the file path.
 */
export const validateSkillReferenceTarget = (ref: unknown): SkillCheck => {
  if (typeof ref !== "string") return fail("the reference must be text");
  if (ref.startsWith("#")) return OK;
  if (/^(?:mailto|tel):/i.test(ref)) return OK;
  if (REFERENCE_SCHEME.test(ref)) {
    if (/^http:\/\//i.test(ref)) return fail("the reference URL must be https");
    if (!/^https:\/\//i.test(ref)) {
      return fail("the reference URL scheme is not allowed");
    }
    return validateSkillReference(ref);
  }
  const hash = ref.indexOf("#");
  const path = hash === -1 ? ref : ref.slice(0, hash);
  let relative = path;
  while (relative.startsWith("./")) relative = relative.slice(2);
  if (!relative) return fail("the reference path is empty");
  return validateSkillReference(relative);
};

const refine =
  (check: (value: unknown) => SkillCheck) =>
  (value: string, ctx: z.RefinementCtx) => {
    const result = check(value);
    if (!result.ok) ctx.addIssue({ code: "custom", message: result.reason });
  };

export const SkillNameText = z.string().superRefine(refine(validateSkillName));
export const SkillPathText = z.string().superRefine(refine(validateSkillPath));
const SkillBundlePathText = z
  .string()
  .superRefine(refine(validateSkillBundlePath));

/** A skill's source: a SKILL.md bundle kept inline, or a path or URL to one. */
export const SkillSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("inline"),
    files: z
      .array(
        z.strictObject({
          path: SkillBundlePathText,
          content: z.string().max(SKILL_FILE_CONTENT_MAX),
        }),
      )
      .min(1)
      .max(SKILL_BUNDLE_FILES_MAX)
      .superRefine((files, ctx) => {
        if (!files.some((f) => f.path === SKILL_FILE)) {
          ctx.addIssue({
            code: "custom",
            message: `the bundle needs a ${SKILL_FILE} at its top`,
          });
        }
        const paths = files.map((f) => f.path);
        if (new Set(paths).size !== paths.length) {
          ctx.addIssue({ code: "custom", message: "a path appears twice" });
        } else if (
          new Set(paths.map((p) => p.toLowerCase())).size !== paths.length
        ) {
          ctx.addIssue({
            code: "custom",
            message: "two paths differ only by letter case",
          });
        }
        const all = new Set(paths.map((p) => p.toLowerCase()));
        for (const p of paths) {
          const parts = p.split("/");
          for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join("/").toLowerCase();
            if (all.has(dir)) {
              ctx.addIssue({
                code: "custom",
                message: `${dir} is both a file and a folder`,
              });
            }
          }
        }
      }),
  }),
  z.strictObject({
    kind: z.literal("reference"),
    ref: z.string().superRefine(refine(validateSkillReference)),
  }),
]);
export type SkillSource = z.infer<typeof SkillSource>;

const SkillFields = {
  description: z.string().trim().min(1).max(SKILL_DESCRIPTION_MAX),
  license: z.string().max(500).optional(),
  compatibility: z.string().min(1).max(500).optional(),
  metadata: z
    .record(
      z.string().min(1).max(SKILL_METADATA_KEY_MAX),
      z.string().max(SKILL_METADATA_VALUE_MAX),
    )
    .refine((m) => Object.keys(m).length <= SKILL_METADATA_ENTRIES_MAX, {
      message: `at most ${SKILL_METADATA_ENTRIES_MAX} metadata entries`,
    })
    .refine(
      (m): boolean =>
        !Object.hasOwn(m, "__proto__") && !Object.hasOwn(m, "constructor"),
      {
        message: "metadata can't use __proto__ or constructor",
      },
    )
    .optional(),
  allowedTools: z.string().max(2_000).optional(),
};

/**
 * What an admin sends to put a skill; the name is in the route. An inline
 * bundle's description and other fields come from its SKILL.md frontmatter,
 * so only a reference sends a description.
 */
export const SkillBody = z
  .strictObject({
    description: SkillFields.description.optional(),
    source: SkillSource,
  })
  .superRefine((body, ctx) => {
    if (body.source.kind === "inline" && body.description !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["description"],
        message: `an inline skill's description comes from the frontmatter of its ${SKILL_FILE}`,
      });
    }
    if (body.source.kind === "reference" && body.description === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["description"],
        message: "a referenced skill needs a description",
      });
    }
    const enc = new TextEncoder();
    let bytes = enc.encode(body.description ?? "").length;
    if (body.source.kind === "inline") {
      for (const f of body.source.files) {
        bytes += enc.encode(f.path).length + enc.encode(f.content).length;
      }
    }
    if (bytes > SKILL_TOTAL_BYTES_MAX) {
      ctx.addIssue({
        code: "custom",
        message: `the skill is ${bytes} bytes; the most allowed is ${SKILL_TOTAL_BYTES_MAX}`,
      });
    }
  });
export type SkillBody = z.infer<typeof SkillBody>;

/** Bytes a skill takes in storage: its text fields, paths and content. */
export const skillBytes = (skill: {
  readonly description?: string | undefined;
  readonly license?: string | undefined;
  readonly compatibility?: string | undefined;
  readonly allowedTools?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly source: SkillSource | StoredSkillSource;
}): number => {
  const enc = new TextEncoder();
  const n = (t: string | undefined) => enc.encode(t ?? "").length;
  let bytes =
    n(skill.description) +
    n(skill.license) +
    n(skill.compatibility) +
    n(skill.allowedTools);
  for (const [k, v] of Object.entries(skill.metadata ?? {})) {
    bytes += n(k) + n(v);
  }
  if (skill.source.kind === "inline") {
    for (const f of skill.source.files) bytes += n(f.path) + n(f.content);
  } else {
    bytes += n(skill.source.ref);
  }
  return bytes;
};

/** One skill in an organization's library. */
export const Skill = z.strictObject({
  name: SkillNameText,
  ...SkillFields,
  source: SkillSource,
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().optional(),
});
export type Skill = z.infer<typeof Skill>;

/** A skill's source as read from storage: no write-time rules re-run, unknown fields dropped. */
export const StoredSkillSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("inline"),
    files: z.array(z.object({ path: z.string(), content: z.string() })),
  }),
  z.object({ kind: z.literal("reference"), ref: z.string() }),
]);
export type StoredSkillSource = z.infer<typeof StoredSkillSource>;

/** A skill as read from storage: the table's own keys are dropped. */
export const StoredSkill = z.object({
  name: z.string(),
  description: z.string(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  allowedTools: z.string().optional(),
  source: StoredSkillSource,
  updatedAt: z.string(),
  updatedBy: z.string().optional(),
});
export type StoredSkill = z.infer<typeof StoredSkill>;

/**
 * The organization skill library a worker materializes for a run. Only
 * inline bundles can be projected into a sandbox; a reference is for a
 * person to read, not for the worker to fetch.
 */
export const AssignmentSkills = z.strictObject({
  skills: z.array(StoredSkill),
});
export type AssignmentSkills = z.infer<typeof AssignmentSkills>;
