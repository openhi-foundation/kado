/**
 * A case-sensitive glob matcher over POSIX paths: `*` and `?` within a
 * segment, `**` as a whole segment for any number of segments (a trailing one needs at least one), `[...]`
 * classes (`!` or `^` negates) and `{a,b}` alternatives. Dotfiles match
 * like any other name. Pure, so the protocol needs no `node:path`.
 */

const MAX_ALTERNATIVES = 256;

/** A pattern that cannot be matched safely; callers must treat it as a failure, never as "no match". */
export class GlobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GlobError";
  }
}

const expandBraces = (pattern: string): Array<string> => {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  let depth = 0;
  let close = -1;
  const commas: Array<number> = [];
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") i++;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      close = i;
      break;
    } else if (ch === "," && depth === 1) commas.push(i);
  }
  if (close < 0 || commas.length === 0) {
    const rest = expandBraces(pattern.slice(open + 1));
    return rest.map((r) => `${pattern.slice(0, open + 1)}${r}`);
  }
  const head = pattern.slice(0, open);
  const bounds = [open, ...commas, close];
  const tails = expandBraces(pattern.slice(close + 1));
  const out: Array<string> = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    for (const alt of expandBraces(
      pattern.slice(bounds[i]! + 1, bounds[i + 1]),
    )) {
      for (const tail of tails) {
        out.push(`${head}${alt}${tail}`);
        if (out.length > MAX_ALTERNATIVES)
          throw new GlobError(
            `glob has more than ${MAX_ALTERNATIVES} brace alternatives`,
          );
      }
    }
  }
  return out;
};

const escapeRegex = (ch: string): string =>
  ch.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

const segmentRegex = (segment: string): RegExp => {
  let out = "";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "\\" && i + 1 < segment.length)
      out += escapeRegex(segment[++i]!);
    else if (ch === "*") {
      while (segment[i + 1] === "*") i++;
      out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if (ch === "[") {
      const end = segment.indexOf("]", i + 2);
      if (end < 0) out += "\\[";
      else {
        let body = segment.slice(i + 1, end);
        const negate = body[0] === "!" || body[0] === "^";
        if (negate) body = body.slice(1);
        out += `[${negate ? "^" : ""}${body.replace(/[\\^[\]]/g, "\\$&")}]`;
        i = end;
      }
    } else out += escapeRegex(ch);
  }
  try {
    return new RegExp(`^${out}$`, "s");
  } catch {
    throw new GlobError(`invalid glob segment: ${segment}`);
  }
};

const matchSegments = (
  path: ReadonlyArray<string>,
  pattern: ReadonlyArray<string>,
): boolean => {
  const regexes = pattern.map((p) => (p === "**" ? "**" : segmentRegex(p)));
  const memo = new Map<number, boolean>();
  const go = (pi: number, si: number): boolean => {
    const key = pi * (path.length + 1) + si;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (pi === regexes.length) result = si === path.length;
    else {
      const rx = regexes[pi];
      if (rx === "**") {
        result = false;
        const first = pi > 0 && pi === regexes.length - 1 ? si + 1 : si;
        for (let k = first; k <= path.length && !result; k++) {
          result = go(pi + 1, k);
        }
      } else {
        result = si < path.length && rx.test(path[si]!) && go(pi + 1, si + 1);
      }
    }
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
};

/** Whether the POSIX path `path` matches `pattern`. Throws GlobError on an unusable pattern. */
export const globMatches = (path: string, pattern: string): boolean => {
  const segments = path.split("/");
  const alternatives = expandBraces(pattern).map((alt) => alt.split("/"));
  for (const alt of alternatives) {
    for (const seg of alt) if (seg !== "**") segmentRegex(seg);
  }
  return alternatives.some((alt) => matchSegments(segments, alt));
};

/** The reason `pattern` cannot be used, or undefined when it is valid. */
export const globError = (pattern: string): string | undefined => {
  try {
    globMatches("", pattern);
    return undefined;
  } catch (e) {
    if (e instanceof GlobError) return e.message;
    throw e;
  }
};

/** The last segment of a POSIX path. */
export const posixBasename = (path: string): string =>
  path.replace(/\/+$/, "").split("/").pop() ?? "";
