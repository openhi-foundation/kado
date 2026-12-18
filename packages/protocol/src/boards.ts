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

const replenishFields = {
  /** Target number of cards to keep in the board's first ready column. */
  targetReadyCount: z.int().min(1).max(100),
  /** Source column name(s) to pull backlog cards from, in priority order. */
  from: z.array(z.string().min(1)).min(1).max(20),
  /** "auto" moves cards directly; "propose" surfaces a batch promotion without moving. */
  mode: z.enum(["auto", "propose"]).default("propose"),
  /** Optional cap on cards moved or proposed in a single sweep. */
  maxPerSweep: z.int().min(1).max(50).optional(),
};

export const ReplenishPolicy = z.strictObject(replenishFields);

/** ReplenishPolicy as read back from storage: unknown keys are stripped. */
export const StoredReplenishPolicy = z.object(replenishFields).strip();

export type ReplenishPolicy = z.infer<typeof ReplenishPolicy>;

const baseCiFields = {
  /** Whether Lead sweeps auto-file fix cards when base-branch CI blocks open PRs. */
  enabled: z.boolean().default(false),
  /** Minimum distinct open PRs failing the same default-branch check before filing. */
  minBlockedPulls: z.int().min(2).max(50).default(2),
  /** Maximum distinct open-PR head SHAs whose check runs are queried per repository sweep. */
  maxOpenPullShas: z.int().min(1).max(100).default(20),
  /** Maximum new base-CI fix cards opened per sweep. */
  maxCardsPerSweep: z.int().min(1).max(10).default(1),
};

export const BaseCiPolicy = z.strictObject(baseCiFields);

/** BaseCiPolicy as read back from storage: unknown keys are stripped. */
export const StoredBaseCiPolicy = z.object(baseCiFields).strip();

export type BaseCiPolicy = z.infer<typeof BaseCiPolicy>;

/** Drops column keys that are not board states, for reads of stored rows. */
const StoredColumns = z
  .record(z.string(), z.unknown())
  .transform((value) =>
    Object.fromEntries(
      Object.entries(value).filter(([k]) =>
        (BOARD_STATES as readonly string[]).includes(k),
      ),
    ),
  )
  .pipe(z.partialRecord(BoardState, z.string().min(1)));

const boardSettingsShape = <S extends boolean>(strict: S) => {
  const shape = {
    /** The single-select field the columns are options of. */
    field: z.string().min(1).default("Status"),
    columns: (strict
      ? z.partialRecord(BoardState, z.string().min(1))
      : StoredColumns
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
    /**
     * Opt-in backlog-to-ready replenishment policy: keeps the board's first
     * ready column fed from backlog columns when WIP slots are idle. Left out, off.
     */
    replenish: (strict ? ReplenishPolicy : StoredReplenishPolicy).optional(),
    /**
     * Opt-in base-branch CI breakage auto-filing policy: opens a fix card when
     * open PRs fail a check that is also failing on the default branch. Left out, off.
     */
    baseCi: (strict ? BaseCiPolicy : StoredBaseCiPolicy).optional(),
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
