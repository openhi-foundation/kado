interface Fence {
  readonly char: string;
  readonly length: number;
}

const fenceOpener = (line: string): Fence | undefined => {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return undefined;
  const [, marker, info] = match;
  if (marker.startsWith("`") && info.includes("`")) return undefined;
  return { char: marker[0], length: marker.length };
};

const closesFence = (line: string, fence: Fence): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (!match) return false;
  return match[1][0] === fence.char && match[1].length >= fence.length;
};

/**
 * Returns a parallel boolean array marking which lines are outside fenced
 * code blocks opened/closed by ``` or ~~~ (matching the opening fence char
 * and length >= opening length, allowing up to 3 leading spaces).
 */
export const outsideCodeFences = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<boolean> => {
  let fence: Fence | undefined;
  return lines.map((line) => {
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
      return false;
    }
    fence = fenceOpener(line);
    return fence === undefined;
  });
};

/**
 * The plan a run ended with for a person to approve: everything from its
 * last `Plan for approval:` line to the end, which may run to many
 * paragraphs.
 */
export const planOf = (text: string): string | undefined => {
  const lines = text.trimEnd().split("\n");
  const outside = outsideCodeFences(lines);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!outside[i]) continue;
    const match = /^\s*#*\s*\**Plan for approval\**\s*:?\**\s*(.*?)\s*$/i.exec(
      lines[i],
    );
    if (!match) continue;
    const plan = [match[1], ...lines.slice(i + 1)].join("\n").trim();
    if (plan) return plan.slice(0, 12_000);
  }
  return undefined;
};

/**
 * The question an agent ended its run with: its last line that starts
 * `Question:` (or `Questions:`), with the list under it when the line itself
 * is empty. A line like "Questions for Alice:" is part of a summary, not a
 * question to wait on.
 */
export const questionOf = (text: string): string | undefined => {
  const plan = planOf(text);
  if (plan) return plan;
  const lines = text.trimEnd().split("\n");
  const outside = outsideCodeFences(lines);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!outside[i]) continue;
    const match = /^\s*\**Questions?\**\s*:\s*\**\s*(.*?)\s*$/i.exec(lines[i]);
    if (!match) continue;
    const rest: Array<string> = [];
    for (const line of lines.slice(i + 1)) {
      if (!line.trim()) break;
      rest.push(line.trimEnd());
    }
    const question = [match[1], ...rest].filter(Boolean).join("\n").trim();
    if (question) return question.slice(0, 4000);
  }
  return undefined;
};
