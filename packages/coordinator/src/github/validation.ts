import type { Checks } from "../substrate/types/checks";

export { Checks, FailedCheck } from "../substrate/types/checks";

export type Outcome = "pass" | "fail" | "pending";

export type Phase =
  /** The repository names no checks: Kado can't validate the PR. */
  | "unconfigured"
  /** Checks are turned off on purpose: open, but not validated. */
  | "unvalidated"
  /** Waiting for the checks that run while the PR is a draft. */
  | "draft_checks"
  /** Out of draft, waiting for the checks that only run after that. */
  | "ready_checks"
  | "failed"
  | "validated";

export interface Evaluation {
  readonly phase: Phase;
  /** Required checks that failed, for "failed". */
  readonly failed: Array<string>;
  /** Required checks still to pass in the current phase. */
  readonly waiting: Array<string>;
}

const failureConclusions = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

/** A check run's conclusion, or a status context's state, as an outcome. */
export const outcomeOf = (value: string | null | undefined): Outcome => {
  const conclusion = (value ?? "").toUpperCase();

  if (conclusion === "SUCCESS") {
    return "pass";
  }

  // Skipped and neutral runs never count as a pass on a draft.
  return failureConclusions.has(conclusion) ? "fail" : "pending";
};

const checkProgress = (
  checks: Exclude<Checks, "none">,
  results: ReadonlyMap<string, Outcome>,
): Evaluation => {
  const all = [...checks.draft, ...checks.ready];
  const failed = all.filter((name) => results.get(name) === "fail");

  if (failed.length > 0) {
    return { phase: "failed", failed, waiting: [] };
  }

  const draftWaiting = checks.draft.filter((n) => results.get(n) !== "pass");

  if (draftWaiting.length > 0) {
    return { phase: "draft_checks", failed: [], waiting: draftWaiting };
  }

  const readyWaiting = checks.ready.filter((n) => results.get(n) !== "pass");

  if (readyWaiting.length > 0) {
    return { phase: "ready_checks", failed: [], waiting: readyWaiting };
  }

  return { phase: "validated", failed: [], waiting: [] };
};

export const evaluate = (
  checks: Checks | undefined,
  results: ReadonlyMap<string, Outcome>,
): Evaluation => {
  if (checks === undefined) {
    return { phase: "unconfigured", failed: [], waiting: [] };
  }

  if (checks === "none") {
    return { phase: "unvalidated", failed: [], waiting: [] };
  }

  return checkProgress(checks, results);
};

/** Whether the PR should be out of draft in this phase. */
export const shouldBeReady = (phase: Phase): boolean =>
  phase === "unvalidated" || phase === "ready_checks" || phase === "validated";

const list = (names: ReadonlyArray<string>) =>
  names.map((n) => `\`${n}\``).join(", ");

const MAX_STATUS_ERROR = 200;

/**
 * Keep an API error in a public status comment to one short line. The full
 * error is logged with kado.pull_ready_failed before it reaches this point.
 */
const statusError = (error: string): string => {
  const firstLine =
    error
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";

  if (firstLine.length <= MAX_STATUS_ERROR) {
    return firstLine;
  }

  return `${firstLine.slice(0, MAX_STATUS_ERROR - 3).trimEnd()}...`;
};

/**
 * GitHub's live answer about a PR's draft state. The status line may only say
 * "out of draft" when `isDraft` is false, and a failed attempt to get there
 * is said out loud instead of being hidden behind the intended phase.
 */
export interface LiveDraft {
  readonly isDraft: boolean;
  /** Why a ready-for-review attempt didn't leave the PR ready. */
  readonly error?: string;
}

const liveError = (live?: LiveDraft) => {
  const detail = live?.error ? statusError(live.error) : "";

  return detail ? ` ${detail}` : "";
};

/** The status comment's first line for a PR in this phase. */
export const phaseLine = (
  ...[number, sha, e, live]: [
    number: number,
    sha: string | undefined,
    evaluation: Evaluation,
    live?: LiveDraft,
  ]
): string => {
  const at = sha ? ` on ${sha.slice(0, 7)}` : "";
  // Callers that can't read GitHub stay with the draft wording: a claim that
  // the PR is out of draft must come from a re-read, never from intent.
  const draft = live?.isDraft ?? true;
  const error = liveError(live);

  const messages: Record<Phase, () => string> = {
    unconfigured: () =>
      `${draft ? "Opened draft" : "Opened"} PR #${number}. **Not validated:** this repository has no required checks in Kado; set them, or opt out, with \`kado repo set\`.`,
    unvalidated: () =>
      draft
        ? `Draft PR #${number}. **Not validated:** checks are turned off for this repository.${error}`
        : `Opened PR #${number} for review. **Not validated:** checks are turned off for this repository.`,
    draft_checks: () =>
      `${draft ? "Draft PR" : "PR"} #${number}: waiting for ${list(e.waiting)}${at}.`,
    ready_checks: () =>
      draft
        ? `PR #${number} is still a draft on GitHub, so its preview checks can't run.${error}`
        : `PR #${number} is out of draft so its preview checks can run: waiting for ${list(e.waiting)}${at}.`,
    failed: () => `PR #${number}: these checks failed${at}: ${list(e.failed)}.`,
    validated: () =>
      draft
        ? `PR #${number} is still a draft on GitHub, so it isn't ready for review.${error}`
        : `PR #${number} is validated: its required checks passed${at}. Ready for review.`,
  };

  return messages[e.phase]();
};
