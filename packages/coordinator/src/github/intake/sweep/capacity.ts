import type { Coordinator, CreateTaskInput } from "../../../coordinator";
import type { ReadyGroup } from "./sweep";

export type Rooms = Map<
  string,
  Awaited<ReturnType<Coordinator["pools"]["drinking"]>>
>;

export interface StartedTasks {
  started: Map<string, number>;
  tasks: CreateTaskInput[];
}

export function reserve(
  started: Map<string, number>,
  key: string,
  cardOwnerKey?: string,
) {
  started.set(key, (started.get(key) ?? 0) + 1);

  if (cardOwnerKey !== undefined && cardOwnerKey !== key) {
    started.set(cardOwnerKey, (started.get(cardOwnerKey) ?? 0) + 1);
  }
}

export function roomFull({ started, rooms }: ReadyGroup, key: string) {
  const room = rooms.get(key);

  return Boolean(room && room.used + (started.get(key) ?? 0) >= room.limit);
}
