import type { ReplenishPolicy } from "@kado/protocol";
import type { BoardRecord } from "../../../coordinator";
import type { CheckinServices } from "../input";
import {
  isReadyCardEligible,
  selectReplenishmentCandidates,
} from "../../../checkins/pm";
import { inspectColumns } from "./inspect";

export const boardCapacity = async (
  services: CheckinServices,
  record: BoardRecord,
) => {
  const { github, coordinator } = services;
  const owner = record.board.slice(0, record.board.lastIndexOf("/"));
  const overBudget = Boolean(await coordinator.budgetReached(owner));
  const room = await coordinator.pools.drinking(owner);

  const idleWipSlots = room
    ? Math.max(0, room.limit - room.used)
    : Number.POSITIVE_INFINITY;

  const items = (await github.items(record.board, null)).filter(
    (i) => !i.archived && i.kind === "Issue" && i.state === "OPEN",
  );

  const kadoLogins = github.kadoLogin ? [github.kadoLogin] : [];

  const blockedLabels = record.settings.blockedLabel
    ? [record.settings.blockedLabel]
    : [];

  const ready = await inspectColumns(
    services,
    items,
    record.settings.ready ?? [],
  );

  const readyCount = ready.filter((item) =>
    isReadyCardEligible(item, { kadoLogins, blockedLabels }),
  ).length;

  return {
    overBudget,
    idleWipSlots,
    items,
    kadoLogins,
    blockedLabels,
    readyCount,
  };
};

export type Capacity = Awaited<ReturnType<typeof boardCapacity>>;

export const candidatesFor = async (
  services: CheckinServices,
  policy: ReplenishPolicy,
  capacity: Capacity,
) => {
  const {
    items,
    readyCount,
    idleWipSlots,
    overBudget,
    kadoLogins,
    blockedLabels,
  } = capacity;

  const candidates = await inspectColumns(services, items, policy.from);

  return selectReplenishmentCandidates({
    policy,
    readyCount,
    idleWipSlots,
    overBudget,
    kadoLogins,
    ...(blockedLabels.length > 0 && { blockedLabels }),
    candidates,
  });
};
