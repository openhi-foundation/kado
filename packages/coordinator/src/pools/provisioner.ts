import { PROTOCOL_VERSION } from "@kado/protocol";
import type { Coordinator, PoolRecord, PoolResources } from "../coordinator";
import { planPool, type PoolAction, type RunningSlot } from "./plan";

/** One slot's worker identity, as kept in the pool's secret. */
export interface SlotIdentity {
  readonly workerId: string;
  readonly token: string;
}

/**
 * The AWS side of pools. The provisioner only decides; this does. Tests use a
 * fake that records calls.
 */
export interface PoolCloud {
  /**
   * Image and size a pool's task definition is built from; with `image`,
   * the one for a role's own image.
   */
  fingerprint(pool: PoolRecord, image?: string): string;
  listSlots(pool: PoolRecord): Promise<Array<RunningSlot>>;
  /** The pool's state access point, and its tool cache's. */
  ensureAccessPoint(pool: PoolRecord): Promise<{
    accessPointId: string;
    accessPointArn: string;
    toolsAccessPointId?: string;
    toolsAccessPointArn?: string;
  }>;
  readIdentities(secretArn: string): Promise<Record<string, SlotIdentity>>;
  /** Creates the pool's secret when missing; returns its ARN. */
  writeIdentities(
    pool: PoolRecord,
    identities: Record<string, SlotIdentity>,
  ): Promise<string>;
  ensureRole(pool: PoolRecord, resources: PoolResources): Promise<string>;
  /**
   * The pool's task definition, or with `image` one in the same family for
   * a role's own image, whose containers say so when they claim.
   */
  registerTaskDefinition(
    pool: PoolRecord,
    resources: PoolResources,
    image?: string,
  ): Promise<string>;
  runTask(
    pool: PoolRecord,
    taskDefinitionArn: string,
    slot: number,
    warm?: boolean,
  ): Promise<void>;
  stopTask(taskArn: string, reason: string): Promise<void>;
  /** Deletes the role, secret, access point and task definitions. */
  deleteResources(pool: PoolRecord): Promise<void>;
}

export interface ProvisionerOptions {
  readonly coordinator: Coordinator;
  readonly cloud: PoolCloud;
  readonly log?: (message: string, data?: Record<string, unknown>) => void;
}

/**
 * Brings each pool's containers and AWS resources in line with its record:
 * on every new queued assignment for the pool, and once a minute for all.
 */
export class Provisioner {
  public constructor(private readonly options: ProvisionerOptions) {}

