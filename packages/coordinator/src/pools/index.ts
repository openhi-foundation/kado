/**
 * The compute-pool surface a cloud adapter needs: the provisioner's cloud
 * contract, the pool records it acts on, and the image rules pools share.
 */
export { SlotIdentity, type PoolCloud } from "./cloud";
export { poolImageError, POOL_IMAGE } from "./images";
export { type PoolAction, type PoolState, planPool } from "./plan";
export { Provisioner, type ProvisionerOptions } from "./provisioner";
export type { RunningSlot } from "./plan";
export type { PoolRecord, PoolResources } from "../substrate/types/org";
export type { ProxyCredentials } from "../egress/sync";
