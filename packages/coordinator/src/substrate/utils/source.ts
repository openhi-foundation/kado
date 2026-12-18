import type { AssignmentKind, ModelSize, TaskSize } from "@kado/protocol";
import { tierOfSize } from "@kado/protocol";
import { TASK_SIZES } from "@kado/protocol";
import type { SourceRef } from "../types/common";
import type { ResolvedBoard } from "../types/boards";
import type { OwnerRecord } from "../types/org";

export interface PoolMatch {
  readonly poolId: string;
  readonly size: TaskSize;
}

/** A source's structured config, as typed fields. */
export const sourceConfig = (source: SourceRef) => ({
  checks: source.checks,
  branchTypes: source.branchTypes,
  failedChecks: source.failedChecks,
  allowed: source.allowed,
});

/**
 * Where the newest QA run of something is found: an issue or PR (by its
 * node id, as `github:<id>`) or a Slack thread it was asked for in. Kept
 * apart from the conversation's own pointer, so a QA run never takes a
 * thread or issue over from the work it's about.
 */
export const qaConversation = (conversation: string) => `qa:${conversation}`;

/**
 * The conversations a task is on: where it was asked for, and its GitHub
 * issue when it has one, so a reply in either reaches it. A QA run is
 * found from what it tests.
 */
export const conversationsOf = (source: SourceRef): Array<string> => {
  const c = source.context ?? {};
  const found = new Set<string>();

  if (c.conversation) {
    found.add(String(c.conversation));
  }

  if (c.issueNodeId) {
    found.add(`github:${String(c.issueNodeId)}`);
  }

  if (c.qaNodeId) {
    found.add(qaConversation(`github:${String(c.qaNodeId)}`));
  }

  return [...found];
};

const codeTierSize = (tier: ModelSize | undefined): TaskSize => {
  if (!tier) {
    return "medium";
  }

  const size = tierOfSize(tier);

  return size === "small" ? "small" : size === "large" ? "large" : "medium";
};

/**
 * How big a job is: conversation turns, check-ins and compactions are
 * small; a review or QA run is medium; code goes by the router's tier.
 */
export const taskSize = (
  kind: AssignmentKind | undefined,
  tier: ModelSize | undefined,
): TaskSize => {
  if (kind === "converse" || kind === "compact") {
    return "small";
  }

  if (kind === "review" || kind === "qa") {
    return "medium";
  }

  return codeTierSize(tier);
};

/**
 * The pool for a job of this size: the organization's pool for that size,
 * or the next larger one it has, or its default pool.
 */
export const poolForSize = (
  owner: Pick<OwnerRecord, "poolId" | "sizes">,
  size: TaskSize,
): PoolMatch => {
  const candidate = TASK_SIZES.slice(TASK_SIZES.indexOf(size)).find(
    (sizeOption) => Boolean(owner.sizes?.[sizeOption]),
  );

  const poolId = candidate ? owner.sizes?.[candidate] : undefined;

  if (candidate && poolId) {
    return { poolId, size: candidate };
  }

  return { poolId: owner.poolId, size };
};

const hasNonIssueFlag = (c: NonNullable<SourceRef["context"]>): boolean =>
  Boolean(c.followUp || c.pullNumber || c.review || c.qa);

/**
 * Kado's own work on an organization's issue, the kind a card follows:
 * not a follow-up, check fix or review on a PR, nor QA of merged work.
 */
export const issueWork = (
  owner: string,
  context: SourceRef["context"],
): boolean => {
  if (!context) {
    return false;
  }

  const matchesOwner =
    String(context.owner ?? "").toLowerCase() === owner.toLowerCase();

  return (
    matchesOwner &&
    context.issueNumber !== undefined &&
    !hasNonIssueFlag(context)
  );
};

/** What to call a followed board: its name, or "owner/number" without one. */
export const boardName = (record: { board: string; project?: ResolvedBoard }) =>
  record.project?.title ?? record.board;
