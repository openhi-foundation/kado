import { capacityActions } from "./cloud/capacity";
import type { PoolRecord } from "../substrate/types/org";

/** A container the provisioner found for a pool. */
export interface RunningSlot {
  readonly slot: number;
  readonly taskArn: string;
  readonly taskDefinitionArn: string;
  /** Started to stay up while idle. */
  readonly warm?: boolean;
  /**
   * Asked to stop but still draining. It keeps its slot, so no second
   * container ever shares that slot's journal.
   */
  readonly stopping: boolean;
}

/** What the provisioner sees for one pool before acting. */
export interface PoolState {
  readonly pool: PoolRecord;
  /** Image and size the pool's task definition should be built from. */
  readonly fingerprint: string;
  readonly running: ReadonlyArray<RunningSlot>;
  /** Assignments waiting in the pool's queue. */
  readonly queued: number;
  /** Assignments the pool's workers hold. */
  readonly leased: number;
  /**
   * Of those, the conversation turns. Other work never holds the slots the
   * pool keeps for conversations, so it never scales the pool into them.
   */
  readonly conversations?: { readonly queued: number; readonly leased: number };
  /**
   * Of the queued, work a local model may run, still inside its head start
   * while a member of the pool with one is free: no container starts for
   * it yet.
   */
  readonly waitingForLocal?: number;
}

export type PoolAction =
  | { readonly kind: "ensure_role" }
  | { readonly kind: "ensure_access_point" }
  | {
      readonly kind: "ensure_identities";
      /** Exactly these slots have identities afterwards. */
      readonly slots: ReadonlyArray<number>;
    }
  | { readonly kind: "register_task_definition" }
  | {
      readonly kind: "start";
      readonly slot: number;
      /** Stays up while idle, one of the pool's warm containers. */
      readonly warm?: boolean;
    }
  | { readonly kind: "stop"; readonly taskArn: string; readonly reason: string }
  | { readonly kind: "delete_resources" };

function identityActions(
  { pool, running }: PoolState,
  slots: number[],
): PoolAction[] {
  const r = pool.resources;
  // Every slot gets an identity; a slot above the pool's size keeps its
  // identity until its container has drained, so it can still hand back.
  const wantedSlots = new Set([...slots, ...running.map((t) => t.slot)]);
  const haveSlots = new Set(Object.keys(r.slotWorkers ?? {}).map(Number));

  const identitiesMatch =
    wantedSlots.size === haveSlots.size &&
    [...wantedSlots].every((slot) => haveSlots.has(slot));

  if (r.secretArn && identitiesMatch) {
    return [];
  }

  return [
    {
      kind: "ensure_identities",
      slots: [...wantedSlots].toSorted((a, b) => a - b),
    },
  ];
}

function resourceActions(state: PoolState, slots: number[]) {
  const r = state.pool.resources;
  const actions: Array<PoolAction> = [];
  // A pool made before the tool cache had its own access point gets one,
  // and its role is written again to name it.
  const accessPoints = Boolean(r.accessPointArn && r.toolsAccessPointArn);

  if (!accessPoints) {
    actions.push({ kind: "ensure_access_point" });
  }

  actions.push(...identityActions(state, slots));

  // The role's policy names the access point and secret, so it comes after.
  if (!r.roleArn || !accessPoints) {
    actions.push({ kind: "ensure_role" });
  }

  return actions;
}

/**
 * The next steps that bring one pool's AWS side in line with its record. Pure,
 * so every case is testable without AWS; the caller runs the actions in
 * order and plans again on its next pass.
 */
export const planPool = (state: PoolState): Array<PoolAction> => {
  const { pool, running } = state;

  if (pool.status === "removing") {
    return removalActions(running);
  }

  const slots = Array.from({ length: pool.slots }, (_, i) => i + 1);
  const actions = resourceActions(state, slots);
  const r = pool.resources;
  const current = r.taskDefinitionArn && r.fingerprint === state.fingerprint;

  if (!current) {
    actions.push({ kind: "register_task_definition" });
  }

  // Resources first; containers start on a pass where everything exists.
  if (actions.length > 0) {
    return actions;
  }

  return capacityActions(state, slots);
};

function removalActions(running: PoolState["running"]): PoolAction[] {
  if (running.length > 0) {
    return running
      .filter((t) => !t.stopping)
      .map((t) => ({
        kind: "stop",
        taskArn: t.taskArn,
        reason: "pool removed",
      }));
  }

  return [{ kind: "delete_resources" }];
}
