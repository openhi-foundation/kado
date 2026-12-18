import { z } from "zod";
import { Artifact } from "./artifacts";
import type { AssignmentState } from "./lifecycle";

/**
 * What an attempt produced, as reported by the worker. The coordinator maps it
 * to an assignment state; it never infers success from a heartbeat. Work may
 * produce a change to a repository, an artifact such as a document or report,
 * or nothing at all.
 */
export const OUTCOME_KINDS = [
  "changes",
  "no_changes",
  "agent_failed",
  "needs_permission",
  "refused",
  "canceled",
  /**
   * The agent asked a question and nobody answered while the machine waited;
   * its work is saved, and the answer continues it.
   */
  "needs_input",
  /**
   * The run produced an artifact, such as a document or report, rather than
   * a change to a repository.
   */
  "artifact",
] as const;

export const OutcomeKind = z.enum(OUTCOME_KINDS);
export type OutcomeKind = z.infer<typeof OutcomeKind>;

export const Outcome = z.object({
  kind: OutcomeKind,
  // A review's final message carries the whole review, inline comments
  // and all; everything else stays short.
  summary: z.string().max(60_000),
  /**
   * The artifact the run produced, when its result is a document, report
   * or other non-code output. A coding run reports its commits instead.
   */
  artifact: Artifact.optional(),
  /** The result's title: a PR title for coding work, an artifact title otherwise. */
  title: z.string().min(1).max(200).optional(),
  /** The result's description: a PR body for coding work. */
  description: z.string().min(1).max(65_536).optional(),
  /** The agent wrote a PR description over the limit; it was dropped. */
  descriptionTooLong: z.boolean().optional(),
});
export type Outcome = z.infer<typeof Outcome>;

export interface Classification {
  readonly state: AssignmentState;
  readonly reason: string;
}

/**
 * Map a reported outcome to the assignment's terminal state.
 */
export const classifyOutcome = (outcome: Outcome): Classification => {
  const done = (state: AssignmentState, reason: string): Classification => ({
    state,
    reason,
  });

  switch (outcome.kind) {
    case "changes":
      return done("succeeded", "changes produced");
    case "no_changes":
      return done("succeeded", "no changes needed");
    case "artifact":
      return done("succeeded", "artifact produced");
    case "agent_failed":
      return done("failed", "agent failed");
    case "needs_permission":
      return done("failed", "permission needed");
    case "refused":
      return done("failed", "agent refused the assignment");
    case "canceled":
      return done("canceled", "canceled");
    case "needs_input":
      return done("succeeded", "waiting for an answer");
  }
};
