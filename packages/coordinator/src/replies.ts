import type { TaskRecord } from "./coordinator";

/**
 * Replies on the surface a task was asked for on, for code that follows the
 * work afterwards (PR checks, fix runs) but doesn't know where it came from.
 * Each method returns false when the task isn't this surface's.
 */
export interface TaskReplies {
  /** Replace the first line of the task's status reply. */
  setStatusLine(task: TaskRecord, line: string): Promise<boolean>;
  /** Ask the person who started the task for a hand, where they asked. */
  askForHelp(task: TaskRecord, text: string): Promise<boolean>;
}
