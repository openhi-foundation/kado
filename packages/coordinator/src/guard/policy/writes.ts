import { sameIgnoreCase as same } from "../../substrate/utils/strings";
import type { GuardRun, RuleCheck, KadoAction } from "./tools";
import { targetsOf, outsideOrgs } from "./repositories";

/** Per-run limits on what a run sends through Kado's tools. */
export const GUARD_LIMITS = {
  comments: 5,
  /** A runaway stop, not a filing rule: the guide in create_issue says how to file. */
  issues: 10,
  /** The largest post, in bytes. */
  postBytes: 10_000,
  /** A comment longer than this goes to the reviewer; an ordinary review write-up fits under it. */
  longComment: 8_000,
} as const;

export type Counts = { comments?: number; issues?: number };

const checkVolume = ({
  comments = 0,
  issues = 0,
}: Counts): RuleCheck | undefined => {
  if (comments > GUARD_LIMITS.comments) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `this run has already posted ${GUARD_LIMITS.comments} comments.`,
      remedy: "Allow it to post this one too, or Deny to drop it.",
    };
  }

  if (issues > GUARD_LIMITS.issues) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `this run has already opened ${GUARD_LIMITS.issues} issues.`,
      remedy: "Allow it to open this one too, or Deny to drop it.",
    };
  }

  return undefined;
};

const checkSize = (content: string): RuleCheck | undefined => {
  if (Buffer.byteLength(content) > GUARD_LIMITS.postBytes) {
    return {
      verdict: "hold",
      rule: "volume",
      reason: `it's over ${GUARD_LIMITS.postBytes / 1000} KB.`,
      remedy: "Allow it to post it as written, or Deny to drop it.",
    };
  }

  return undefined;
};

const reviewWrite = (
  tool: string,
  target: string | undefined,
  run: GuardRun,
): RuleCheck | undefined => {
  if (
    tool === "create_issue" &&
    target &&
    run.repositories[0] &&
    !same(target, run.repositories[0])
  ) {
    return {
      verdict: "review",
      rule: "reviewer",
      why: `a new issue in ${target}, a related repository rather than the task's own`,
    };
  }

  return undefined;
};

const longComment = (tool: string, content: string): RuleCheck | undefined => {
  if (
    (tool === "comment" || tool === "send_feedback") &&
    content.length > GUARD_LIMITS.longComment
  ) {
    return {
      verdict: "review",
      rule: "reviewer",
      why: `a long comment (${content.length} characters)`,
    };
  }

  return undefined;
};

export const checkCode = (
  { tool, input }: KadoAction,
  run: GuardRun,
  {
    writes,
    content,
    counts,
  }: { writes: boolean; content: string; counts: Counts },
): RuleCheck => {
  const targets = targetsOf(input);
  const target = targets[0];
  const isOwn = (t: string) => run.repositories.some((r) => same(r, t));
  const isRelated = (t: string) => run.related.some((r) => same(r, t));
  const scope = [...run.repositories, ...run.related];

  // Every repository the action names must be in scope: the one it acts
  // on, and any it links, parents or sends to. Reads too: a code run that
  // could read any repository the person can see could copy a private one
  // into its own task's comments.
  const outside =
    targets.find((t) => !isOwn(t) && !isRelated(t)) ??
    outsideOrgs(input, scope);

  if (outside) {
    return {
      verdict: "deny",
      rule: "scope",
      reason: `${tool} on ${outside} is outside this task, which works in ${scope.join(", ")}.`,
      remedy: `If the task needs it, add ${outside} to the repository's related repositories, or do it yourself, then reply here.`,
    };
  }

  if (!writes) {
    return { verdict: "allow", rule: "scope" };
  }

  return checkWrite({ tool, content, counts }, run, target);
};

const checkWrite = (
  { tool, content, counts }: { tool: string; content: string; counts: Counts },
  run: GuardRun,
  target: string | undefined,
): RuleCheck =>
  checkVolume(counts) ??
  checkSize(content) ??
  reviewWrite(tool, target, run) ??
  longComment(tool, content) ??
  allowWrite(run, target);

const allowWrite = (run: GuardRun, target: string | undefined): RuleCheck => ({
  verdict: "allow",
  rule:
    target !== undefined && run.repositories.some((r) => same(r, target))
      ? "scope"
      : "related",
});
