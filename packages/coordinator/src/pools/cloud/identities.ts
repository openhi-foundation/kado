import { PROTOCOL_VERSION } from "@kado/protocol";
import type { PoolRecord } from "../../substrate/types/org";
import type { ProvisionerOptions, SlotIdentity } from "../provisioner";

export async function ensureIdentities(
  { cloud, pools, revokeWorker, log }: ProvisionerOptions,
  pool: PoolRecord,
  slots: readonly number[],
) {
  const existing = pool.resources.secretArn
    ? await cloud.readIdentities(pool.resources.secretArn)
    : {};

  const wanted = new Set(slots.map(String));
  const identities: Record<string, SlotIdentity> = {};

  const enroll = async (slot: string) => {
    identities[slot] =
      existing[slot] ??
      (await pools.enrollSlot(pool.poolId, Number(slot), {
        protocol: PROTOCOL_VERSION,
        worker: "pool",
        adapters: {},
      }));
  };

  for (const slot of wanted) {
    await enroll(slot);
  }

  // Write the secret before revoking, so no container is left holding
  // only a revoked token.
  const secretArn = await cloud.writeIdentities(pool, identities);

  for (const [slot, identity] of Object.entries(existing).filter(
    ([key]) => !wanted.has(key),
  )) {
    await revokeWorker(identity.workerId).catch(() =>
      log?.("pool worker revocation failed", { poolId: pool.poolId, slot }),
    );
  }

  return {
    secretArn,
    slotWorkers: Object.fromEntries(
      Object.entries(identities).map(([slot, i]) => [slot, i.workerId]),
    ),
  };
}
