import { z } from "zod";
import { PlanRules, StoredPlanRules } from "./plans";
import { BoardWorkflow, StoredBoardWorkflow } from "./workflows";

/**
 * A project board Kado follows: how it moves cards there and the notes the
 * agent reads for every issue on it. One per board; an organization can have
 * several, and a board can hold issues from other organizations.
 */

/** "owner/number", the way GitHub numbers an organization's projects. */
export const BoardName = z
  .string()
  .regex(/^[\w.-]+\/[1-9]\d*$/, "expected owner/number, such as mercuryco/1");

/**
 * The points in Kado's work where a card can move. A state left out leaves
 * the card where it is. "testing" is for boards that test merged work
 * (UAT) before it's done: Kado's PR merged, and people close the issue
 * once it passes. "blocked" is where a card waits while Kado's work on it
 * needs a person (a question, a plan to approve, or a stop by the guard):
 * with it set, the card goes there with the blocked label, stops counting
 * toward the working column's limit, and comes back when the work resumes.
 */
export const BOARD_STATES = [
  "queued",
  "working",
  "review",
  "stuck",
  "testing",
  "blocked",
] as const;
export const BoardState = z.enum(BOARD_STATES);
export type BoardState = z.infer<typeof BoardState>;

const issuesObject = z.object({
  /** The iteration field to fill when Kado starts a card without one. */
  sprintField: z.string().min(1).default("Sprint"),
  sprint: z.enum(["current", "leave"]).default("leave"),
  /** Whether a ticket Kado writes or works on must carry labels. */
  labels: z.enum(["required", "optional"]).default("optional"),
  /**
   * Whether tickets need an issue type. Off unless a board asks; types
   * come from the ticket's organization, which may define none.
   */
  type: z.enum(["required", "optional"]).default("optional"),
});

const checkinObject = z.object({
  team: z.string().regex(/^[TE][A-Z0-9]+$/, "a Slack team id"),
  channel: z.string().regex(/^[CG][A-Z0-9]+$/, "a Slack channel id"),
  enabled: z.boolean().default(true),
});

/** Drops column keys that are not board states, for reads of stored rows. */
const dropUnknownStates = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(([k]) =>
          (BOARD_STATES as readonly string[]).includes(k),
        ),
      )
    : value;

const boardSettingsShape = <S extends boolean>(strict: S) => {
  const shape = {
    /** The single-select field the columns are options of. */
    field: z.string().min(1).default("Status"),
    columns: (strict
      ? z.partialRecord(BoardState, z.string().min(1))
      : z.preprocess(
          dropUnknownStates,
          z.partialRecord(BoardState, z.string().min(1)),
        )
    ).default({}),
    /**
     * Columns a card must be in for Kado to start. Assigned or mentioned
     * elsewhere, it waits and starts when the card reaches one. Left out,
     * Kado starts wherever the card is.
     */
    ready: z.array(z.string().min(1)).min(1).optional(),
    /**
     * The label a blocked card carries, "blocked" when left out; only used
     * with a blocked column.
     */
    blockedLabel: z.string().min(1).max(50).optional(),
    issues: (strict ? issuesObject.strict() : issuesObject.strip()).default({
      sprintField: "Sprint",
      sprint: "leave",
      labels: "optional",
      type: "optional",
    }),
    /**
     * How cards are worked here, in plain words, such as "Start a card only
     * from Icebox; Karen's bugs may start from anywhere." When set, a small
     * model applies them to decide whether to start or hold a card, inside
     * limits Kado always keeps. Left empty, the ready columns decide.
     */
    rules: z.string().max(4_000).default(""),
    /** When a card's plan needs a person's approval before Kado builds it. */
    plans: (strict ? PlanRules : StoredPlanRules).optional(),
    /**
     * The organization's workflow this board uses, and which of its steps
     * each column stands for. Left out, cards run the built-in software
     * delivery workflow, made from the settings above.
     */
    workflow: (strict ? BoardWorkflow : StoredBoardWorkflow).optional(),
    /** Markdown the agent reads with every issue on the board. */
    notes: z.string().max(20_000).default(""),
    /**
     * Where Kado checks in on the board during the organization's working
     * hours: a Slack channel. Left out, it doesn't.
     */
    checkin: (strict
      ? checkinObject.strict()
      : checkinObject.strip()
    ).optional(),
  };
  return strict ? z.object(shape).strict() : z.object(shape).strip();
};

export const BoardSettings = boardSettingsShape(true);
export type BoardSettings = z.infer<typeof BoardSettings>;

/**
 * BoardSettings as read back from storage: unknown or retired keys are
 * stripped, not rejected. Known keys are still validated and defaulted.
 * Writes use the strict BoardSettings.
 */
export const StoredBoardSettings = boardSettingsShape(false);
