import type { ResultRequest } from "@kado/protocol";
import { isJuniorRun } from "../../roles";
import type { AssignmentRecord } from "../types/assignment";

/**
 * Where a handed-back assignment continues from: this attempt's saved work,
 * plus what an earlier attempt saved in a repository this one didn't save
 * again.
 */
export const carryOver = <T extends { readonly repository: string }>(
  fresh: ReadonlyArray<T>,
  earlier: ReadonlyArray<T> = [],
): Array<T> => [
  ...fresh,
  ...earlier.filter((e) => !fresh.some((f) => f.repository === e.repository)),
];

const juniorNoChangesFailure = (
  assignment: Pick<AssignmentRecord, "source">,
  summary: string,
): string | undefined => {
  const c = assignment.source.context ?? {};
  const onIssue = c.issueNumber !== undefined && !c.pullNumber;
  const askedOrWaits = /^\s*\**(Question|Waiting on):/im.test(summary);

  return onIssue && !askedOrWaits
    ? "the Jr Engineer's run made no changes"
    : undefined;
};

const formatFailedSummary = (summary: string): string => {
  const first = summary.trim().split("\n")[0]?.slice(0, 200);

  return first ? ` (${first})` : "";
};

const juniorOutcomeFailure = (
  assignment: Pick<AssignmentRecord, "source">,
  outcome: ResultRequest["outcome"],
): string | undefined => {
  switch (outcome.kind) {
    case "agent_failed":
    case "refused":
      return `the Jr Engineer's run failed${formatFailedSummary(outcome.summary)}`;
    case "no_changes":
      return juniorNoChangesFailure(assignment, outcome.summary);
    default:
      return undefined;
  }
};

const isTakeoverEligible = (
  assignment: Pick<
    AssignmentRecord,
    "leaseRole" | "leaseAgent" | "kind" | "cancelRequested" | "guardDenied"
  >,
): boolean =>
  !assignment.cancelRequested &&
  assignment.guardDenied === undefined &&
  isJuniorRun(assignment.leaseRole, assignment.leaseAgent) &&
  (assignment.kind ?? "code") === "code";

/**
 * Why a Jr Engineer's run failed, when it did: it errored, or it made no
 * change to an issue that needed one. A question or a wait isn't a failure.
 */
export const juniorFailure = (
  assignment: Pick<
    AssignmentRecord,
    | "leaseRole"
    | "leaseAgent"
    | "kind"
    | "source"
    | "cancelRequested"
    | "guardDenied"
  >,
  outcome: ResultRequest["outcome"],
): string | undefined =>
  isTakeoverEligible(assignment)
    ? juniorOutcomeFailure(assignment, outcome)
    : undefined;

/** The task's instructions, telling the Sr Engineer taking over what happened. */
export const takeoverInstructions = (instructions: string, why: string) =>
  [
    instructions,
    "",
    "## A Jr Engineer tried this first",
    "",
    `A Jr Engineer worked on this before you, and ${why}. You're the Sr Engineer taking it over: do the task as written, and check anything the Jr Engineer left behind rather than trusting it.`,
  ].join("\n");
