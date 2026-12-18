import { conversationSlotsOf } from "@kado/protocol";
import type { PoolState, RunningSlot, PoolAction } from "../plan";

function stop(task: RunningSlot, reason: string): PoolAction {
  return { kind: "stop", taskArn: task.taskArn, reason };
}

function demand(state: PoolState, warm: number) {
  const { pool, running } = state;

  // A warm container rolling or draining still holds its place: its
  // replacement starts in its slot once it's gone.
  const staying = running.filter(
    (t) => t.slot <= pool.slots && (t.warm ? t.slot <= warm : !t.stopping),
  );

  // Other work fills at most the slots not kept for conversations; a
  // waiting conversation gets a container even when that work is full.
  const { queued, leased } = state.conversations ?? {};
  const talking = (queued ?? 0) + (leased ?? 0);

  const other = Math.min(
    state.queued + state.leased - talking - (state.waitingForLocal ?? 0),
    pool.slots - conversationSlotsOf(pool),
  );

  const wanted = Math.min(pool.slots, Math.max(warm, other + talking));

  return Math.max(0, wanted - staying.length);
}

function rollout(
  stale: RunningSlot | undefined,
  rolling: boolean,
): PoolAction[] {
  return stale && !rolling ? [stop(stale, "new worker version")] : [];
}

function dedicated(
  { pool, running }: PoolState,
  kept: RunningSlot[],
  free: number[],
): PoolAction[] {
  const r = pool.resources;
  // A new image rolls one container per pass, so the pool is never empty
  // for long and never runs two containers for one slot.
  const stale = kept.find((t) => t.taskDefinitionArn !== r.taskDefinitionArn);
  const rolling = running.some((t) => t.stopping && t.slot <= pool.slots);
  const actions = rollout(stale, rolling);

  for (const slot of free) {
    actions.push({ kind: "start", slot });
  }

  return actions;
}

function onDemand(
  state: PoolState,
  kept: RunningSlot[],
  free: number[],
): PoolAction[] {
  const { pool, running } = state;
  const r = pool.resources;
  // On demand: enough containers for the work waiting and in hand, and the
  // warm ones, up to the pool's size. The first slots are the warm ones and
  // stay up; the rest stop themselves when idle.
  const warm = Math.min(pool.warm ?? 0, pool.slots);

  // A container started warm in a slot no longer warm drains; its slot
  // starts again without it if there's work.
  const actions = kept.flatMap((t) =>
    t.warm && t.slot > warm ? [stop(t, "pool keeps fewer warm")] : [],
  );

  // Warm containers never stop on their own, so a new worker version,
  // image or size reaches them by rolling one per pass, as dedicated pools
  // do; work it held is handed back as it drains.
  const stale = kept.find(
    (t) =>
      t.warm && t.slot <= warm && t.taskDefinitionArn !== r.taskDefinitionArn,
  );

  const rolling = running.some((t) => t.stopping && t.warm);
  actions.push(...rollout(stale, rolling));

  // Free slots are already in ascending order, warm slots first.
  for (const slot of free.slice(0, demand(state, warm))) {
    actions.push(
      slot <= warm
        ? { kind: "start", slot, warm: true }
        : { kind: "start", slot },
    );
  }

  return actions;
}

export function capacityActions(state: PoolState, slots: number[]) {
  const { pool, running } = state;

  // Slots beyond the pool's size stop first; they drain and hand back.
  const stops = running.flatMap((t) =>
    t.slot > pool.slots && !t.stopping ? [stop(t, "pool has fewer slots")] : [],
  );

  const busy = new Set(running.map((t) => t.slot));
  const kept = running.filter((t) => t.slot <= pool.slots && !t.stopping);
  const free = slots.filter((slot) => !busy.has(slot));
  const scale = pool.mode === "dedicated" ? dedicated : onDemand;

  return [...stops, ...scale(state, kept, free)];
}
