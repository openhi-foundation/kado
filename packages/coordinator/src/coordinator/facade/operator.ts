import type { AssignmentState } from "@kado/protocol";
import type { OutboxRecord } from "../../substrate/types/task";
import { recordRunEvent as runRecordRunEvent } from "../../substrate/middleware/ocel";
import {
  markDelivered as completeOutboxDelivery,
  parkDelivery as parkOutboxDelivery,
  pendingOutbox as fetchPendingOutbox,
  startDelivery as incrementOutboxAttempt,
} from "../domains/operator/outbox";
import { steer as sendSteer } from "../domains/operator/steering";
import { supersede as supersedeTask } from "../domains/operator/control";
import { requeue as requeueAssignment } from "../domains/operator/requeue";
import { requestCancel as cancelAssignment } from "../domains/operator/cancel";
import type { FacadeMethods } from "./groups/receiver";

export const operatorMethods = {
  /**
   * Pass a member's message to a run that's going. An agent that takes
   * messages mid-run gets it at its next tool call ("live"); any other
   * keeps it as feedback for the PR the run opens ("queued"), as does any
   * message past the run's limit. A run still in the queue takes it too:
   * the worker's first heartbeat hands it over. Undefined only when the run
   * is over. The caller checked who sent it.
   */
  steer(
    assignmentId: string,
    message: {
      readonly id: string;
      readonly author: string;
      readonly body: string;
    },
  ): Promise<"live" | "queued" | undefined> {
    return sendSteer(this.ctx, assignmentId, message);
  },

  /* ---------------------------------------------------------------------- */
  /* Operator actions                                                       */
  /* ---------------------------------------------------------------------- */

  /**
   * Retire a task's paused work so a fresh run can take its place: an
   * assignment waiting on a person ends canceled at once (its worker's late
   * result is then already final), and the task's wait is cleared so no
   * answer can resume it. Returns whether anything was paused.
   */
  supersede(taskId: string): Promise<boolean> {
    return supersedeTask(
      {
        ...this.ctx,
        activeAssignment: (task) => this.activeAssignment(task),
      },
      taskId,
    );
  },

  /**
   * Queued work is canceled at once; active work is asked to stop and reports
   * cancellation through its result.
   */
  requestCancel(assignmentId: string): Promise<AssignmentState> {
    return cancelAssignment(this.ctx, assignmentId);
  },

  /**
   * Hand work stuck in reconciliation to another worker. The old attempt is
   * marked abandoned; anything it did locally stays on its machine.
   */
  requeue(assignmentId: string): Promise<void> {
    return requeueAssignment(this.ctx, assignmentId);
  },

  /* ---------------------------------------------------------------------- */
  /* Outbox                                                                 */
  /* ---------------------------------------------------------------------- */

  pendingOutbox(olderThanMs = 0): Promise<Array<OutboxRecord>> {
    return fetchPendingOutbox(this.ctx, olderThanMs);
  },

  /**
   * Count one more delivery attempt, before it starts: a delivery that runs
   * the function out of time never gets to say it failed. Returns the count.
   */
  startDelivery(outboxId: string): Promise<number> {
    return incrementOutboxAttempt(this.ctx, outboxId);
  },

  /** Stop redriving a delivery that keeps failing; the record stays. */
  parkDelivery(outboxId: string, reason: string): Promise<void> {
    return parkOutboxDelivery(this.ctx, outboxId, reason);
  },

  markDelivered(outboxId: string): Promise<boolean> {
    return completeOutboxDelivery(this.ctx, outboxId);
  },

  recordRunEvent(record: OutboxRecord): Promise<void> {
    return runRecordRunEvent(this.ctx, record);
  },
} satisfies FacadeMethods;
