import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { EgressSync, egressConfigFromEnv } from "../egress";
import { AwsPoolCloud, poolConfigFromEnv, Provisioner } from "../pools";
import { getCoordinator } from "./runtime";

let provisioner: Provisioner | undefined;
let cloud: AwsPoolCloud | undefined;
let egress: EgressSync | null | undefined;

const log = (message: string, data?: Record<string, unknown>) =>
  console.log(JSON.stringify({ msg: message, ...data }));

const getCloud = () => {
  cloud ??= new AwsPoolCloud(poolConfigFromEnv());
  return cloud;
};

const getProvisioner = () => {
  provisioner ??= new Provisioner({
    coordinator: getCoordinator(),
    cloud: getCloud(),
    log,
  });
  return provisioner;
};

/** The egress allowlist sync, when the installation enforces one. */
const getEgress = (): EgressSync | undefined => {
  if (egress === undefined) {
    const config = egressConfigFromEnv();
    egress = config
      ? new EgressSync({
          config,
          coordinator: getCoordinator(),
          credentials: (pool) => getCloud().proxyCredentials(pool),
          log,
        })
      : null;
  }
  return egress ?? undefined;
};

/**
 * Runs the pool provisioner: for each pool that just got queued work (table
 * stream), and for every pool once a minute (schedule). A lock in the table
 * keeps passes one at a time, so two never start the same slot.
 *
 * The egress allowlist is brought in step first on every scheduled pass,
 * so a pool's proxy credentials exist before its containers start, and
 * whenever a Kado org or an owner record changes.
 */
export const handler = async (event: Partial<DynamoDBStreamEvent>) => {
  const coordinator = getCoordinator();
  const owner = await coordinator.acquireLock("pools", 110_000, 20_000);
  if (!owner) {
    console.log(JSON.stringify({ msg: "pool provisioner busy; skipping" }));
    return;
  }
  try {
    await provision(event);
  } finally {
    await coordinator.releaseLock("pools", owner);
  }
};

const syncEgress = async () => {
  try {
    await getEgress()?.sync();
  } catch (error) {
    // The proxy keeps its last rules; the next pass tries again.
    log("egress sync failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const provision = async (event: Partial<DynamoDBStreamEvent>) => {
  if (!event.Records) {
    await syncEgress();
    await getProvisioner().reconcileAll();
    return;
  }
  const pools = new Set<string>();
  let egressChanged = false;
  for (const record of event.Records) {
    const image = record.dynamodb?.NewImage;
    if (!image) continue;
    const item = unmarshall(image as Record<string, AttributeValue>);
    if (item.type === "assignment" && item.state === "queued" && item.poolId) {
      pools.add(String(item.poolId));
    }
    if (item.type === "kado_org" || item.type === "owner") egressChanged = true;
  }
  if (egressChanged) {
    getCoordinator().kadoOrgs.forget();
    await syncEgress();
  }
  for (const poolId of pools) await getProvisioner().reconcile(poolId);
};
