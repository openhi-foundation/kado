/**
 * Branch names for Kado's PRs, from a repository's template. The same
 * title and attempt always give the same name, so a retried delivery finds
 * the branch and PR it made before.
 */

const CONVENTIONAL = /^([a-z]+)(?:\([^)]*\))?!?:\s*(.*)$/;

/** The conventional-commit type of a title ("fix(x): ..." gives "fix"). */
export const conventionalType = (title: string): string | undefined =>
  CONVENTIONAL.exec(title.trim())?.[1];

/** Lowercase words joined by dashes, cut at a word boundary. */
export const slug = (text: string, max = 40): string => {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  let out = "";
  for (const word of words) {
    const next = out ? `${out}-${word}` : word;
    if (next.length > max) break;
    out = next;
  }
  return out || words[0]?.slice(0, max) || "change";
};

/**
 * The branch type for a title's type. With a map, only what it allows:
 * {"fix": "fix", "*": "feat"} sends chore and docs to feat/. Without one,
 * the title's own type, or kado when it has none.
 */
export const branchType = (
  type: string | undefined,
  types?: Record<string, string>,
): string => {
  if (!types) return type ?? "kado";
  return (type && types[type]) ?? types["*"] ?? type ?? "kado";
};

export const branchName = (
  template: string,
  vars: { title: string; taskId: string; attemptId: string },
  /** The title's type to the branch's; "*" is the fallback. */
  types?: Record<string, string>,
): string => {
  const subject = CONVENTIONAL.exec(vars.title.trim())?.[2] ?? vars.title;
  const values: Record<string, string> = {
    type: branchType(conventionalType(vars.title), types),
    slug: slug(subject),
    id: vars.attemptId.replace(/^att_/, "").slice(0, 6),
    task: vars.taskId,
    attempt: vars.attemptId,
  };
  return template.replace(
    /\{(\w+)\}/g,
    (_m, name: string) => values[name] ?? "",
  );
};
