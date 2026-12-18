import { checkEgress } from "../../regulated";
import type { EgressRequest } from "../../regulated";
import type { EgressSyncOptions } from "../sync";

type OwnerScope = Pick<EgressRequest, "owner" | "protectedData">;

async function allowedHosts(
  options: EgressSyncOptions,
  scopes: OwnerScope[],
  { host, poolId }: { host: string; poolId?: string },
) {
  const controls = options.egressControls ?? [];
  let allowed = true;

  async function checkScope({ owner, protectedData }: OwnerScope) {
    const verdict = await checkEgress(controls, {
      owner,
      host,
      purpose: "allowlist",
      protectedData,
    });

    allowed = verdict.allow;

    if (!verdict.allow) {
      const refusal = { owner, host, reason: verdict.reason };
      options.log?.(
        "egress host refused",
        poolId ? { poolId, ...refusal } : refusal,
      );
    }
  }

  // Every owner must allow the host. Stop on the first refusal.
  for (let i = 0; allowed && i < scopes.length; i++) {
    await checkScope(scopes[i]);
  }

  return allowed ? [host] : [];
}

async function ownerScopes(
  options: EgressSyncOptions,
  owners: readonly string[],
): Promise<OwnerScope[]> {
  return owners.length
    ? await Promise.all(
        owners.map(async (owner) => ({
          owner,
          protectedData: (await options.protectedOwner?.(owner)) ?? false,
        })),
      )
    : [{ owner: "", protectedData: false }];
}

export async function filterHosts(
  options: EgressSyncOptions,
  hosts: readonly string[],
  { owners, poolId }: { owners: readonly string[]; poolId?: string },
) {
  if (!options.egressControls?.length) {
    return [...hosts];
  }

  const scopes = await ownerScopes(options, owners);
  const kept: string[] = [];

  for (const host of hosts) {
    kept.push(...(await allowedHosts(options, scopes, { host, poolId })));
  }

  return kept;
}
