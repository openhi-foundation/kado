/**
 * Assignment lifecycle. An assignment is bounded work delegated to an agent
 * profile; each execution of it is an attempt.
 */
export const ASSIGNMENT_STATES = [
  "queued",
  "claimed",
  "running",
  "waiting_for_input",
  "succeeded",
  "failed",
  "canceled",
  "reconciliation_required",
] as const;

export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

/**
 * States in which a worker owns the assignment through a lease.
 */
export const ACTIVE_STATES: ReadonlyArray<AssignmentState> = [
  "claimed",
  "running",
  "waiting_for_input",
];

export const TERMINAL_STATES: ReadonlyArray<AssignmentState> = [
  "succeeded",
  "failed",
  "canceled",
];

const TRANSITIONS: Record<AssignmentState, ReadonlyArray<AssignmentState>> = {
  queued: ["claimed", "canceled"],
  claimed: ["running", "queued", "canceled", "failed"],
  running: [
    "waiting_for_input",
    "succeeded",
    "failed",
    "canceled",
    "reconciliation_required",
  ],
  waiting_for_input: [
    "running",
    "succeeded",
    "failed",
    "canceled",
    "reconciliation_required",
  ],
  // Reconciliation either accepts what the last attempt did or puts the work
  // back in the queue for a new attempt.
  reconciliation_required: ["succeeded", "failed", "canceled", "queued"],
  succeeded: [],
  failed: [],
  canceled: [],
};

export const isActive = (state: AssignmentState): boolean =>
  ACTIVE_STATES.includes(state);

export const isTerminal = (state: AssignmentState): boolean =>
  TERMINAL_STATES.includes(state);

export const canTransition = (
  from: AssignmentState,
  to: AssignmentState,
): boolean => TRANSITIONS[from].includes(to);

export const allowedSourcesFor = (
  to: AssignmentState,
): Array<AssignmentState> =>
  ASSIGNMENT_STATES.filter((from) => TRANSITIONS[from].includes(to));

/**
 * What a lease expiry means for an assignment. A claim that never started is
 * safe to hand out again. Anything that may have started work is unreachable,
 * not failed: it needs reconciliation before another attempt.
 */
export const stateAfterLeaseExpiry = (
  state: AssignmentState,
): AssignmentState | undefined => {
  if (state === "claimed") return "queued";
  if (state === "running" || state === "waiting_for_input") {
    return "reconciliation_required";
  }
  return undefined;
};
