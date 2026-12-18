import type { ResultRequest, ResultResponse } from "@kado/protocol";
import { CoordinatorError } from "../../../errors";
import { auditTaskWrite } from "../../../substrate/middleware/audit";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import type { AttemptRecord } from "../../../substrate/types/attempt";
import type { WorkerRecord } from "../../../substrate/types/org";
import { fence, staleOwner } from "../execution/fencing";
import { priced } from "../spend/metering";
import { getAssignment, getAttempt } from "../tasks/queries";
import { finishAttempt } from "./finish";

export const requireWorkerAttempt = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly attemptId: string;
  },
): Promise<AttemptRecord> => {
  const attempt = await getAttempt(ctx, args.assignmentId, args.attemptId);

  if (!attempt || attempt.workerId !== args.worker.workerId) {
    throw new CoordinatorError("not_found", "no such attempt for this worker");
  }

  return attempt;
};

const duplicateResponse = async (
  ctx: CoordinatorContext,
  assignmentId: string,
): Promise<ResultResponse> => {
  const current = await getAssignment(ctx, assignmentId);

  if (!current) {
    throw new CoordinatorError("not_found", `no assignment ${assignmentId}`);
  }

  return { state: current.state, duplicate: true };
};

export const reportResult = async (
  ctx: CoordinatorContext,
  args: {
    readonly worker: WorkerRecord;
    readonly assignmentId: string;
    readonly request: ResultRequest;
  },
): Promise<ResultResponse> => {
  const { worker, assignmentId, request } = args;

  await auditTaskWrite(ctx, "reportResult", assignmentId);

  const prior = await requireWorkerAttempt(ctx, {
    worker,
    assignmentId,
    attemptId: request.attemptId,
  });

  if (prior.finishedAt) {
    return duplicateResponse(ctx, assignmentId);
  }

  const f = fence(worker, request);
  const usage = await priced(ctx, request.usage, prior.model);

  return finishAttempt(ctx, {
    assignmentId,
    result: usage ? { ...request, usage } : request,
    condition: f.condition,
    names: f.names,
    values: f.values,
    onConflict: async () => {
      const attempt = await getAttempt(ctx, assignmentId, request.attemptId);

      if (attempt?.finishedAt) {
        return duplicateResponse(ctx, assignmentId);
      }

      throw await staleOwner(ctx, assignmentId);
    },
  });
};
