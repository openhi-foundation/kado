import type { PoolRecord, PoolResources } from "../../substrate/types/org";
import type { PoolAction, RunningSlot } from "../plan";
import type { ProvisionerOptions } from "../provisioner";
import { ensureIdentities } from "./identities";

/**
 * Roles' images with queued work and fewer containers than that work,
 * one entry per container wanted, the busiest image first.
 */
export async function imagesToStart(
  options: ProvisionerOptions,
  {
    pool,
    running,
    actions,
  }: { pool: PoolRecord; running: RunningSlot[]; actions: PoolAction[] },
) {
  if (pool.mode !== "on-demand" || !actions.some((a) => a.kind === "start")) {
    return [];
  }

  const queued = await options.queuedImages(pool.poolId);

  const byArn = new Map(
    Object.entries(pool.resources.imageTaskDefinitions ?? {}).map(
      ([image, td]) => [td.arn, image],
    ),
  );

  const wanted: Array<[string, number]> = [];
  queued.forEach((count, image) => {
    const have = running.filter(
      (t) => !t.stopping && byArn.get(t.taskDefinitionArn) === image,
    ).length;

    if (count > have) {
      wanted.push([image, count - have]);
    }
  });

  return wanted
    .toSorted((a, b) => b[1] - a[1])
    .flatMap(([image, n]) => Array.from({ length: n }, () => image));
}

/** Persist each resource before the next action sees it. */
export class PoolPass {
  constructor(
    private readonly options: ProvisionerOptions,
    private pool: PoolRecord,
  ) {}

  private async record(resources: PoolResources) {
    const { pool } = this;
    await this.options.pools.setResources(pool.poolId, resources);
    this.pool = { ...pool, resources: { ...pool.resources, ...resources } };
  }

  /** The task definition for a role's image, registered when missing or out of date. */
  private async imageTaskDefinition(image: string) {
    const { pool } = this;
    const { cloud } = this.options;
    const fingerprint = cloud.fingerprint(pool, image);
    const known = pool.resources.imageTaskDefinitions?.[image];

    if (known && known.fingerprint === fingerprint) {
      return known.arn;
    }

    const arn = await cloud.registerTaskDefinition(pool, pool.resources, image);

    const imageTaskDefinitions = {
      ...pool.resources.imageTaskDefinitions,
      [image]: { arn, fingerprint },
    };

    await this.record({ imageTaskDefinitions });

    return arn;
  }

  private async start(
    action: Extract<PoolAction, { kind: "start" }>,
    image?: string,
  ) {
    const arn = image
      ? await this.imageTaskDefinition(image)
      : this.pool.resources.taskDefinitionArn;

    if (!arn) {
      throw new Error(`missing task definition for pool ${this.pool.poolId}`);
    }

    await this.options.cloud.runTask(this.pool, arn, action.slot, action.warm);

    if (image) {
      this.options.log?.("pool role image", {
        poolId: this.pool.poolId,
        image,
      });
    }
  }

  public async run(action: PoolAction, images: string[]): Promise<void> {
    const { pool } = this;
    const { cloud, pools } = this.options;

    switch (action.kind) {
      case "start":
        return this.start(action, action.warm ? undefined : images.shift());
      case "stop":
        return cloud.stopTask(action.taskArn, action.reason);
      case "delete_resources":
        await cloud.deleteResources(pool);

        return pools.delete(pool.poolId);
      default:
        return this.provision(action);
    }
  }

  private async provision(
    action: Exclude<
      PoolAction,
      { kind: "start" | "stop" | "delete_resources" }
    >,
  ) {
    const { pool } = this;
    const { cloud } = this.options;

    switch (action.kind) {
      case "ensure_access_point":
        return this.record(await cloud.ensureAccessPoint(pool));
      case "ensure_identities":
        return this.record(
          await ensureIdentities(this.options, pool, action.slots),
        );
      case "ensure_role":
        return this.record({
          roleArn: await cloud.ensureRole(pool, pool.resources),
        });
      case "register_task_definition":
        return this.record({
          taskDefinitionArn: await cloud.registerTaskDefinition(
            pool,
            pool.resources,
          ),
          fingerprint: cloud.fingerprint(pool),
        });
    }
  }
}
