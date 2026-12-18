import type {
  ClaimRequest,
  ClaimResponse,
  HeartbeatResponse,
  LeaseRef,
  StartRequest,
  WaitRequest,
} from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { RepositoryReader } from "../../substrate/types/common";
import type { WorkerRecord } from "../../substrate/types/org";
import type { StoredTableItem } from "../../substrate/middleware/store";
import { claim as runClaim } from "../domains/claim/claim";
import { runtimeFor as resolveRuntimeFor } from "../domains/workers/poll";
import {
  heartbeat as recordHeartbeat,
  start as startAttempt,
} from "../domains/execution/lifecycle";
import {
  answered as resumeAnswered,
  wait as pauseForWait,
} from "../domains/execution/waiting-state";
import {
  buildGetsBrowser as resolveBuildGetsBrowser,
  currentLabels as fetchCurrentLabels,
  leased as fetchLeasedAssignment,
  leasedQa as fetchLeasedQa,
} from "../domains/execution/leases";
import type { FacadeMethods } from "./groups/receiver";

export const leaseMethods = {
  /* ---------------------------------------------------------------------- */
  /* Claims and leases                                                      */
  /* ---------------------------------------------------------------------- */

  claim(worker: WorkerRecord, request: ClaimRequest): Promise<ClaimResponse> {
    return runClaim(this.ctx, worker, request);
  },

  /**
   * What would answer a workspace's conversations: a pool for one of its
   * organizations, a laptop that answers for one of them and asked for work
   * in the last few minutes, or nothing yet.
   */
  runtimeFor(
    owners: ReadonlyArray<string>,
  ): Promise<{ kind: "pool" | "laptop"; owner: string } | undefined> {
    return resolveRuntimeFor(this.ctx, owners);
  },

  start(
    worker: WorkerRecord,
    assignmentId: string,
    lease: StartRequest,
  ): Promise<HeartbeatResponse> {
    return startAttempt(this.ctx, { worker, assignmentId, lease });
  },

  heartbeat(
    worker: WorkerRecord,
    assignmentId: string,
    lease: LeaseRef,
  ): Promise<HeartbeatResponse> {
    return recordHeartbeat(this.ctx, {
      worker,
      assignmentId,
      lease,
    });
  },

  /**
   * The agent asked a question: the worker keeps the lease and waits, and
   * the surface asks the person who started the work.
   */
  wait(
    worker: WorkerRecord,
    assignmentId: string,
    request: WaitRequest,
  ): Promise<void> {
    return pauseForWait(this.ctx, {
      worker,
      assignmentId,
      request,
    });
  },

  /** The worker has the answer and the agent is working again. */
  answered(
    worker: WorkerRecord,
    assignmentId: string,
    lease: LeaseRef,
  ): Promise<void> {
    return resumeAnswered(this.ctx, {
      worker,
      assignmentId,
      lease,
    });
  },

  /** An assignment this worker holds the lease on, still running. */
  leased(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<AssignmentRecord> {
    return fetchLeasedAssignment(this.ctx, worker, assignmentId);
  },

  currentLabels(source: {
    readonly context?: StoredTableItem;
  }): Promise<string> {
    return fetchCurrentLabels(this.ctx, source);
  },

  buildGetsBrowser(
    assignment: {
      readonly kind?: string;
      readonly repository: string;
      readonly source: { readonly context?: StoredTableItem };
    },
    readRepository: RepositoryReader = (name) => this.getRepository(name),
  ): Promise<boolean> {
    return resolveBuildGetsBrowser(this.ctx, assignment, readRepository);
  },

  leasedQa(
    worker: WorkerRecord,
    assignmentId: string,
  ): Promise<AssignmentRecord> {
    return fetchLeasedQa(this.ctx, worker, assignmentId);
  },
} satisfies FacadeMethods;
