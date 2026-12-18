import type { AssignmentState } from "@kado/protocol";
import { z } from "zod";

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "stale_owner"
  | "conflict"
  | "upgrade_required"
  | "unsupported"
  | "unavailable";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  stale_owner: 409,
  conflict: 409,
  upgrade_required: 426,
  unsupported: 501,
  unavailable: 503,
};

export class CoordinatorError extends Error {
  public readonly status: number;

  public constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly state?: AssignmentState,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

const CancellationReasonsError = z.looseObject({
  CancellationReasons: z
    .array(z.looseObject({ Code: z.string().optional() }).catch({}))
    .optional(),
});

const cancellationReasonsOf = (error: unknown) => {
  const parsed = CancellationReasonsError.safeParse(error);

  return parsed.success ? parsed.data.CancellationReasons : undefined;
};

export const isConditionalFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }

  if (error.name === "ConditionalCheckFailedException") {
    return true;
  }

  if (error.name !== "TransactionCanceledException") {
    return false;
  }

  const reasons = cancellationReasonsOf(error);

  return Boolean(
    reasons?.some((reason) => reason.Code === "ConditionalCheckFailed"),
  );
};

/**
 * Index of each cancelled item in a failed transaction, so callers can tell
 * which condition failed.
 */
export const cancelledIndexes = (error: unknown): Array<number> => {
  const reasons = cancellationReasonsOf(error);

  if (!reasons) {
    return [];
  }

  return reasons.flatMap((reason, index) =>
    reason.Code && reason.Code !== "None" ? [index] : [],
  );
};
