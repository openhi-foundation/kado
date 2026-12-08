import { createHash } from "node:crypto";
import {
  DescribeRuleGroupCommand,
  NetworkFirewallClient,
  UpdateRuleGroupCommand,
} from "@aws-sdk/client-network-firewall";
import {
  ListFirewallDomainsCommand,
  Route53ResolverClient,
  UpdateFirewallDomainsCommand,
} from "@aws-sdk/client-route53resolver";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  dnsFirewallDomains,
  egressAllowlist,
  hostOf,
  renderSquidRules,
  suricataRules,
  type SquidPool,
} from "@kado/protocol";
import type { Coordinator, PoolRecord } from "../coordinator";
import { md5Crypt, stableSalt } from "./crypt";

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

export const egressConfigFromEnv = (
  env: NodeJS.ProcessEnv = process.env,
): EgressConfig | undefined => {
  const mode = env.KADO_EGRESS_MODE;
  if (mode !== "proxy" && mode !== "firewall") return undefined;
  const list = (value: string | undefined) =>
    (value ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  return {
    mode,
    enforce: env.KADO_EGRESS_ENFORCE === "1",
    region: env.AWS_REGION ?? "us-east-1",
    coordinatorUrl: env.KADO_COORDINATOR_URL ?? "",
    bucket: env.KADO_EGRESS_BUCKET || undefined,
    prefix: env.KADO_EGRESS_PREFIX ?? "egress/",
    ruleGroupArn: env.KADO_EGRESS_RULE_GROUP_ARN || undefined,
    dnsDomainListId: env.KADO_EGRESS_DNS_LIST_ID || undefined,
    dnsExtra: list(env.KADO_EGRESS_DNS_EXTRA),
  };
};

/** A pool's basic-auth credentials for the proxy, kept in its secret. */
export interface ProxyCredentials {
  readonly user: string;
  readonly password: string;
}

/** An AWS client as the sync uses it; specs pass fakes. */
interface Sender {
  send(command: unknown): Promise<unknown>;
}

export interface EgressSyncOptions {
  readonly config: EgressConfig;
  readonly coordinator: Pick<
    Coordinator,
    "listPools" | "poolOwners" | "egressForOwners"
  >;
  /** A pool's proxy credentials, made when missing; undefined before it has a secret. */
  readonly credentials?: (
    pool: PoolRecord,
  ) => Promise<ProxyCredentials | undefined>;
  readonly s3?: Sender;
  readonly firewall?: Sender;
  readonly resolver?: Sender;
  readonly log?: (message: string, data?: Record<string, unknown>) => void;
}

const fingerprintOf = (body: string) =>
  createHash("sha256").update(body).digest("hex").slice(0, 32);

const errorName = (error: unknown) =>
  (error as { name?: string } | undefined)?.name ?? "";

const statusOf = (error: unknown) =>
  (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;

/** The most domains one UpdateFirewallDomains call takes. */
const DNS_DOMAINS_PER_CALL = 1000;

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
  public async poolLists(): Promise<
    Array<{ pool: PoolRecord; hosts: Array<string> }>
  > {
    const { coordinator } = this.options;
    const base = this.base();
    const out: Array<{ pool: PoolRecord; hosts: Array<string> }> = [];
    for (const pool of await coordinator.listPools()) {
      if (pool.status !== "active") continue;
      const extra = await coordinator.egressForOwners(
        await coordinator.poolOwners(pool.poolId),
      );
      out.push({ pool, hosts: egressAllowlist([...base, ...extra]) });
    }
    return out;
  }

  /** Brings every target in line. Returns which ones it wrote. */
  public async sync(): Promise<Array<string>> {
    const { config } = this.options;
    const lists = await this.poolLists();
    const union = egressAllowlist([
      ...this.base(),
      ...lists.flatMap((l) => l.hosts),
    ]);
    const changed: Array<string> = [];
    const failed: Array<{ target: string; error: unknown }> = [];
    // Each target on its own: one that fails mustn't keep the others
    // stale, so the DNS list is written even when S3 refuses.
    const step = async (target: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        failed.push({ target, error });
        this.log("egress allowlist sync failed", {
          target,
          error: errorName(error) || String(error),
        });
      }
    };
    if (config.mode === "proxy" && config.bucket) {
      await step("proxy", async () => {
        changed.push(...(await this.syncProxy(lists)));
      });
    }
    if (config.mode === "firewall" && config.ruleGroupArn) {
      await step("firewall", async () => {
        if (await this.syncFirewall(union)) changed.push("firewall");
      });
    }
    if (config.dnsDomainListId) {
      await step("dns", async () => {
        if (await this.syncDns(union)) changed.push("dns");
      });
    }
    if (changed.length) {
      this.log("egress allowlist synced", {
        changed,
        pools: lists.length,
        hosts: union.length,
      });
    }
    if (failed.length) {
      throw new AggregateError(
        failed.map((f) => f.error),
        `egress allowlist sync failed for ${failed.map((f) => f.target).join(", ")}`,
      );
    }
    return changed;
  }

  private async syncProxy(
    lists: ReadonlyArray<{ pool: PoolRecord; hosts: Array<string> }>,
  ): Promise<Array<string>> {
    const { config } = this.options;
    const pools: Array<SquidPool> = [];
    const users: Array<string> = [];
    for (const { pool, hosts } of lists) {
      const credentials = await this.options.credentials?.(pool);
      if (!credentials) continue;
      pools.push({ user: credentials.user, hosts });
      users.push(
        `${credentials.user}:${md5Crypt(credentials.password, stableSalt(`${credentials.user}:${credentials.password}`))}`,
      );
    }
    const files: Array<[string, string]> = [
      // Users first, so a new pool's user is there when its rules load.
      ["users", `${users.sort().join("\n")}\n`],
      [
        "rules.conf",
        renderSquidRules({ enforce: config.enforce, base: this.base(), pools }),
      ],
    ];
    const written: Array<string> = [];
    for (const [name, body] of files) {
      if (await this.putIfChanged(`${config.prefix}${name}`, body)) {
        written.push(`proxy:${name}`);
      }
    }
    return written;
  }

  private async putIfChanged(key: string, body: string): Promise<boolean> {
    const bucket = this.options.config.bucket!;
    const fingerprint = fingerprintOf(body);
    try {
      const head = (await this.s3.send(
        new HeadObjectCommand({ Bucket: bucket, Key: key }),
      )) as { Metadata?: Record<string, string> };
      if (head.Metadata?.fingerprint === fingerprint) return false;
    } catch (error) {
      const status = statusOf(error);
      const name = errorName(error);
      // HEAD has no body, so S3 answers a missing key with 404, or with
      // 403 when the caller can't list the bucket. Either way there's
      // nothing to compare with, so write it.
      if (status === 403 || name === "Forbidden" || name === "AccessDenied") {
        this.log("egress file can't be read; writing it", { key, status });
      } else if (status !== 404 && !["NotFound", "NoSuchKey"].includes(name)) {
        throw error;
      }
    }
    await this.s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: "text/plain",
        Metadata: { fingerprint },
      }),
    );
    return true;
  }

  private async syncFirewall(list: ReadonlyArray<string>): Promise<boolean> {
    const arn = this.options.config.ruleGroupArn!;
    const rules = suricataRules(list);
    const current = (await this.firewall.send(
      new DescribeRuleGroupCommand({ RuleGroupArn: arn }),
    )) as {
      UpdateToken?: string;
      RuleGroup?: {
        RulesSource?: { RulesString?: string };
        [key: string]: unknown;
      };
    };
    if (current.RuleGroup?.RulesSource?.RulesString === rules) return false;
    await this.firewall.send(
      new UpdateRuleGroupCommand({
        RuleGroupArn: arn,
        UpdateToken: current.UpdateToken,
        Type: "STATEFUL",
        RuleGroup: {
          ...current.RuleGroup,
          RulesSource: { RulesString: rules },
        },
      }),
    );
    return true;
  }

  private async syncDns(list: ReadonlyArray<string>): Promise<boolean> {
    const { config } = this.options;
    const id = config.dnsDomainListId!;
    const wanted = dnsFirewallDomains(list, { extra: config.dnsExtra });
    const have: Array<string> = [];
    let next: string | undefined;
    do {
      const page = (await this.resolver.send(
        new ListFirewallDomainsCommand({
          FirewallDomainListId: id,
          MaxResults: 1000,
          NextToken: next,
        }),
      )) as { Domains?: Array<string>; NextToken?: string };
      have.push(...(page.Domains ?? []));
      next = page.NextToken;
    } while (next);
    const normal = (d: string) => d.toLowerCase().replace(/\.$/, "");
    const current = [...new Set(have.map(normal))].sort();
    if (JSON.stringify(current) === JSON.stringify(wanted)) return false;
    if (wanted.length > DNS_DOMAINS_PER_CALL) {
      this.log("egress DNS list too long; keeping the first domains", {
        domains: wanted.length,
      });
    }
    await this.resolver.send(
      new UpdateFirewallDomainsCommand({
        FirewallDomainListId: id,
        Operation: "REPLACE",
        Domains: wanted.slice(0, DNS_DOMAINS_PER_CALL),
      }),
    );
    return true;
  }

  private log(message: string, data?: Record<string, unknown>) {
    this.options.log?.(message, data);
  }
}
