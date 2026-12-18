import type { EgressSyncOptions } from "../sync";
import type { effectiveLists } from "./lists";
import { AwsFailure, syncProxy } from "./proxy";
import { syncFirewall, syncDns } from "./firewall";

type Clients = Required<
  Pick<EgressSyncOptions, "s3" | "firewall" | "resolver">
>;

function syncBatch(options: EgressSyncOptions) {
  const changed: string[] = [];
  const failures: Array<{ target: string; error: unknown }> = [];

  // Each target gets its turn even if an earlier one failed.
  async function step(target: string, run: () => Promise<string[]>) {
    try {
      changed.push(...(await run()));
    } catch (error) {
      failures.push({ target, error });
      const name = AwsFailure.safeParse(error).data?.name;
      options.log?.("egress allowlist sync failed", {
        target,
        error: name || String(error),
      });
    }
  }

  function finish() {
    if (failures.length) {
      throw new AggregateError(
        failures.map(({ error }) => error),
        `egress allowlist sync failed for ${failures.map(({ target }) => target).join(", ")}`,
      );
    }

    return changed;
  }

  return { step, changed, finish };
}

export async function syncTargets(
  options: EgressSyncOptions,
  lists: Awaited<ReturnType<typeof effectiveLists>>,
  clients: Clients,
) {
  const { step, changed, finish } = syncBatch(options);

  async function enforce() {
    const { config } = options;
    const { bucket, ruleGroupArn } = config;

    if (config.mode === "proxy" && bucket) {
      await step("proxy", () =>
        syncProxy(options, lists, { s3: clients.s3, bucket }),
      );
    }

    if (config.mode === "firewall" && ruleGroupArn) {
      await step("firewall", () =>
        syncFirewall(clients.firewall, ruleGroupArn, lists.union),
      );
    }
  }

  await enforce();
  const { dnsDomainListId } = options.config;

  if (dnsDomainListId) {
    await step("dns", () =>
      syncDns(options, lists.union, {
        resolver: clients.resolver,
        id: dnsDomainListId,
      }),
    );
  }

  if (changed.length) {
    options.log?.("egress allowlist synced", {
      changed,
      pools: lists.lists.length,
      hosts: lists.union.length,
    });
  }

  return finish();
}
