import type { BoardState } from "@kado/protocol";

/**
 * Whether a Kado PR is validated, worked out from the repository's
 * required checks and their results on the PR's head commit. Pure, so the
 * same inputs always give the same answer however often it's asked.
 */

export type Checks = "none" | { draft: Array<string>; ready: Array<string> };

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

/** The repository's checks as captured on the task's context. */
export const checksOf = (
  context: Record<string, string | number> | undefined,
): Checks | undefined => {
  const raw = context?.checks;
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(String(raw)) as Checks;
  } catch {
    return undefined;
  }
};

/** A check run's conclusion, or a status context's state, as an outcome. */
export const outcomeOf = (value: string | null | undefined): Outcome => {
  switch ((value ?? "").toUpperCase()) {
    case "SUCCESS":
      return "pass";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "CANCELLED":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
    case "STALE":
      return "fail";
    // Skipped and neutral runs never count as a pass: a job skipped on a
    // draft hasn't validated anything yet.
    default:
      return "pending";
  }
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
  const all = [...checks.draft, ...checks.ready];
  const failed = all.filter((name) => results.get(name) === "fail");
  if (failed.length > 0) return { phase: "failed", failed, waiting: [] };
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

/** Whether the PR should be out of draft in this phase. */
export const shouldBeReady = (phase: Phase): boolean =>
  phase === "unvalidated" || phase === "ready_checks" || phase === "validated";

/**
 * Where the issue's card belongs in this phase: Review as soon as the PR is
 * out of draft, since that's when people are asked to review it. Checks
 * that run only on some changes may never report, so waiting on them would
 * leave the card in Working for good.
 */
export const cardFor = (phase: Phase): BoardState => {
  switch (phase) {
    case "validated":
    case "unvalidated":
    case "ready_checks":
      return "review";
    case "failed":
      return "stuck";
    default:
      return "working";
  }
};

const list = (names: ReadonlyArray<string>) =>
  names.map((n) => `\`${n}\``).join(", ");

/** The status comment's first line for a PR in this phase. */
export const phaseLine = (
  number: number,
  sha: string | undefined,
  e: Evaluation,
): string => {
  const at = sha ? ` on ${sha.slice(0, 7)}` : "";
  switch (e.phase) {
    case "unconfigured":
      return `Opened draft PR #${number}. **Not validated:** this repository has no required checks in Kado; set them, or opt out, with \`kado repo set\`.`;
    case "unvalidated":
      return `Opened PR #${number} for review. **Not validated:** checks are turned off for this repository.`;
    case "draft_checks":
      return `Draft PR #${number}: waiting for ${list(e.waiting)}${at}.`;
    case "ready_checks":
      return `PR #${number} is out of draft so its preview checks can run: waiting for ${list(e.waiting)}${at}.`;
    case "failed":
      return `PR #${number}: these checks failed${at}: ${list(e.failed)}.`;
    case "validated":
      return `PR #${number} is validated: its required checks passed${at}. Ready for review.`;
  }
};
