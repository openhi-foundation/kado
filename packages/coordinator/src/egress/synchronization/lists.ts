import { egressAllowlist } from "@kado/protocol";
import type { PoolRecord } from "../../coordinator";
import type { EgressSyncOptions } from "../sync";
import { filterHosts } from "./restrictions";

export type PoolList = { pool: PoolRecord; hosts: string[] };

export async function poolEntry(
  options: EgressSyncOptions,
  pool: PoolRecord,
  base: readonly string[],
): Promise<PoolList[]> {
  if (pool.status !== "active") {
    return [];
  }

  const { coordinator } = options;
  const owners = await coordinator.pools.ownersFor(pool.poolId);
  const extra = await coordinator.guard.egressForOwners(owners);

  const hosts = await filterHosts(
    options,
    egressAllowlist([...base, ...extra]),
    { owners, poolId: pool.poolId },
  );

  return [{ pool, hosts }];
}

export async function effectiveLists(
  options: EgressSyncOptions,
  base: string[],
  lists: PoolList[],
) {
  if (!options.egressControls?.length) {
    return {
      lists,
      base,
      union: egressAllowlist([...base, ...lists.flatMap((l) => l.hosts)]),
    };
  }

  if (lists.length === 0) {
    const filteredBase = await filterHosts(options, base, { owners: [] });

    return { lists, base: filteredBase, union: [...filteredBase] };
  }

  return {
    lists,
    base: base.filter((host) => lists.every((l) => l.hosts.includes(host))),
    union: [...new Set(lists.flatMap((l) => l.hosts))],
  };
}
