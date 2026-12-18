import type { LeadFile } from "./read";

/** Files whose diffs say nothing a reviewer reads: lockfiles and snapshots. */
const NOISE =
  /(^|\/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|Pipfile\.lock)$|\.lock$|\.snap$|(^|\/)__snapshots__\/|\.min\.(js|css)$|\.map$/;

const diffFile = (file: LeadFile, cap: number) => {
  const { filename } = file;

  if (NOISE.test(filename)) {
    return `--- ${filename}\n(generated or lock file; diff not shown)`;
  }

  const patch = file.patch ?? "(no text diff)";

  const text =
    patch.length > cap
      ? `${patch.slice(0, cap)}\n[cut: ${patch.length - cap} more characters]`
      : patch;

  return `--- ${filename}\n${text}`;
};

export function reviewDiff(
  files: ReadonlyArray<LeadFile>,
  fileCap: number,
  totalCap: number,
) {
  const parts: Array<string> = [];
  let used = 0;
  let omitted = 0;

  function append(f: LeadFile) {
    const part = diffFile(f, fileCap);

    if (used + part.length > totalCap) {
      omitted++;
      parts.push(`--- ${f.filename}\n(diff not shown: the PR is too large)`);

      return;
    }

    used += part.length;
    parts.push(part);
  }

  for (const file of files) {
    append(file);
  }

  return { parts, omitted };
}
