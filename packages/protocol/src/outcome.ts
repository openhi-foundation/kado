import { z } from "zod";
import type { AssignmentState } from "./lifecycle";

/**
 * What an attempt produced, as reported by the worker. The coordinator maps it
 * to an assignment state; it never infers success from a heartbeat.
 */
export const OUTCOME_KINDS = [
  "changes",
  "no_changes",
  /** Only sent by older workers, which ran validation commands. */
  "validation_failed",
  "agent_failed",
  "needs_permission",
  "refused",
  "canceled",
  /**
   * The agent asked a question and nobody answered while the machine waited;
   * its work is saved, and the answer continues it.
   */
  "needs_input",
] as const;

export const OutcomeKind = z.enum(OUTCOME_KINDS);
export type OutcomeKind = z.infer<typeof OutcomeKind>;

export const Outcome = z.object({
  kind: OutcomeKind,
  // A review's final message carries the whole review, inline comments
  // and all; everything else stays short.
  summary: z.string().max(60_000),
  /** The PR title the agent chose, following the repository's rules. */
  title: z.string().min(1).max(200).optional(),
  /** The PR description the agent wrote, whole (GitHub's limit). */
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
 * Map a reported outcome to the assignment's terminal state. Older workers
 * also send the results of validation commands; those are ignored, since the
 * agent checks its own work and the repository's CI runs on the PR.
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
    case "validation_failed":
      return done("failed", "validation failed");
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
