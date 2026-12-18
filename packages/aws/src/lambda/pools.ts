import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBStreamEvent } from "aws-lambda";
import {
  createEgressSync,
  egressConfigFromEnv,
  egressControlsVersion,
  syncEgress,
  type EgressSync,
} from "@kado/coordinator/egress";
import { Provisioner } from "@kado/coordinator/pools";
import { getCoordinator } from "@kado/coordinator/runtime";
import { AwsPoolCloud, poolConfigFromEnv } from "../pools";

let provisioner: Provisioner | undefined;

let cloud: AwsPoolCloud | undefined;

const log = (message: string, data?: Record<string, unknown>) =>
  console.log(JSON.stringify({ msg: message, ...data }));

const getCloud = () => (cloud ??= new AwsPoolCloud(poolConfigFromEnv()));

const getProvisioner = () => {
  const c = getCoordinator();

  return (provisioner ??= new Provisioner({
    pools: c.pools,
    revokeWorker: (id) => c.revokeWorker(id),
    localHeadStart: (id) => c.localHeadStart(id),
    queuedImages: (id) => c.queuedImages(id),
    cloud: getCloud(),
    log,
  }));
};

/**
 * A lazily built EgressSync, rebuilt when product controls are installed
 * again. The Lambda caches the sync across invocations; without this the
 * installation would keep the controls from its first pass.
 */
export const cachedEgress = (
  load: () => EgressSync | undefined,
): (() => EgressSync | undefined) => {
  let cached: { version: number; sync: EgressSync | undefined } | undefined;

  return () => {
    const version = egressControlsVersion();

    if (cached?.version !== version) {
      cached = { version, sync: load() };
    }

    return cached.sync;
  };
};

/** The egress allowlist sync, when the installation enforces one. */
const getEgress = cachedEgress(() =>
  egressConfigFromEnv()
    ? createEgressSync({
        coordinator: getCoordinator(),
        credentials: (p) => getCloud().proxyCredentials(p),
      })
    : undefined,
);

const isQueuedAssignment = (item: ReturnType<typeof unmarshall>) =>
  item.type === "assignment" && item.state === "queued" && Boolean(item.poolId);

const applyStreamRecord = (
  record: NonNullable<DynamoDBStreamEvent["Records"]>[number],
  pools: Set<string>,
): boolean => {
  const image = record.dynamodb?.NewImage;

  if (!image) {
    return false;
  }

  // SAFETY: Lambda DynamoDB stream NewImage values match unmarshall's AttributeValue map.
  const item = unmarshall(image as Record<string, AttributeValue>);

  if (isQueuedAssignment(item)) {
    pools.add(String(item.poolId));
  }

  return item.type === "kado_org" || item.type === "owner";
};

const provision = async (event: Partial<DynamoDBStreamEvent>) => {
  if (!event.Records) {
    await syncEgress(getEgress());
    await getProvisioner().reconcileAll();

    return;
  }

  const pools = new Set<string>();
  const changed = event.Records.map((r) => applyStreamRecord(r, pools));

  if (changed.some(Boolean)) {
    getCoordinator().kadoOrgs.forget();
    await syncEgress(getEgress());
  }

  for (const poolId of pools) {
    await getProvisioner().reconcile(poolId);
  }
};

/**
 * Runs the pool provisioner: for each pool that just got queued work (table
 * stream), and for every pool once a minute (schedule). A lock in the table
 * keeps passes one at a time, so two never start the same slot.
 */
export const handler = async (event: Partial<DynamoDBStreamEvent>) => {
  const coordinator = getCoordinator();
  const owner = await coordinator.acquireLock("pools", 110_000, 20_000);

  if (!owner) {
    log("pool provisioner busy; skipping");

    return;
  }

  try {
    await provision(event);
  } finally {
    await coordinator.releaseLock("pools", owner);
  }
};
