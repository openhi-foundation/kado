import type { AssignmentState } from "@kado/protocol";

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

export const isConditionalFailure = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "ConditionalCheckFailedException" ||
    error.name === "TransactionCanceledException");

/**
 * Index of each cancelled item in a failed transaction, so callers can tell
 * which condition failed.
 */
export const cancelledIndexes = (error: unknown): Array<number> => {
  const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> })
    .CancellationReasons;
  if (!reasons) return [];
  return reasons.flatMap((reason, index) =>
    reason.Code && reason.Code !== "None" ? [index] : [],
  );
};
