import { z } from "zod";

/**
 * When a card's plan needs a person's approval before Kado builds it. Any
 * one of these matching is enough; each is compared without regard to case.
 * Board rules in plain words can ask for the same, such as "cards labelled
 * security need an approved plan".
 */
const planRulesObject = z.object({
  /** Labels on the issue. */
  labels: z.array(z.string().min(1)).optional(),
  /** The card's column on its board. */
  columns: z.array(z.string().min(1)).optional(),
  /** The issue's type, from its organization's issue types. */
  types: z.array(z.string().min(1)).optional(),
  /** Sizes, read from a `size:<x>` (or `size/<x>`) label on the issue. */
  sizes: z.array(z.string().min(1)).optional(),
});
export const PlanRules = planRulesObject.strict();
/** PlanRules as read back from storage: unknown keys are stripped. */
export const StoredPlanRules = planRulesObject.strip();
export type PlanRules = z.infer<typeof PlanRules>;

/** What a rule is compared with. */
export interface PlanCard {
  readonly labels: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<string>;
  readonly type?: string;
}

/** Whether any of the rules asks for approval of this card's plan. */
export const needsPlan = (
  rules: ReadonlyArray<PlanRules | undefined>,
  card: PlanCard,
): boolean => {
  const low = (list: ReadonlyArray<string>) => list.map((s) => s.toLowerCase());
  const labels = low(card.labels);
  const columns = low(card.columns);
  const sizes = labels
    .map((l) => /^size\s*[:/]\s*(.+)$/.exec(l)?.[1].trim())
    .filter((s): s is string => Boolean(s));
  const type = card.type?.toLowerCase();
  return rules.some((r) => {
    if (!r) return false;
    return (
      low(r.labels ?? []).some((l) => labels.includes(l)) ||
      low(r.columns ?? []).some((c) => columns.includes(c)) ||
      (type !== undefined && low(r.types ?? []).includes(type)) ||
      low(r.sizes ?? []).some((s) => sizes.includes(s))
    );
  });
};

/** Heads the part of a task's instructions that asks for a plan first. */
export const PLAN_MARKER = "## Plan approval required";

/** What the agent is told when its card needs an approved plan. */
export const PLAN_INSTRUCTIONS = [
  PLAN_MARKER,
  "",
  "A person must approve your plan before you change anything. Read the code as much as you need, but do not edit files or run anything that changes state. Write a plan covering what changes, where, how it will be tested, and the risks. Then end your final message with a section that starts with a line `Plan for approval:` followed by the plan, and nothing after it. Kado posts it, and when it's approved you continue in this same session to build it. If you're told the plan needs changes, revise it and end with a new `Plan for approval:` section.",
].join("\n");

/** Whether instructions ask for an approved plan that hasn't been approved. */
export const planPending = (a: {
  readonly instructions: string;
  readonly planApproved?: boolean;
}): boolean => a.instructions.includes(PLAN_MARKER) && !a.planApproved;

const APPROVAL =
  /^\W*(approved?|lgtm|looks good( to me)?|go ahead|ship it|yes,? approved?)\W*$/i;

/** Whether a reply approves the plan, rather than commenting on it. */
export const approvesPlan = (reply: string): boolean =>
  APPROVAL.test(reply.trim());

const PICK_LEAD =
  /^\W*(?:(?:i\s+)?(?:would\s+)?(?:pick|choose|prefer|want|like|go\s+with|let'?s\s+(?:go\s+with|do))\s+)?(?:the\s+)?(option\s+)?([a-c1-3])\b/i;
const ANOTHER_OPTION =
  /\boption\s+[a-c1-3]\b|\b(?:and|or|vs\.?|versus)\s+[a-c1-3]\b|&\s*[a-c1-3]\b/i;

// Words that make what follows the option feedback on it, not a pick.
const FEEDBACK =
  /\b(?:no|not|too|but|instead|maybe|or|off|again|wrong|bad|busy|redo|change|fix|revise|try)\b|n't|[?/]/i;

/**
 * The option a reply picks, "A" to "C" (or 1 to 3 as such). Only when the
 * reply leads with it: "not option A" isn't a pick, and a reply naming two
 * options is feedback.
 */
export const pickedOption = (reply: string): string | undefined => {
  const text = reply.trim();
  const lead = PICK_LEAD.exec(text);
  if (!lead) return undefined;
  const rest = text.slice(lead[0].length);
  // A bare letter is the whole reply; "option A" may carry a reason.
  if (!lead[1] && /\w/.test(rest)) return undefined;
  if (ANOTHER_OPTION.test(rest) || FEEDBACK.test(rest)) return undefined;
  const label = lead[2].toUpperCase();
  return /[1-3]/.test(label) ? String.fromCharCode(64 + Number(label)) : label;
};

/** What the agent is told, in its session, when a plan is approved. */
export const APPROVED_PROMPT =
  "Your plan is approved. Build it now as planned, check your work, and finish as usual.";

/** What the agent is told when the reply is feedback on its plan. */
export const planFeedbackPrompt = (feedback: string) =>
  `Feedback on your plan from a person:\n\n${feedback}\n\nRevise the plan to address it, and end your final message with a new \`Plan for approval:\` section. Don't change anything yet.`;

/** How a plan is posted for a person to read. */
export const planAsk = (plan: string) =>
  `Here's my plan. I won't change anything until it's approved.\n\n${plan}`;

/**
 * What a Designer is told when its ticket has no design: make options,
 * show them on the issue, and wait for a pick. It heads with the plan
 * marker, so it waits on the same approval as a board's plan rules.
 */
export const DESIGN_MARKER = "Design options:";
export const DESIGN_OPTIONS_INSTRUCTIONS = [
  PLAN_MARKER,
  "",
  DESIGN_MARKER,
  "This ticket has no design, so a person picks one before you build. Don't build yet. Make two or three options: pictures for a visual direction (`kado-assistant image`, which saves them in `kado-images/` and gives each a link), and screenshots of quick HTML mockups for layouts. Then end your final message with a section that starts with a line `Plan for approval:` listing each option as a heading (Option A, Option B, ...) with one line on it and its image embedded as `![Option A](link)`, and nothing after it. Kado posts it on the issue. The person replies with the option they pick (or \"approved\" for your first), and you continue in this same session to build that one. If you're told what to change, revise the options and end with a new `Plan for approval:` section.",
].join("\n");

/**
 * Whether a reply settles a plan waiting for approval, and what the agent is
 * told if it does. Design options are settled by naming one; any other
 * plan by approving it.
 */
export const planDecision = (
  a: { readonly instructions: string },
  reply: string,
): { approved: true; told: string } | { approved: false } => {
  if (a.instructions.includes(DESIGN_MARKER)) {
    const option = pickedOption(reply);
    if (!option && approvesPlan(reply)) {
      return {
        approved: true,
        told: "Your first option, Option A, is approved. Build Option A now, check your work, and finish as usual.",
      };
    }
    if (option) {
      return {
        approved: true,
        told: `Option ${option} is picked${approvesPlan(reply) ? "" : `: ${reply.trim().slice(0, 500)}`}. Build option ${option} now, check your work, and finish as usual.`,
      };
    }
  }
  return approvesPlan(reply)
    ? { approved: true, told: APPROVED_PROMPT }
    : { approved: false };
};

/** Whether the plan waiting is a set of design options to pick from. */
export const designPending = (a: { readonly instructions: string }): boolean =>
  a.instructions.includes(DESIGN_MARKER);
