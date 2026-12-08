/** What an open issue or PR says, as far as telling whether two are one problem. */
export interface Described {
  readonly title: string;
  readonly body?: string | null;
}

const FILE =
  /[\w@./-]*[\w-]\.(?:[cm]?[jt]sx?|json|lock|py|go|rs|java|rb|ya?ml|toml|md|sh)\b/gi;

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  );

/** The files a text names, by their last path segment. */
export function filesNamed(text: string): Set<string> {
  return new Set(
    (text.match(FILE) ?? []).map((f) => f.toLowerCase().split("/").at(-1)!),
  );
}

function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  return shared / (x.size + y.size - shared);
}

/**
 * Whether two descriptions are the same failure: the same title, or a
 * file in common with titles that read alike.
 */
export function sameProblem(a: Described, b: Described): boolean {
  const title = similarity(a.title, b.title);
  if (title >= 0.8) return true;
  const mine = filesNamed(`${a.title}\n${a.body ?? ""}`);
  const theirs = filesNamed(`${b.title}\n${b.body ?? ""}`);
  const common = [...mine].some((f) => theirs.has(f));
  return common && title >= 0.4;
}

/** Whether a PR's text points at the issue by number. */
export function mentionsIssue(pull: Described, number: number): boolean {
  return new RegExp(`(?<![\\w/])#${number}(?!\\d)`).test(
    `${pull.title}\n${pull.body ?? ""}`,
  );
}

/** Whether a PR's title reads like the issue's. */
export function coversChange(pull: Described, issue: Described): boolean {
  return sameProblem(pull, issue);
}
