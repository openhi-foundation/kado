/** What GitHub allows in a PR's description. */
export const DESCRIPTION_LIMIT = 65_536;

/** Starts a run's corrected PR description. */
export const DESCRIPTION_LINE = /^\s*\**PR description:?\**:?\s*(.*)$/i;
/** Lines that end a description: Kado's other markers. */
export const MARKER_LINE =
  /^\s*[-*]?\s*\**(Question|PR title|PR description|Reviewer|Setup|Note|Waiting on|Not run|Point\s+\d+|Decision):/i;

/**
 * A final message cut into the text before its `PR description:` section,
 * the section itself, and what follows it (`PR title:`, `Reviewer:` lines).
 * The last section counts. Without one, everything is `before`.
 */
export const sectionsOf = (
  text: string,
): { before: string; description?: string; after: string } => {
  const lines = text.split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0 && start < 0; i--) {
    if (DESCRIPTION_LINE.test(lines[i])) start = i;
  }
  if (start < 0) return { before: text, after: "" };
  let end = start + 1;
  while (end < lines.length && !MARKER_LINE.test(lines[end])) end++;
  const first = DESCRIPTION_LINE.exec(lines[start])![1];
  const description = [first, ...lines.slice(start + 1, end)].join("\n").trim();
  return {
    before: lines.slice(0, start).join("\n"),
    ...(description ? { description } : {}),
    after: lines.slice(end).join("\n"),
  };
};

/**
 * Shorten a final message to `limit` characters without cutting its
 * `PR description:` section: the text around it is shortened and the
 * description keeps up to one character more than GitHub takes, so a
 * description that was too long is still seen as such.
 */
export const shortenKeepingDescription = (
  text: string,
  limit: number,
  cut: (text: string, max: number) => string,
): string => {
  const { before, description, after } = sectionsOf(text);
  if (description === undefined) return cut(text, limit);
  return [
    cut(before.trim(), limit),
    `PR description:\n${description.slice(0, DESCRIPTION_LIMIT + 1)}`,
    after.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
};

/**
 * Take the `PR description:` section out of a final message. A description
 * over GitHub's limit isn't returned; `tooLong` says so instead.
 */
export const splitDescription = (
  text: string,
): { summary: string; description?: string; tooLong?: boolean } => {
  const { before, description, after } = sectionsOf(text);
  if (description === undefined) return { summary: text };
  const summary = [before.trim(), after.trim()].filter(Boolean).join("\n\n");
  return description.length > DESCRIPTION_LIMIT
    ? { summary, tooLong: true }
    : { summary, description };
};
