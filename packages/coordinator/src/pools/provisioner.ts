import type { PoolRecord } from "../substrate/types/org";
import type { MessageLogger } from "../substrate/utils/log";
import { errorMessage } from "../substrate/utils/strings";
import type { PoolCloud } from "./cloud";
import { PoolPass, imagesToStart } from "./cloud/pass";
import type { Pools } from "./module";
import { planPool } from "./plan";
import type { PoolAction, RunningSlot } from "./plan";

export { SlotIdentity, type PoolCloud } from "./cloud";

export interface ProvisionerOptions {
  readonly pools: Pools;
  readonly revokeWorker: (workerId: string) => Promise<void>;
  readonly localHeadStart: (poolId: string) => Promise<number>;
  readonly queuedImages: (poolId: string) => Promise<Map<string, number>>;
  readonly cloud: PoolCloud;
  readonly log?: MessageLogger;
}

/**
 * Brings each pool's containers and AWS resources in line with its record:
 * on every new queued assignment for the pool, and once a minute for all.
 */
export class Provisioner {
  public constructor(private readonly options: ProvisionerOptions) {}

  public async reconcileAll(): Promise<void> {
    const pools = await this.options.pools.list();

    for (const pool of pools) {
      await this.reconcileOne(pool.poolId);
    }
  }

  private async reconcileOne(poolId: string) {
    try {
      await this.reconcile(poolId);
    } catch (error) {
      this.options.log?.("pool reconcile failed", {
        poolId,
        error: errorMessage(error),
      });
    }
  }

  public async reconcile(poolId: string): Promise<Array<PoolAction>> {
    const pool = await this.options.pools.get(poolId);

    if (!pool) {
      return [];
    }

    const running = await this.options.cloud.listSlots(pool);
    const actions = await this.plan(pool, running);
    const pass = new PoolPass(this.options, pool);

    const images = await imagesToStart(this.options, {
      pool,
      running,
      actions,
    });

    for (const action of actions) {
      await pass.run(action, images);
    }

    if (!actions.some((a) => a.kind === "delete_resources")) {
      await this.checked(poolId, running, actions);
    }

    return actions;
  }

  private async plan(pool: PoolRecord, running: RunningSlot[]) {
    const { pools, localHeadStart, cloud } = this.options;
    const { poolId } = pool;

    return planPool({
      pool,
      fingerprint: cloud.fingerprint(pool),
      running,
      queued: await pools.queuedCount(poolId),
      leased: await pools.leasedCount(poolId),
      conversations: {
        queued: await pools.queuedCount(poolId, "conversations"),
        leased: await pools.leasedCount(poolId, "conversations"),
      },
      waitingForLocal:
        pool.mode === "on-demand" ? await localHeadStart(poolId) : 0,
    });
  }

  private async checked(
    poolId: string,
    running: RunningSlot[],
    actions: PoolAction[],
  ) {
    await this.options.pools.setResources(poolId, {
      running: running.filter((t) => !t.stopping).length,
      checkedAt: new Date().toISOString(),
    });

    if (actions.length > 0) {
      this.options.log?.("pool reconciled", {
        poolId,
        actions: actions.map((a) =>
          a.kind === "start" ? `start:${a.slot}` : a.kind,
        ),
      });
    }
  }
}
