import type {
  EnrollResponse,
  PoolSettings,
  TaskSize,
  Versions,
} from "@kado/protocol";
import type { CoordinatorContext } from "../substrate/middleware/context";
import type { Drinking, WorkKind } from "../substrate/types/common";
import type {
  OwnerRecord,
  PoolRecord,
  PoolResources,
} from "../substrate/types/org";
import { enrollSlot, leasedCount, poolOwners, queuedCount } from "./counts";
import { drinking, movesBlockedCards } from "./drinking";
import { deletePool, removePool, setPoolResources } from "./lifecycle";
import {
  assignOwner,
  getOwner,
  listOwners,
  poolForOwner,
  unassignOwner,
} from "./owners";
import { getPool, listPools, putPool } from "./pools";

export class Pools {
  public constructor(private readonly ctx: CoordinatorContext) {}

  public put(poolId: string, settings: PoolSettings): Promise<PoolRecord> {
    return putPool(this.ctx, poolId, settings);
  }

  public get(poolId: string): Promise<PoolRecord | undefined> {
    return getPool(this.ctx, poolId);
  }

  public list(): Promise<Array<PoolRecord>> {
    return listPools(this.ctx);
  }

  public setResources(poolId: string, resources: PoolResources): Promise<void> {
    return setPoolResources(this.ctx, poolId, resources);
  }

  public remove(poolId: string): Promise<void> {
    return removePool(this.ctx, poolId);
  }

  public delete(poolId: string): Promise<void> {
    return deletePool(this.ctx, poolId);
  }

  public assignOwner(
    owner: string,
    poolId: string,
    size?: TaskSize,
  ): Promise<OwnerRecord> {
    return assignOwner(this.ctx, { owner, poolId, size });
  }

  public unassignOwner(owner: string, size?: TaskSize): Promise<void> {
    return unassignOwner(this.ctx, owner, size);
  }

  public getOwner(owner: string): Promise<OwnerRecord | undefined> {
    return getOwner(this.ctx, owner);
  }

  public listOwners(): Promise<Array<OwnerRecord>> {
    return listOwners(this.ctx);
  }

  public forOwner(owner: string): Promise<string | undefined> {
    return poolForOwner(this.ctx, owner);
  }

  public drinking(owner: string): Promise<Drinking | undefined> {
    return drinking(this.ctx, owner);
  }

  public movesBlockedCards(owner: string): Promise<boolean> {
    return movesBlockedCards(this.ctx, owner);
  }

  public enrollSlot(
    poolId: string,
    slot: number,
    versions: Versions,
  ): Promise<EnrollResponse> {
    return enrollSlot(this.ctx, { poolId, slot, versions });
  }

  public leasedCount(poolId: string, which?: WorkKind): Promise<number> {
    return leasedCount(this.ctx, poolId, which);
  }

  public queuedCount(poolId: string, which?: WorkKind): Promise<number> {
    return queuedCount(this.ctx, poolId, which);
  }

  public ownersFor(poolId: string): Promise<Array<string>> {
    return poolOwners(this.ctx, poolId);
  }
}
