import { StoredBoardSettings } from "@kado/protocol";
import { z } from "zod";
import { CreateTaskInput } from "./task";

/** What `board set` found on GitHub: ids the moves need. */
export const ResolvedBoard = z.object({
  projectId: z.string(),
  /** The board's name, as people call it. */
  title: z.string().optional(),
  fieldId: z.string(),
  /** Column name to option id, for the columns the settings name. */
  options: z.record(z.string(), z.string()),
  sprintFieldId: z.string().optional(),
});

export type ResolvedBoard = z.infer<typeof ResolvedBoard>;

export const BoardRecord = z.object({
  board: z.string(),
  settings: StoredBoardSettings.prefault({}),
  project: ResolvedBoard,
  updatedAt: z.string(),
});

export type BoardRecord = z.infer<typeof BoardRecord>;

/**
 * Why work waits: its card's column, a board Kado can't read, no room, the
 * board's rules, or a card just assigned that isn't on its board yet
 * (people often assign first and place the card a moment later).
 */
export const HoldReason = z.enum([
  "column",
  "unverified",
  "full",
  "rules",
  "settling",
]);

export type HoldReason = z.infer<typeof HoldReason>;

export const HoldRecord = z.object({
  contentId: z.string(),
  /** The task to create once the card is ready. */
  task: CreateTaskInput,
  /** An assignment is released only while the issue stays assigned. */
  trigger: z.enum(["assigned", "mentioned"]),
  /** The comment that says why Kado is waiting, edited when that changes. */
  commentId: z.string().optional(),
  /**
   * Waiting on the card's column, a board Kado couldn't read, room in the
   * working column, or the board's rules.
   */
  reason: HoldReason.optional(),
  /** The comment's text, so it's only edited when it would change. */
  body: z.string().optional(),
  /** How many times the hold has been looked at again. */
  checks: z.number().optional(),
  /** When it was first held, so the longest waiting starts first. */
  since: z.string().optional(),
  /** When the scheduled backstop looks at it next. */
  nextCheckAt: z.string().optional(),
  updatedAt: z.string(),
});

export type HoldRecord = z.infer<typeof HoldRecord>;

export const BoardItemRecord = z.object({
  contentId: z.string(),
  board: z.string(),
  itemId: z.string(),
  /**
   * The card's column as last seen in a webhook. GitHub hides a card's field
   * values from an installation that can't read its issue (one in another
   * organization), so this is what the gate falls back on.
   */
  column: z.string().nullish(),
  /** When the column last changed; a field edit that leaves it alone doesn't move this. */
  columnChangedAt: z.string().optional(),
  updatedAt: z.string(),
});

export type BoardItemRecord = z.infer<typeof BoardItemRecord>;
