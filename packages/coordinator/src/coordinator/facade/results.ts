import type {
  EventsRequest,
  EventsResponse,
  ReconcileRequest,
  ReconcileResponse,
  ResultRequest,
  ResultResponse,
} from "@kado/protocol";
import type { WorkerRecord } from "../../substrate/types/org";
import { appendEvents as writeAttemptEvents } from "../domains/execution/events";
import { reportResult as recordReportedResult } from "../domains/results/report";
import { reconcile as reconcileAttempt } from "../domains/results/reconcile";
import { expireLeases as runExpireLeases } from "../domains/results/expiry";
import type { FacadeMethods } from "./groups/receiver";

export const resultMethods = {
  appendEvents(
    worker: WorkerRecord,
    assignmentId: string,
    request: EventsRequest,
  ): Promise<EventsResponse> {
    return writeAttemptEvents(this.ctx, {
      worker,
      assignmentId,
      request,
    });
  },

  /* ---------------------------------------------------------------------- */
  /* Results and reconciliation                                             */
  /* ---------------------------------------------------------------------- */

  reportResult(
    worker: WorkerRecord,
    assignmentId: string,
    request: ResultRequest,
  ): Promise<ResultResponse> {
    return recordReportedResult(this.ctx, {
      worker,
      assignmentId,
      request,
    });
  },

  /**
   * Called by a worker that lost its lease or restarted with an unfinished
   * attempt in its journal. Workers never push, so an attempt that did not
   * finish has no external side effects and its assignment can be requeued.
   */
  reconcile(
    worker: WorkerRecord,
    assignmentId: string,
    request: ReconcileRequest,
  ): Promise<ReconcileResponse> {
    return reconcileAttempt(this.ctx, {
      worker,
      assignmentId,
      request,
    });
  },

  /**
   * Expired leases: a claim that never started goes back to the queue; work
   * that may have started needs reconciliation. Bumping the generation fences
   * the old owner either way.
   */
  expireLeases(): Promise<number> {
    return runExpireLeases(this.ctx);
  },
} satisfies FacadeMethods;
