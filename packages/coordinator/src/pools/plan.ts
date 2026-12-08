import { conversationSlotsOf } from "@kado/protocol";
import type { PoolRecord } from "../coordinator";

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

/**
 * The next steps that bring one pool's AWS side in line with its record. Pure,
 * so every case is testable without AWS; the caller runs the actions in
 * order and plans again on its next pass.
 */
export const planPool = (state: PoolState): Array<PoolAction> => {
  const { pool, running } = state;
  const r = pool.resources;

  if (pool.status === "removing") {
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

  const actions: Array<PoolAction> = [];
  // A pool made before the tool cache had its own access point gets one,
  // and its role is written again to name it.
  const accessPoints = Boolean(r.accessPointArn && r.toolsAccessPointArn);
  if (!accessPoints) actions.push({ kind: "ensure_access_point" });
  // Every slot gets an identity; a slot above the pool's size keeps its
  // identity until its container has drained, so it can still hand back.
  const wantedSlots = new Set([
    ...Array.from({ length: pool.slots }, (_, i) => i + 1),
    ...running.map((t) => t.slot),
  ]);
  const haveSlots = new Set(Object.keys(r.slotWorkers ?? {}).map(Number));
  const identitiesMatch =
    wantedSlots.size === haveSlots.size &&
    [...wantedSlots].every((slot) => haveSlots.has(slot));
  if (!r.secretArn || !identitiesMatch) {
    actions.push({
      kind: "ensure_identities",
      slots: [...wantedSlots].sort((a, b) => a - b),
    });
  }
  // The role's policy names the access point and secret, so it comes after.
  if (!r.roleArn || !accessPoints) actions.push({ kind: "ensure_role" });
  const current = r.taskDefinitionArn && r.fingerprint === state.fingerprint;
  if (!current) actions.push({ kind: "register_task_definition" });
  // Resources first; containers start on a pass where everything exists.
  if (actions.length > 0) return actions;

  // Slots beyond the pool's size stop first; they drain and hand back.
  for (const t of running) {
    if (t.slot > pool.slots && !t.stopping) {
      actions.push({
        kind: "stop",
        taskArn: t.taskArn,
        reason: "pool has fewer slots",
      });
    }
  }
  const busy = new Set(running.map((t) => t.slot));
  const kept = running.filter((t) => t.slot <= pool.slots && !t.stopping);
  const free = Array.from({ length: pool.slots }, (_, i) => i + 1).filter(
    (slot) => !busy.has(slot),
  );

  if (pool.mode === "dedicated") {
    // A new image rolls one container per pass, so the pool is never empty
    // for long and never runs two containers for one slot.
    const stale = kept.find((t) => t.taskDefinitionArn !== r.taskDefinitionArn);
    const rolling = running.some((t) => t.stopping && t.slot <= pool.slots);
    if (stale && !rolling) {
      actions.push({
        kind: "stop",
        taskArn: stale.taskArn,
        reason: "new worker version",
      });
    }
    for (const slot of free) actions.push({ kind: "start", slot });
    return actions;
  }

  // On demand: enough containers for the work waiting and in hand, and the
  // warm ones, up to the pool's size. The first slots are the warm ones and
  // stay up; the rest stop themselves when idle.
  const warm = Math.min(pool.warm ?? 0, pool.slots);
  // A container started warm in a slot no longer warm drains; its slot
  // starts again without it if there's work.
  for (const t of kept) {
    if (t.warm && t.slot > warm) {
      actions.push({
        kind: "stop",
        taskArn: t.taskArn,
        reason: "pool keeps fewer warm",
      });
    }
  }
  // Warm containers never stop on their own, so a new worker version,
  // image or size reaches them by rolling one per pass, as dedicated pools
  // do; work it held is handed back as it drains.
  const stale = kept.find(
    (t) =>
      t.warm && t.slot <= warm && t.taskDefinitionArn !== r.taskDefinitionArn,
  );
  const rolling = running.some((t) => t.stopping && t.warm);
  if (stale && !rolling) {
    actions.push({
      kind: "stop",
      taskArn: stale.taskArn,
      reason: "new worker version",
    });
  }
  // A warm container rolling or draining still holds its place: its
  // replacement starts in its slot once it's gone.
  const staying = running.filter(
    (t) =>
      t.slot <= pool.slots &&
      !(t.warm && t.slot > warm) &&
      (!t.stopping || (t.warm && t.slot <= warm)),
  );
  // Other work fills at most the slots not kept for conversations; a
  // waiting conversation gets a container even when that work is full.
  const talking =
    (state.conversations?.queued ?? 0) + (state.conversations?.leased ?? 0);
  const other = Math.min(
    state.queued + state.leased - talking - (state.waitingForLocal ?? 0),
    pool.slots - conversationSlotsOf(pool),
  );
  const wanted = Math.min(pool.slots, Math.max(warm, other + talking));
  const toStart = Math.max(0, wanted - staying.length);
  // Warm slots first, so the pool's warm containers are always the ones
  // kept.
  for (const slot of free
    .sort((a, b) => Number(b <= warm) - Number(a <= warm) || a - b)
    .slice(0, toStart)) {
    actions.push({
      kind: "start",
      slot,
      ...(slot <= warm ? { warm: true } : {}),
    });
  }
  return actions;
};
