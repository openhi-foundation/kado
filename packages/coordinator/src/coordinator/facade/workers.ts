import type { EnrollRequest, EnrollResponse, ModelSize } from "@kado/protocol";
import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { WorkerRecord } from "../../substrate/types/org";
import {
  createGrant as issueGrant,
  enrollWorker as createEnrolledWorker,
} from "../domains/workers/enrollment";
import { enrollMember as createMemberWorker } from "../domains/workers/member-enroll";
import {
  authenticateNotesToken as verifyNotesToken,
  authenticateWorker as verifyWorker,
  getWorker as fetchWorker,
  listWorkers as fetchWorkers,
} from "../domains/workers/auth";
import { revokeWorker as markWorkerRevoked } from "../../substrate/worker-credentials";
import {
  joinPool as addWorkerToPool,
  leavePool as removeWorkerFromPool,
} from "../domains/workers/membership";
import {
  localAvailableIn as checkLocalAvailableIn,
  localHeadStart as countLocalHeadStart,
} from "../domains/workers/head-start";
import { queuedImages as countQueuedImages } from "../domains/workers/queued-images";
import type { FacadeMethods } from "./groups/receiver";

export const workerMethods = {
  createGrant(ttlMinutes = 15): Promise<{ code: string; expiresAt: string }> {
    return issueGrant(this.ctx, ttlMinutes);
  },

  enroll(request: EnrollRequest): Promise<EnrollResponse> {
    return createEnrolledWorker(this.ctx, request);
  },

  enrollMember(
    request: Omit<EnrollRequest, "grant" | "kind">,
    membership: {
      readonly pool: string;
      readonly sizes: ReadonlyArray<ModelSize>;
      readonly local: boolean;
    },
    enrolledBy: string,
  ): Promise<EnrollResponse> {
    return createMemberWorker(this.ctx, {
      request,
      membership,
      enrolledBy,
    });
  },

  authenticateWorker(token: string): Promise<WorkerRecord> {
    return verifyWorker(this.ctx, token);
  },

  authenticateNotesToken(token: string): Promise<AssignmentRecord> {
    return verifyNotesToken(this.ctx, token);
  },

  getWorker(workerId: string): Promise<WorkerRecord | undefined> {
    return fetchWorker(this.ctx, workerId);
  },

  revokeWorker(workerId: string): Promise<void> {
    return markWorkerRevoked(this.ctx, workerId);
  },

  listWorkers(): Promise<Array<Omit<WorkerRecord, "tokenHash">>> {
    return fetchWorkers(this.ctx);
  },

  joinPool(
    workerId: string,
    poolId: string,
    membership: {
      readonly levels: ReadonlyArray<ModelSize>;
      readonly local?: boolean;
    },
  ): Promise<Omit<WorkerRecord, "tokenHash">> {
    return addWorkerToPool(this.ctx, {
      workerId,
      poolId,
      membership,
    });
  },

  leavePool(workerId: string): Promise<void> {
    return removeWorkerFromPool(this.ctx, workerId);
  },

  localAvailableIn(
    poolId: string,
    needed: ModelSize = "small",
  ): Promise<boolean> {
    return checkLocalAvailableIn(this.ctx, poolId, needed);
  },

  localHeadStart(poolId: string): Promise<number> {
    return countLocalHeadStart(this.ctx, poolId);
  },

  queuedImages(poolId: string): Promise<Map<string, number>> {
    return countQueuedImages(this.ctx, poolId);
  },
} satisfies FacadeMethods;
