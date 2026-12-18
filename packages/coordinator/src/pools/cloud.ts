import { z } from "zod";
import type { PoolRecord, PoolResources } from "../substrate/types/org";
import type { RunningSlot } from "./plan";

/** One slot's worker identity, as kept in the pool's secret. */
export const SlotIdentity = z.object({
  workerId: z.string(),
  token: z.string(),
});
export type SlotIdentity = z.infer<typeof SlotIdentity>;

/**
 * The compute side of pools: containers and the resources they need. The
 * provisioner only decides; a cloud adapter does. Tests use a fake that
 * records calls.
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
