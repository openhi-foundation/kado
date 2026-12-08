/**
 * A PR title a run gave that was cut short, such as `feat(sdk): @…`: it ends
 * in an ellipsis, or its subject has almost nothing in it.
 */
export const isCutTitle = (title: string): boolean => {
  const trimmed = title.trim();
  if (/(…|\.\.\.)$/.test(trimmed)) return true;
  const subject = trimmed.replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, "");
  return subject.replace(/[^\p{L}\p{N}]/gu, "").length < 3;
};

/** The run's title when it's whole, otherwise the task's. */
export const prTitle = (title: string | undefined, fallback: string): string =>
  title && !isCutTitle(title) ? title : fallback;