  public async reconcileAll(): Promise<void> {
    const pools = await this.options.coordinator.listPools();
    for (const pool of pools) {
      try {
        await this.reconcile(pool.poolId);
      } catch (error) {
        this.log("pool reconcile failed", {
          poolId: pool.poolId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  public async reconcile(poolId: string): Promise<Array<PoolAction>> {
    const { coordinator, cloud } = this.options;
    let pool = await coordinator.getPool(poolId);
    if (!pool) return [];
    const running = await cloud.listSlots(pool);
    const actions = planPool({
      pool,
      fingerprint: cloud.fingerprint(pool),
      running,
      queued: await coordinator.queuedCount(poolId),
      leased: await coordinator.leasedCount(poolId),
      conversations: {
        queued: await coordinator.queuedCount(poolId, "conversations"),
        leased: await coordinator.leasedCount(poolId, "conversations"),
      },
      waitingForLocal:
        pool.mode === "on-demand"
          ? await coordinator.localHeadStart(poolId)
          : 0,
    });

    // Containers to start go first to roles waiting on images of their
    // own, one per piece of work no container of that image has yet.
    const images =
      pool.mode === "on-demand" && actions.some((a) => a.kind === "start")
        ? await this.imagesToStart(pool, running)
        : [];
    for (const action of actions) {
      const image =
        action.kind === "start" && !action.warm ? images.shift() : undefined;
      pool = await this.run(pool, action, image);
      if (action.kind === "delete_resources") return actions;
    }
    await coordinator.setPoolResources(poolId, {
      running: running.filter((t) => !t.stopping).length,
      checkedAt: new Date().toISOString(),
    });
    if (actions.length > 0) {
      this.log("pool reconciled", {
        poolId,
        actions: actions.map((a) =>
          a.kind === "start" ? `start:${a.slot}` : a.kind,
        ),
      });
    }
    return actions;
  }

  /**
   * Roles' images with queued work and fewer containers than that work,
   * one entry per container wanted, the busiest image first.
   */
  private async imagesToStart(
    pool: PoolRecord,
    running: ReadonlyArray<RunningSlot>,
  ): Promise<Array<string>> {
    const queued = await this.options.coordinator.queuedImages(pool.poolId);
    const byArn = new Map(
      Object.entries(pool.resources.imageTaskDefinitions ?? {}).map(
        ([image, td]) => [td.arn, image],
      ),
    );
    const wanted: Array<[string, number]> = [];
    for (const [image, count] of queued) {
      const have = running.filter(
        (t) => !t.stopping && byArn.get(t.taskDefinitionArn) === image,
      ).length;
      if (count > have) wanted.push([image, count - have]);
    }
    return wanted
      .sort((a, b) => b[1] - a[1])
      .flatMap(([image, n]) => Array.from({ length: n }, () => image));
  }

  /** The task definition for a role's image, registered when missing or out of date. */
  private async imageTaskDefinition(
    pool: PoolRecord,
    image: string,
  ): Promise<{ pool: PoolRecord; arn: string }> {
    const { coordinator, cloud } = this.options;
    const fingerprint = cloud.fingerprint(pool, image);
    const known = pool.resources.imageTaskDefinitions?.[image];
    if (known && known.fingerprint === fingerprint) {
      return { pool, arn: known.arn };
    }
    const arn = await cloud.registerTaskDefinition(pool, pool.resources, image);
    const imageTaskDefinitions = {
      ...pool.resources.imageTaskDefinitions,
      [image]: { arn, fingerprint },
    };
    await coordinator.setPoolResources(pool.poolId, { imageTaskDefinitions });
    return {
      pool: {
        ...pool,
        resources: { ...pool.resources, imageTaskDefinitions },
      },
      arn,
    };
  }

  private async run(
    pool: PoolRecord,
    action: PoolAction,
    image?: string,
  ): Promise<PoolRecord> {
    const { coordinator, cloud } = this.options;
    const record = async (resources: PoolResources) => {
      await coordinator.setPoolResources(pool.poolId, resources);
      return { ...pool, resources: { ...pool.resources, ...resources } };
    };

    switch (action.kind) {
      case "ensure_access_point":
        return record(await cloud.ensureAccessPoint(pool));
      case "ensure_identities": {
        const existing = pool.resources.secretArn
          ? await cloud.readIdentities(pool.resources.secretArn)
          : {};
        const wanted = new Set(action.slots.map(String));
        const identities: Record<string, SlotIdentity> = {};
        for (const slot of wanted) {
          identities[slot] =
            existing[slot] ??
            (await coordinator.enrollSlot(pool.poolId, Number(slot), {
              protocol: PROTOCOL_VERSION,
              worker: "pool",
              adapters: {},
            }));
        }
        // Write the secret before revoking, so no container is left holding
        // only a revoked token.
        const secretArn = await cloud.writeIdentities(pool, identities);
        for (const [slot, identity] of Object.entries(existing)) {
          if (!wanted.has(slot)) {
            await coordinator
              .revokeWorker(identity.workerId)
              .catch(() => undefined);
          }
        }
        return record({
          secretArn,
          slotWorkers: Object.fromEntries(
            Object.entries(identities).map(([slot, i]) => [slot, i.workerId]),
          ),
        });
      }
      case "ensure_role":
        return record({
          roleArn: await cloud.ensureRole(pool, pool.resources),
        });
      case "register_task_definition":
        return record({
          taskDefinitionArn: await cloud.registerTaskDefinition(
            pool,
            pool.resources,
          ),
          fingerprint: cloud.fingerprint(pool),
        });
      case "start": {
        // A role's own image, or the pool's.
        const started = image
          ? await this.imageTaskDefinition(pool, image)
          : { pool, arn: pool.resources.taskDefinitionArn! };
        await cloud.runTask(
          started.pool,
          started.arn,
          action.slot,
          action.warm,
        );
        if (image) this.log("pool role image", { poolId: pool.poolId, image });
        return started.pool;
      }
      case "stop":
        await cloud.stopTask(action.taskArn, action.reason);
        return pool;
      case "delete_resources":
        await cloud.deleteResources(pool);
        await coordinator.deletePool(pool.poolId);
        return pool;
    }
  }

  private log(message: string, data?: Record<string, unknown>) {
    this.options.log?.(message, data);
  }
}
