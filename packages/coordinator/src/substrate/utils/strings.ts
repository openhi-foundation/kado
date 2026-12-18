/** The cap every organization has until an operator sets its own. */
export const DEFAULT_MONTHLY_CAP_USD = 100;

/**
 * The GitHub organization a run counts against: its repository's owner.
 * Its Kado org's cap covers it.
 */
export const orgOf = (repository: string): string =>
  repository.split("/")[0].toLowerCase();

/** The GitHub organization or user that owns a project board (`owner/number`). */
export const boardOwner = (board: string): string => {
  const slash = board.lastIndexOf("/");
  return slash === -1 ? board : board.slice(0, slash);
};

export const sameIgnoreCase = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
