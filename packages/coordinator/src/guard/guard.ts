import type { GuardDenial } from "@kado/protocol";
import type { AssignmentRecord } from "../substrate/types/assignment";
import type { Guard as GuardModule } from "./module";
import type { HeldActions } from "./held";
import type { ModelFor } from "../models/metered";
import {
  checkKind,
  mediaTool,
  describeAction,
  outboundContent,
  countedTool,
  checkContent,
  checkConversation,
  WRITE_TOOLS,
} from "./policy/tools";
import type { GuardRun, KadoAction, RuleCheck, Decision } from "./policy/tools";
import { checkCode } from "./policy/writes";
import type { Counts } from "./policy/writes";
import { contentOf } from "./policy/fields";
import { runRepositories, targetOf } from "./policy/repositories";
import { whereOf } from "./policy/destination";
import { recordDecision, reviewTool } from "./policy/decisions";

export { WRITE_TOOLS, contentOf, targetOf, whereOf };

export type { GuardRun, KadoAction, RuleCheck };

export { DESTRUCTIVE_TOOLS } from "./policy/tools";

export { GUARD_LIMITS } from "./policy/writes";

export { REF_FIELDS, targetsOf } from "./policy/repositories";
/**
 * The coordinator's half of Kado's guard: one check before any of Kado's
 * own tools acts for a run (comment, create_issue, update_issue,
 * move_card, start_work, request_review, send_feedback). The agent can't
 * skip it, because the coordinator makes the call. Rules first: kind,
 * the secret scan, scope, volume. What passes them but leaves the task
 * goes to the reviewer model; what's left goes to a person.
 */

/**
 * The rules, in order: kind, the secret scan, scope, volume. Certain and
 * cheap; `counts` are the run's totals including this action.
 */
export const checkKadoAction = (
  action: KadoAction,
  run: GuardRun,
  counts: Counts = {},
): RuleCheck => {
  const { tool } = action;
  const denied = checkKind(tool, run);

  if (denied) {
    return denied;
  }

  const writes = WRITE_TOOLS.has(tool);
  const content = outboundContent(writes, action);

  return (
    checkContent(tool, content) ??
    (run.kind === "code"
      ? checkCode(action, run, { writes, content, counts })
      : checkConversation(tool))
  );
};

/** What the guard said, for the caller to act on. */
export type GuardOutcome =
  | { readonly verdict: "allow" }
  | { readonly verdict: "deny" | "hold"; readonly told: string };

/** The guard on Kado's tools, with its counters, reviewer and held actions. */
export class Guard {
  public constructor(
    private readonly coordinator: {
      readonly guard: Pick<
        GuardModule,
        "runGuardInfo" | "countGuarded" | "recordGuardEvent" | "denyRun"
      >;
    },
    private readonly held: Pick<HeldActions, "hold">,
    /** The small model, from the org's router setting or Haiku. */
    private readonly reviewer: ModelFor = async () => undefined,
  ) {}

  /** The run as the guard sees it. */
  public async runOf(assignment: AssignmentRecord): Promise<GuardRun> {
    const info = await this.coordinator.guard
      .runGuardInfo(assignment)
      .catch(() => undefined);

    return {
      kind: assignment.kind ?? "code",
      repositories: runRepositories(assignment),
      related: info?.related ?? [],
    };
  }

  private async rules(
    action: KadoAction,
    run: GuardRun,
    assignment: AssignmentRecord,
  ): Promise<RuleCheck> {
    const check = checkKadoAction(action, run);

    if (check.verdict === "deny" || check.verdict === "hold") {
      return check;
    }

    // Count what's about to be sent, then check the limits on the totals.
    if (countedTool(run, action.tool)) {
      const counts = await this.coordinator.guard.countGuarded(
        assignment.assignmentId,
        action.tool === "comment" ? { comments: 1 } : { issues: 1 },
      );

      return checkKadoAction(action, run, counts);
    }

    return check;
  }

  /** Check one of Kado's tools before it acts for `assignment`'s run. */
  public async check(
    action: KadoAction,
    assignment: AssignmentRecord,
  ): Promise<GuardOutcome> {
    const run = await this.runOf(assignment);

    const initial = await this.rules(action, run, assignment);

    const check = await reviewTool({ action, assignment }, initial, (options) =>
      this.reviewer(options),
    );

    const target = targetOf(action.input) ?? "";

    await recordDecision(
      this.coordinator.guard,
      { action, assignment, target },
      check,
    );

    if (check.verdict === "allow") {
      return { verdict: "allow" };
    }

    return this.stopOrHold(action, assignment, { target, check });
  }

  private async stopOrHold(
    action: KadoAction,
    assignment: AssignmentRecord,
    {
      target,
      check,
    }: { target: string; check: Extract<Decision, { reason: string }> },
  ): Promise<GuardOutcome> {
    if (check.verdict === "deny") {
      const denial: GuardDenial = {
        verdict: "deny",
        rule: check.rule,
        reason: check.reason,
        remedy: check.remedy,
        action: { tool: action.tool, target },
      };

      // The run stops on its worker's next heartbeat.
      await this.coordinator.guard.denyRun(assignment.assignmentId, denial);

      return {
        verdict: "deny",
        told: `Refused: ${check.reason} The run stops here and a person is told; don't try another way.`,
      };
    }

    if (mediaTool(action.tool)) {
      // A held call is stored and replayed on Allow; a source picture would
      // outgrow the record, so the call is refused for good.
      return {
        verdict: "deny",
        told: `Refused: ${check.reason} ${action.tool === "image" ? "Image" : "Figma"} calls can't wait for approval; change what you send in a new call, or carry on without it.`,
      };
    }

    const what = describeAction(action.tool, target);
    const where = whereOf(assignment);

    const { told } = await this.held.hold({
      assignmentId: assignment.assignmentId,
      rule: check.rule,
      reason: check.reason,
      what,
      ...(where && { where }),
      send: { kind: "tool", tool: action.tool, input: action.input },
    });

    return { verdict: "hold", told };
  }
}
