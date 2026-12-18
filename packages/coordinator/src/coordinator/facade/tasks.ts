import type { AssignmentState } from "@kado/protocol";
import type {
  AddAssignmentInput,
  AssignmentRecord,
} from "../../substrate/types/assignment";
import type { AttemptRecord } from "../../substrate/types/attempt";
import type {
  CreateTaskInput,
  CreateTaskResult,
  TaskRecord,
} from "../../substrate/types/task";
import { setTaskReply as saveTaskReply } from "../domains/tasks/replies";
import {
  addWorkspacePullRequests as appendWorkspacePullRequests,
  describeAssignment as fetchAssignmentDetails,
  getAssignment as fetchAssignment,
  getAttempt as fetchAttempt,
  getTask as fetchTask,
  listAssignments as fetchAssignments,
} from "../domains/tasks/queries";
import { createTask as createNewTask } from "../domains/tasks/create";
import { addAssignment as appendAssignment } from "../domains/tasks/assignments";
import type { FacadeMethods } from "./groups/receiver";

export const taskMethods = {
  /* ---------------------------------------------------------------------- */
  /* Tasks                                                                  */
  /* ---------------------------------------------------------------------- */

  /**
   * Create a task with one queued assignment. Keyed by the source delivery,
   * so a retried delivery returns the existing task instead of a second one.
   */
  createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    return createNewTask(this.ctx, input);
  },

  /**
   * Queue another assignment on an existing task, such as a run to fix its
   * PR's failed checks. Keyed by the source delivery like `createTask`, so
   * the same request twice queues one.
   */
  addAssignment(
    taskId: string,
    input: AddAssignmentInput,
  ): Promise<{ assignmentId: string; duplicate: boolean }> {
    return appendAssignment(this.ctx, taskId, input);
  },

  getAssignment(assignmentId: string): Promise<AssignmentRecord | undefined> {
    return fetchAssignment(this.ctx, assignmentId);
  },

  getAttempt(
    assignmentId: string,
    attemptId: string,
  ): Promise<AttemptRecord | undefined> {
    return fetchAttempt(this.ctx, assignmentId, attemptId);
  },

  getTask(taskId: string): Promise<TaskRecord | undefined> {
    return fetchTask(this.ctx, taskId);
  },

  /**
   * Remember where Kado replied for a task. Set once: returns false when
   * another delivery already recorded a value, so the caller can use that.
   */
  setTaskReply(
    ...[taskId, field, value, extra = {}]: [
      taskId: string,
      field: Parameters<typeof saveTaskReply>[1]["field"],
      value: string,
      extra?: Record<string, string | number>,
    ]
  ): Promise<boolean> {
    return saveTaskReply(this.ctx, {
      taskId,
      field,
      value,
      extra,
    });
  },

  /**
   * Remember the PRs a task opened in the workspace's other repositories,
   * so people and the assistant can find them from the task.
   */
  addWorkspacePullRequests(
    taskId: string,
    urls: ReadonlyArray<string>,
  ): Promise<void> {
    return appendWorkspacePullRequests(this.ctx, taskId, urls);
  },

  describeAssignment(
    assignmentId: string,
  ): ReturnType<typeof fetchAssignmentDetails> {
    return fetchAssignmentDetails(this.ctx, assignmentId);
  },

  listAssignments(state?: AssignmentState): Promise<Array<AssignmentRecord>> {
    return fetchAssignments(this.ctx, state);
  },
} satisfies FacadeMethods;
