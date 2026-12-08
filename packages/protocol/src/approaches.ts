import { z } from "zod";

/**
 * A development approach: a named set of worker instructions and how a card
 * opts in. Adding an approach is adding one definition to
 * `BUILT_IN_APPROACHES`; the worker only renders the instructions it is sent.
 */
export interface DevelopmentApproach {
  readonly name: string;
  readonly summary: string;
  /** Whether a card's text opts in to this approach without naming it. */
  readonly optsIn: (instructions: string) => boolean;
  /** What the worker is told on a card that uses it, as markdown. */
  readonly instructions: string;
}

/**
 * A card is goal-driven when its text states what success looks like: a line
 * that starts `Goal` or `Acceptance` (as a heading, bold, a list item, or with
 * a colon).
 */
const GOAL_LINE =
  /^\s*(?:[-*]\s+)?(?:#+\s*)?\**(?:goal|acceptance(?:\s+criteria)?)\**(?:\s*:|[ \t]*$)/im;

export const GOAL_DRIVEN: DevelopmentApproach = {
  name: "goal-driven",
  summary:
    "Carry a goal and observable acceptance criteria through the work, and report evidence for each.",
  optsIn: (instructions) => GOAL_LINE.test(instructions),
  instructions: [
    "## Goal-driven card",
    "",
    "This card states a goal and what success looks like. Work from it, not from your own idea of done:",
    "- Before you start, pull out of the card its goal, the context that matters, the constraints (what must not change), the observable acceptance criteria and the expected artifact (a change, a document, a brief). Number the criteria.",
    "- If the card says a plan or design needs approval first, end with `Plan for approval:` and the plan, and change nothing more, as you would on any card. Approval rules are unchanged.",
    "- If a criterion can't be observed or checked, or two readings of success would lead to different work, don't guess: end with `Question: <what is unclear>`. Your work so far is kept.",
    "- Do the work, then verify each criterion yourself by running the check or reading the artifact. A criterion counts as met only with evidence you saw: a command and its result, a spec name, a file and the passage that answers it.",
    "- Make the expected artifact, in the form the card names, and keep to its constraints.",
    "- In your final message, after the summary, give a `Criteria` list with one line per numbered criterion: `1. met | not met | not verified - <the evidence>`. Say plainly which are not met or not verified and why.",
    "- Then list `Unresolved decisions:` (choices you made on your own that a person may want to revisit, or open choices you left alone), or write `Unresolved decisions: none`.",
    "",
  ].join("\n"),
};

/** The approaches Kado ships. */
export const BUILT_IN_APPROACHES: ReadonlyArray<DevelopmentApproach> = [
  GOAL_DRIVEN,
];

/** The approach an organization uses when its settings don't say. */
export const DEFAULT_APPROACH = GOAL_DRIVEN.name;

/** An organization setting or card line that turns approaches off. */
export const NO_APPROACH = "none";

/** A name an organization's settings may give: a built-in approach or `none`. */
export const ApproachName = z
  .string()
  .refine(
    (name) =>
      name === NO_APPROACH || BUILT_IN_APPROACHES.some((a) => a.name === name),
    {
      message: `one of ${[NO_APPROACH, ...BUILT_IN_APPROACHES.map((a) => a.name)].join(", ")}`,
    },
  );

const APPROACH_LINE = /^\s*(?:[-*]\s+)?\**approach\s*:\**\s*([\w-]+)\s*$/im;

/** The approach a card names with a line like `Approach: test-driven`, lowercased. */
export const approachNamedBy = (instructions: string): string | undefined =>
  APPROACH_LINE.exec(instructions)?.[1].toLowerCase();

/**
 * The approach a card runs with. A card that names a built-in approach gets
 * it (`Approach: none` turns approaches off for the card). Otherwise the
 * organization's default (goal-driven unless it says) applies when the card
 * opts in to it. A card that names an unknown approach falls back to the
 * default, as if it hadn't named one.
 */
export const approachFor = (
  instructions: string,
  orgDefault: string = DEFAULT_APPROACH,
): DevelopmentApproach | undefined => {
  const named = approachNamedBy(instructions);
  if (named === NO_APPROACH) return undefined;
  const byName = BUILT_IN_APPROACHES.find((a) => a.name === named);
  if (byName) return byName;
  const standard = BUILT_IN_APPROACHES.find((a) => a.name === orgDefault);
  return standard?.optsIn(instructions) ? standard : undefined;
};
