import { orgOf } from "../../budget";
import { CoordinatorError } from "../../errors";
import { REVIEW_WINDOW, reviewAction } from "../reviewer";
import type { ModelFor } from "../../models/metered";
import type { Guard } from "../module";
import type { GuardReview } from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import { ownerOf, securityLog } from "../log";
import { WRITE_TOOLS } from "./tools";
import type { Decision, KadoAction, RuleCheck } from "./tools";

const reviewDecision = (review: GuardReview, why: string): Decision =>
  review.verdict === "allow"
    ? { verdict: "allow", rule: "reviewer" }
    : {
        verdict: review.verdict === "deny" ? "deny" : "hold",
        rule: "reviewer",
        reason: `Kado's reviewer ${review.verdict === "deny" ? "refused" : "wants a person to decide on"} ${why}: ${review.reason}`,
        remedy:
          review.verdict === "deny"
            ? "If it's part of the task, reply here saying so and the run carries on."
            : "Allow it to send it, or Deny to drop it.",
      };

const logDecision = (
  action: KadoAction,
  assignment: AssignmentRecord,
  check: Decision,
) => {
  // One line per decision on what leaves; holds are logged where
  // they're kept.
  if (check.verdict !== "hold") {
    const owner = ownerOf(assignment.repository);

    const line = {
      rule: check.rule,
      tool: action.tool,
      assignmentId: assignment.assignmentId,
      ...(owner && { owner }),
    };

    securityLog({ msg: "kado.guard", decision: check.verdict, ...line });

    if (check.rule === "decoy") {
      securityLog({ msg: "kado.decoy_hit", ...line });
    }
  }
};

type ActionContext = { action: KadoAction; assignment: AssignmentRecord };

export const reviewTool = async (
  { action, assignment }: ActionContext,
  check: RuleCheck,
  reviewer: ModelFor,
): Promise<Decision> => {
  const input = JSON.stringify(action.input);

  if (check.verdict !== "review") {
    return check;
  }

  if (input.length > REVIEW_WINDOW) {
    // Too long for the reviewer to read whole: a person decides.
    return {
      verdict: "hold",
      rule: "reviewer-window",
      reason: `it's ${check.why}, too long for Kado's reviewer to read whole (over ${REVIEW_WINDOW.toLocaleString("en-US")} characters).`,
      remedy: "Allow it to send it, or Deny to drop it.",
    };
  }

  const review = await reviewAction(
    await reviewer({
      org: orgOf(assignment.repository),
      purpose: "guard_review",
    }).catch((error: unknown) => {
      if (error instanceof CoordinatorError) {
        throw error;
      }

      return undefined;
    }),
    {
      request: assignment.instructions,
      tool: action.tool,
      input,
      why: check.why,
    },
  );

  return reviewDecision(review, check.why);
};

export const recordDecision = async (
  guard: Pick<Guard, "recordGuardEvent">,
  { action, assignment, target }: ActionContext & { target: string },
  check: Decision,
) => {
  // Every decision on what leaves goes in the run's events; reads that
  // pass aren't worth a record each.
  if (WRITE_TOOLS.has(action.tool) || check.verdict !== "allow") {
    const event = {
      tool: action.tool,
      target,
      verdict: check.verdict,
      rule: check.rule,
    };

    await guard
      .recordGuardEvent(
        assignment.assignmentId,
        "reason" in check ? { ...event, reason: check.reason } : event,
      )
      .catch(() => undefined);
    logDecision(action, assignment, check);
  }
};
