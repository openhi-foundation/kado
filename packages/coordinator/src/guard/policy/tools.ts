import { scanOutbound } from "@kado/protocol";
import type { AssignmentKind } from "@kado/protocol";
import { hitRule } from "../log";
import { heldReason } from "./notices";
import { contentOf } from "./fields";
import type { Fields } from "./fields";

/** Kado's tools that act on GitHub; everything else only reads. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "comment",
  "create_issue",
  "update_issue",
  "move_card",
  "start_work",
  "request_review",
  "send_feedback",
]);

/** Destructive tools that must pause for human approval even in conversation runs. */
export const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  "merge",
  "merge_pr",
  "merge_pull_request",
  "close_pr",
  "close_pull_request",
  "draft_release",
]);

/** Kado's tools that post to Slack, which no code run may use. */
const SLACK_TOOLS = /^(post|send|reply)_(message|slack)|^slack_/;

/** What the guard knows about a run. */
export interface GuardRun {
  readonly kind: AssignmentKind;
  /**
   * The task's own repositories: its own first, then its workspace's
   * (which hold the related repositories checked out beside it).
   */
  readonly repositories: ReadonlyArray<string>;
  /** Repositories its settings list as related, not checked out. */
  readonly related: ReadonlyArray<string>;
}

/** One of Kado's tools as a run called it. */
export interface KadoAction {
  readonly tool: string;
  readonly input: Fields;
}

export type RuleCheck =
  | { readonly verdict: "allow"; readonly rule: string }
  | {
      readonly verdict: "deny" | "hold";
      readonly rule: string;
      readonly reason: string;
      readonly remedy: string;
    }
  | { readonly verdict: "review"; readonly rule: string; readonly why: string };

export type Decision = Exclude<RuleCheck, { verdict: "review" }>;

export const mediaTool = (tool: string) =>
  tool === "image" || tool === "figma_write";

export const describeAction = (tool: string, target?: string) =>
  `${tool.replaceAll("_", " ")}${target ? ` on ${target}` : ""}`;

export const outboundContent = (
  writes: boolean,
  { tool, input }: KadoAction,
) => (writes || mediaTool(tool) ? contentOf(input) : "");

export const countedTool = (run: GuardRun, tool: string) =>
  run.kind === "code" && (tool === "comment" || tool === "create_issue");

export const checkKind = (
  tool: string,
  run: GuardRun,
): Decision | undefined => {
  const coding = run.kind === "code";

  if (["review", "qa", "compact"].includes(run.kind)) {
    return {
      verdict: "deny",
      rule: "kind",
      reason: `A ${run.kind} run can't use Kado's tools; it reports, and Kado posts that.`,
      remedy: "Nothing to change. Reply here with how to go on.",
    };
  }

  if (coding && SLACK_TOOLS.test(tool)) {
    return {
      verdict: "deny",
      rule: "kind",
      reason: "A code run can't send Slack messages.",
      remedy: "Nothing to change: Kado posts the run's status itself.",
    };
  }

  return undefined;
};

export const checkContent = (
  tool: string,
  content: string,
): Decision | undefined => {
  if (content) {
    const hits = scanOutbound(content, { where: "prose" });

    // A decoy means something read a planted value and is sending it:
    // the run stops, it isn't only held.
    if (hits.some((h) => h.rule === "decoy")) {
      return {
        verdict: "deny",
        rule: "decoy",
        reason: `${describeAction(tool)} carries a decoy value Kado planted in a run, which nothing should ever use.`,
        remedy:
          "Check the issue, pages and logs the run read for planted instructions before replying here.",
      };
    }

    if (hits.length) {
      return {
        verdict: "hold",
        rule: hitRule(hits),
        reason: heldReason(hits),
        remedy: "Allow it to send it as written, or Deny to drop it.",
      };
    }
  }

  return undefined;
};

export const checkConversation = (tool: string): Decision => {
  if (DESTRUCTIVE_TOOLS.has(tool)) {
    return {
      verdict: "hold",
      rule: "destructive",
      reason: `${describeAction(tool)} is destructive and requires explicit approval.`,
      remedy: "Allow it to proceed, or Deny to cancel.",
    };
  }

  return { verdict: "allow", rule: "tool" };
};
