import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { TaskRecord } from "../../substrate/types/task";
import {
  acquireLock as runAcquireLock,
  releaseLock as runReleaseLock,
} from "../../substrate/middleware/locks";
import { activeAssignment as findActiveAssignment } from "../domains/tasks/conversations";
import { setTaskStatusRest as saveTaskStatusRest } from "../domains/tasks/replies";
import {
  claimEvent as tryClaimEvent,
  claimMessage as tryClaimMessage,
  countLeadStall as incrementLeadStall,
  releaseEvent as deleteEventClaim,
} from "../domains/tasks/deliveries";
import type { FacadeMethods } from "./groups/receiver";

export const deliveryMethods = {
  /** The assignment on a task that's still going, if any. */
  activeAssignment(task: TaskRecord): Promise<AssignmentRecord | undefined> {
    return findActiveAssignment(this.ctx, task);
  },

  /**
   * Record that a provider's event was handled, for replies that start no
   * task. Returns false when it already was, such as on a retried delivery.
   */
  claimEvent(source: string, deliveryId: string): Promise<boolean> {
    return tryClaimEvent(this.ctx, source, deliveryId);
  },

  /**
   * Count one more stall of a kind in an organization this month, for the
   * Lead to tell a repeat from a one-off. Returns the count so far.
   */
  countLeadStall(owner: string, kind: string): Promise<number> {
    return incrementLeadStall(this.ctx, owner, kind);
  },

  /** Undo a claim whose work failed, so a retry can do it. */
  releaseEvent(source: string, deliveryId: string): Promise<void> {
    return deleteEventClaim(this.ctx, source, deliveryId);
  },

  /**
   * Claim a message for the event that brought it. One message can come as
   * several events; only the first acts on it, and that same event retried
   * still may.
   */
  claimMessage(message: string, deliveryId: string): Promise<boolean> {
    return tryClaimMessage(this.ctx, message, deliveryId);
  },

  /** Keep the rest of a status reply for surfaces that rewrite it whole. */
  setTaskStatusRest(taskId: string, rest: string): Promise<void> {
    return saveTaskStatusRest(this.ctx, taskId, rest);
  },

  /**
   * A short exclusive lock, so background passes (the pool provisioner) run
   * one at a time. Waits up to `waitMs`; returns the owner token, or
   * undefined if another holder kept it. An expired lock is taken over.
   */
  acquireLock(
    name: string,
    ttlMs: number,
    waitMs = 0,
  ): Promise<string | undefined> {
    return runAcquireLock(this.ctx, { name, ttlMs, waitMs });
  },

  releaseLock(name: string, owner: string): Promise<void> {
    return runReleaseLock(this.ctx, name, owner);
  },
} satisfies FacadeMethods;
