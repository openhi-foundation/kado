import type {
  TaskRecord,
  UrgentRecord,
  WaitingRecord,
} from "../../substrate/types/task";
import {
  markWaitLanded as recordWaitLanded,
  noteBlocked as saveBlocked,
  noteUrgent as saveUrgent,
  setTaskWaiting as updateTaskWaiting,
} from "../domains/waits/tasks";
import {
  listBlockedTasks as fetchBlockedTasks,
  listStalledTasks as fetchStalledTasks,
  listTasks as fetchTasks,
} from "../domains/waits/lists";
import { settlePartialResume as applyPartialResume } from "../domains/waits/resume";
import { answer as answerWaitingTask } from "../domains/waits/answer";
import type { FacadeMethods } from "./groups/receiver";

export const waitMethods = {
  /** Note that a task is waiting on an answer, or that it no longer is. */
  setTaskWaiting(taskId: string, waiting: WaitingRecord | null): Promise<void> {
    return updateTaskWaiting(this.ctx, taskId, waiting);
  },

  /** Note when a task's card was blocked on a person, or that it no longer is. */
  noteBlocked(taskId: string, at: string | undefined): Promise<void> {
    return saveBlocked(this.ctx, taskId, at);
  },

  /** Every task, for sweeps that look at where each one stands. */
  listTasks(): Promise<Array<TaskRecord>> {
    return fetchTasks(this.ctx);
  },

  /** Tasks whose cards wait blocked on a person. */
  listBlockedTasks(): Promise<Array<TaskRecord>> {
    return fetchBlockedTasks(this.ctx);
  },

  /** Note that a task is an urgent check-in item, or that it no longer is. */
  noteUrgent(taskId: string, urgent: UrgentRecord | undefined): Promise<void> {
    return saveUrgent(this.ctx, taskId, urgent);
  },

  /** Tasks that wait on an answer or are urgent: what a sweep looks at. */
  listStalledTasks(): Promise<Array<TaskRecord>> {
    return fetchStalledTasks(this.ctx);
  },

  /** What a task waits on has all landed; it only needs room now. */
  markWaitLanded(taskId: string, assignmentId: string): Promise<void> {
    return recordWaitLanded(this.ctx, taskId, assignmentId);
  },

  /**
   * A person answered the question a task is waiting on. A worker still
   * holding the run gets it on its next heartbeat; otherwise the saved work
   * continues as a new assignment. Returns which, or undefined when the task
   * isn't waiting.
   */
  answer(
    taskId: string,
    text: string,
    /** Who answered, so the finished run can reply to them. */
    by?: string,
  ): Promise<"live" | "resumed" | undefined> {
    return answerWaitingTask(
      {
        ...this.ctx,
        changeFollowUp: (repository, number, change) =>
          this.changeFollowUp(repository, number, change),
      },
      { taskId, text, by },
    );
  },

  /**
   * A resume that stopped partway (the resumed run is queued, but the PR
   * still points at the run that asked, or the wait is still set) is
   * finished here. Called before handling an answer and by the stale-run
   * backstop, so it heals with or without another reply. Returns whether
   * it found one to finish.
   */
  settlePartialResume(taskId: string): Promise<boolean> {
    return applyPartialResume(
      {
        ...this.ctx,
        changeFollowUp: (repository, number, change) =>
          this.changeFollowUp(repository, number, change),
      },
      taskId,
    );
  },
} satisfies FacadeMethods;
