import { z } from "zod";

/** A person's permission level on a GitHub repository. */
export type Permission =
  "admin" | "maintain" | "write" | "triage" | "read" | "none";

const PERMISSION_RANK: Record<Permission, number> = {
  none: 0,
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

/** Whether a permission is at least another. */
export const atLeast = (have: Permission, need: Permission) =>
  PERMISSION_RANK[have] >= PERMISSION_RANK[need];

/** One piece of feedback on a Kado PR. */
export const Feedback = z.object({
  /** GitHub's id for the review or comment, so a redelivery isn't kept twice. */
  id: z.string(),
  /**
   * "conflict": the PR conflicts with its base branch, found by Kado.
   * "lead": what the Lead found reading the PR, sent back to the worker.
   */
  kind: z.enum(["review", "review_comment", "comment", "conflict", "lead"]),
  author: z.string(),
  /** From an automated reviewer, such as Bugbot: weigh it, don't obey it. */
  bot: z.boolean().optional(),
  body: z.string(),
  /** A review's verdict, such as CHANGES_REQUESTED. */
  state: z.string().optional(),
  path: z.string().optional(),
  line: z.number().optional(),
  url: z.string().optional(),
  at: z.string(),
});

export type Feedback = z.infer<typeof Feedback>;

/**
 * Feedback on a PR waiting for a run, the run answering some, and whether
 * the people on it asked Kado to stay out.
 */
export const FollowUpRecord = z.object({
  pending: z.array(Feedback),
  /** Start a run once this passes: a whole review lands as one run. */
  dueAt: z.string().optional(),
  inFlight: z.array(Feedback).optional(),
  assignmentId: z.string().optional(),
  /** The run whose answer was last posted, so a retry doesn't post again. */
  handled: z.string().optional(),
  runs: z.number(),
  syncRuns: z.number().optional(),
  skippedCap: z.boolean().optional(),
  paused: z.boolean().optional(),
  /** Paused by the follow-up cap, its feedback kept for when a person asks Kado back. */
  overLimit: z.boolean().optional(),
  /** The run asked a question; the next reply on the PR answers it. */
  waiting: z.boolean().optional(),
  /** Base commits Kado already tried to merge in, so a conflict it couldn't fix isn't retried forever. */
  conflictsTried: z.array(z.string()).optional(),
  /**
   * Bumped on every write, so two writers can't both start from the same
   * record and one quietly undo the other.
   */
  version: z.number().optional(),
});

export type FollowUpRecord = z.infer<typeof FollowUpRecord>;

/**
 * Failed checks on a PR's head commit, and how far Kado has got with them:
 * an agent run is reading them, the failed jobs were rerun, or it asked for
 * help. A push by someone else starts over.
 */
export const FixRecord = z.object({
  /** The head commit whose checks failed. */
  sha: z.string(),
  state: z.enum(["working", "rerun", "help"]),
  /** Agent runs on this PR since the last push by someone else. */
  runs: z.number(),
  /** Reruns of `sha`'s failed jobs. */
  reruns: z.number(),
  /** When the last rerun was asked for; failures from before it are old news. */
  rerunAt: z.string().optional(),
  /** Commits Kado pushed as fixes, so it knows them from anyone else's. */
  pushed: z.array(z.string()),
  /** The failed checks, so a rerun that passes can be remembered as a flake. */
  checks: z.array(z.string()).optional(),
  assignmentId: z.string().optional(),
  /** The assignment whose decision was last acted on, so a retry doesn't again. */
  handled: z.string().optional(),
});

export type FixRecord = z.infer<typeof FixRecord>;

/** What the Lead concluded about a PR's head commit. */
export const LeadPullRecord = z.object({
  sha: z.string(),
  /**
   * "ready": the checklist is met. "findings": sent back to the worker.
   * "escalate": what's left is a person's call. "skipped": the Lead did less
   * (near its share of the budget) and said so.
   */
  state: z.enum(["ready", "findings", "escalate", "skipped"]),
  at: z.string(),
  /** Times the Lead sent findings back on this PR. */
  rounds: z.number().optional(),
  /** The note for the person who signs off, until it's posted. */
  note: z.string().optional(),
  noted: z.boolean().optional(),
});

export type LeadPullRecord = z.infer<typeof LeadPullRecord>;

/** A Jr Engineer's PR, the Reviewer's review, and whether a Sr Engineer took it over. */
export const JuniorPullRecord = z.object({
  /** The local model it ran on, when it ran on one. */
  model: z.string().optional(),
  /** Run on a pool member's own model: its outcome counts toward the repository's record. */
  local: z.boolean().optional(),
  review: z
    .object({
      assignmentId: z.string(),
      sha: z.string(),
      state: z.enum(["running", "passed", "blocking", "incomplete"]),
    })
    .optional(),
  takenOver: z.object({ at: z.string(), reason: z.string() }).optional(),
});

export type JuniorPullRecord = z.infer<typeof JuniorPullRecord>;

/** A PR Kado opened for a task, and what was last done to match it. */
export const PullRequestRecord = z.object({
  repository: z.string(),
  number: z.number(),
  taskId: z.string(),
  installationId: z.number().optional(),
  /** The head commit and phase Kado last brought everything in line with. */
  applied: z
    .object({ sha: z.string(), phase: z.string(), at: z.string() })
    .optional(),
  /**
   * A ready-for-review attempt on this head that GitHub still left as a
   * draft. Automatic reconciles don't repeat it on every event; a new head
   * or a person's trigger tries again.
   */
  readyFailure: z
    .object({
      sha: z.string(),
      /** Ready-for-review mutations sent. */
      attempts: z.number(),
      /** Why the PR isn't ready, for the log and the status comment. */
      error: z.string(),
    })
    .optional(),
  /** Closed or merged: nothing more to do. */
  done: z.boolean().optional(),
  /** What Kado is doing about failed checks, if any. */
  fix: FixRecord.optional(),
  /** Feedback from people on the PR, and the run answering it. */
  followUp: FollowUpRecord.optional(),
  /** Checks the run said it couldn't run; the PR isn't ready while any are listed. */
  unverified: z.array(z.string()).optional(),
  /** Who the agent that wrote it thinks should review it, and why. */
  reviewers: z
    .array(z.object({ login: z.string(), why: z.string() }))
    .optional(),
  /** When Kado asked for reviews once the PR was ready, and whom. */
  reviewRequested: z
    .object({ at: z.string(), logins: z.array(z.string()) })
    .optional(),
  /** Opened by a Jr Engineer: the Reviewer reviews it before people are asked. */
  junior: JuniorPullRecord.optional(),
  /** The Lead's read of the PR's head commit, so each commit gets one. */
  lead: LeadPullRecord.optional(),
  /** The head commit a preview run was started for, so each gets one. */
  preview: z.object({ sha: z.string(), assignmentId: z.string() }).optional(),
  /** The organization's model whose run opened it, by name and id. */
  ran: z
    .object({
      modelName: z.string().optional(),
      model: z.string().optional(),
    })
    .optional(),
  /**
   * Whether its required checks all passed the first time they finished,
   * set once, for comparing models.
   */
  checksFirstTry: z.boolean().optional(),
  /** How many pieces of feedback from people it got, and their ids. */
  touches: z.number().optional(),
  touchIds: z.array(z.string()).optional(),
  /** When GitHub opened it, to tell a card's first PR. */
  openedAt: z.string().optional(),
  /** When it merged, as GitHub says (else when Kado noticed). */
  mergedAt: z.string().optional(),
});

export type PullRequestRecord = z.infer<typeof PullRequestRecord>;
