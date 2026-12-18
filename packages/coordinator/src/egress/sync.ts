import { NetworkFirewallClient } from "@aws-sdk/client-network-firewall";
import { Route53ResolverClient } from "@aws-sdk/client-route53resolver";
import { S3Client } from "@aws-sdk/client-s3";
import { egressAllowlist, hostOf } from "@kado/protocol";
import type { Coordinator, PoolRecord } from "../coordinator";
import type { EgressControl } from "../regulated";
import type { MessageLogger } from "../substrate/utils/log";
import type { ProxyCredentials } from "./synchronization/credentials";
import { poolEntry, effectiveLists } from "./synchronization/lists";
import type { PoolList } from "./synchronization/lists";
import { syncTargets } from "./synchronization/targets";

/** What the CDK app tells the provisioner about egress enforcement. */
export interface EgressConfig {
  readonly mode: "proxy" | "firewall";
  /** False while logging only. */
  readonly enforce: boolean;
  readonly region: string;
  /** The Kado API, always reachable whatever its host. */
  readonly coordinatorUrl: string;
  /** Proxy mode: where Squid's rules and users files go. */
  readonly bucket?: string;
  readonly prefix: string;
  /** Firewall mode: the Network Firewall rule group to keep in step. */
  readonly ruleGroupArn?: string;
  /** The DNS Firewall's allowed domain list. */
  readonly dnsDomainListId?: string;
  /** Names the installation itself resolves, such as EFS and the proxy. */
  readonly dnsExtra: ReadonlyArray<string>;
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

const targetsFromEnv = (env: NodeJS.ProcessEnv) => ({
  bucket: env.KADO_EGRESS_BUCKET || undefined,
  prefix: env.KADO_EGRESS_PREFIX ?? "egress/",
  ruleGroupArn: env.KADO_EGRESS_RULE_GROUP_ARN || undefined,
  dnsDomainListId: env.KADO_EGRESS_DNS_LIST_ID || undefined,
  dnsExtra: list(env.KADO_EGRESS_DNS_EXTRA),
});

const modeFromEnv = (env: NodeJS.ProcessEnv) => {
  const mode = env.KADO_EGRESS_MODE;

  return mode === "proxy" || mode === "firewall" ? mode : undefined;
};

export const egressConfigFromEnv = (
  env: NodeJS.ProcessEnv = process.env,
): EgressConfig | undefined => {
  const mode = modeFromEnv(env);

  if (!mode) {
    return undefined;
  }

  return {
    mode,
    enforce: env.KADO_EGRESS_ENFORCE !== "0",
    region: env.AWS_REGION ?? "us-east-1",
    coordinatorUrl: env.KADO_COORDINATOR_URL ?? "",
    ...targetsFromEnv(env),
  };
};

/** A pool's basic-auth credentials for the proxy, kept in its secret. */
export type { ProxyCredentials };

/** An AWS client as the sync uses it; specs pass fakes. */
interface Sender {
  send(command: {
    constructor: { name: string };
    input: object;
  }): Promise<object>;
}

export interface EgressSyncOptions {
  readonly config: EgressConfig;
  readonly coordinator: {
    readonly pools: Pick<Coordinator["pools"], "list" | "ownersFor">;
    readonly guard: Pick<Coordinator["guard"], "egressForOwners">;
  };
  /** A pool's proxy credentials, made when missing; undefined before it has a secret. */
  readonly credentials?: (
    pool: PoolRecord,
  ) => Promise<ProxyCredentials | undefined>;
  /** Product egress controls consulted when building each pool's allowlist. */
  readonly egressControls?: ReadonlyArray<EgressControl>;
  /** Whether an owner's data is protected; defaults to false when unset. */
  readonly protectedOwner?: (owner: string) => boolean | Promise<boolean>;
  readonly s3?: Sender;
  readonly firewall?: Sender;
  readonly resolver?: Sender;
  readonly log?: MessageLogger;
}

/**
 * Keeps the enforcement points in step with the egress allowlist: Squid's
 * rules and users files in S3 (proxy mode), the Network Firewall rule
 * group (firewall mode), and the DNS Firewall's domain list (both). Each
 * target is compared with what's there and written only when it differs,
 * so it runs on every provisioner pass and whenever a Kado org's list
 * changes.
 */
export class EgressSync {
  private readonly s3: Sender;
  private readonly firewall: Sender;
  private readonly resolver: Sender;

  public constructor(private readonly options: EgressSyncOptions) {
    const region = options.config.region;
    this.s3 = options.s3 ?? new S3Client({ region });
    this.firewall = options.firewall ?? new NetworkFirewallClient({ region });
    this.resolver = options.resolver ?? new Route53ResolverClient({ region });
  }

  /** The base list for this installation: Kado's own API host included. */
  public base(): Array<string> {
    const host = hostOf(this.options.config.coordinatorUrl);

    return egressAllowlist(host ? [host] : []);
  }

  /** Each active pool's whole list: the base and its Kado orgs' extra hosts. */
  public async poolLists(): Promise<PoolList[]> {
    const base = this.base();
    const out: PoolList[] = [];

    for (const pool of await this.options.coordinator.pools.list()) {
      out.push(...(await poolEntry(this.options, pool, base)));
    }

    return out;
  }

  /** Brings every target in line. Returns which ones it wrote. */
  public async sync(): Promise<Array<string>> {
    const lists = await effectiveLists(
      this.options,
      this.base(),
      await this.poolLists(),
    );

    return syncTargets(this.options, lists, {
      s3: this.s3,
      firewall: this.firewall,
      resolver: this.resolver,
    });
  }
}
