import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { HEADERS, PoolSettings, PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  Coordinator,
  CoordinatorError,
  createDocumentClient,
  createTable,
  EgressSync,
  egressConfigFromEnv,
  FileArtifactStore,
  key,
  LOCAL_AWS_CONFIG,
  sha512Crypt,
  stableSalt,
  Router,
  startDynamoDbLocal,
} from "../src";
import type {
  DynamoDbLocal,
  EgressConfig,
  EgressControl,
  EgressRequest,
  PoolRecord,
} from "../src";
import {
  createEgressSync,
  installEgressControls,
  syncEgress,
} from "../src/egress/runtime";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const versions = { protocol: PROTOCOL_VERSION, worker: "test", adapters: {} };

/** Two pools: acme's Kado org has extra hosts, globex's has none. */
const installation = async () => {
  const tableName = `kado-egress-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const c = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });
  await c.pools.put("acme", PoolSettings.parse({ mode: "on-demand" }));
  await c.pools.put("globex", PoolSettings.parse({ mode: "on-demand" }));
  await c.pools.assignOwner("acme-co", "acme");
  await c.pools.assignOwner("globex", "globex");
  await c.kadoOrgs.create({ id: "acme", name: "Acme" });
  await c.connectKadoOrg(
    "acme",
    { provider: "github", accountId: "acme-co" },
    "admin",
  );
  await c.setKadoOrgEgress("acme", { add: ["qa.acme.example"] });
  return c;
};

/** Records each command a fake AWS client gets, answering with `reply`. */
const fakeClient = (
  reply: (name: string, input: Record<string, unknown>) => object,
) => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  return {
    sent,
    send: async (command: { constructor: { name: string }; input: object }) => {
      const input = command.input as Record<string, unknown>;
      sent.push({ name: command.constructor.name, input });
      return reply(command.constructor.name, input);
    },
  };
};

/**
 * The error the AWS SDK throws for a HEAD that S3 refuses. HEAD has no
 * body, so the SDK names it by status: NotFound for 404, Forbidden for
 * 403, which is what a missing key gets without s3:ListBucket.
 */
const headError = (status: 403 | 404 | 500) =>
  Object.assign(new Error("UnknownError"), {
    name:
      status === 404
        ? "NotFound"
        : status === 403
          ? "Forbidden"
          : "InternalError",
    $fault: status === 500 ? "server" : "client",
    $metadata: { httpStatusCode: status },
  });

/**
 * A bucket that keeps what's put and answers HeadObject with its metadata.
 * `missing` is how it answers a key it doesn't have: 404 with
 * s3:ListBucket, 403 without.
 */
const fakeBucket = (missing: 403 | 404 | 500 = 404) => {
  const objects = new Map<string, { body: string; fingerprint: string }>();
  const client = fakeClient((name, input) => {
    const objectKey = String(input.Key);
    if (name === "HeadObjectCommand") {
      const object = objects.get(objectKey);
      if (!object) throw headError(missing);
      return { Metadata: { fingerprint: object.fingerprint } };
    }
    objects.set(objectKey, {
      body: String(input.Body),
      fingerprint: (input.Metadata as { fingerprint: string }).fingerprint,
    });
    return {};
  });
  return { client, objects };
};

const config = (overrides: Partial<EgressConfig> = {}): EgressConfig => ({
  mode: "proxy",
  enforce: true,
  region: "us-east-1",
  coordinatorUrl: "https://api.dev.kado.example",
  bucket: "rules",
  prefix: "egress/",
  dnsDomainListId: "rslvr-fdl-1",
  dnsExtra: ["*.efs.us-east-1.amazonaws.com"],
  ...overrides,
});

const credentialsFor = (pool: PoolRecord) =>
  Promise.resolve({
    user: `pool-${pool.poolId}`,
    password: `test-password-${pool.poolId}`,
  });

describe("sha512-crypt for Squid's users file", () => {
  it("matches the standard algorithm", () => {
    // openssl passwd -6 -salt saltsalt password
    expect(sha512Crypt("password", "saltsalt")).toBe(
      "$6$saltsalt$qFmFH.bQmmtXzyBY0s9v7Oicd2z4XSIecDzlB5KiA2/jctKu9YterLp8wwnSq.qc.eoxqOmSuNp2xS0ktL3nh/",
    );
  });

  it("writes $6$ entries Squid-style verification accepts", () => {
    const password = "a-long-random-pool-password-0123456789";
    const entry = sha512Crypt(password, stableSalt("pool-1:secret"));
    expect(entry).toMatch(/^\$6\$[./0-9A-Za-z]{8}\$[./0-9A-Za-z]{86}$/);
    // crypt(3) verification: hash the candidate with the stored salt.
    const salt = entry.split("$")[2];
    expect(sha512Crypt(password, salt)).toBe(entry);
    expect(sha512Crypt("wrong", salt)).not.toBe(entry);
  });

  it("handles passwords shorter and longer than one hash block", () => {
    // openssl passwd -6 -salt 0123456789abcdef <password>
    expect(sha512Crypt("x".repeat(63), "0123456789abcdef")).toBe(
      "$6$0123456789abcdef$d93jJ/TiHggjf0uUF742LRYWO09EdhYCT8y6zdQuFl8Dc4d/GaJxI/l7mSclUiy.uFzTHGZXb02QsgDuDtZGy/",
    );
    expect(sha512Crypt("x".repeat(65), "0123456789abcdef")).toBe(
      "$6$0123456789abcdef$ci5XGCFOSR0YoEaPZSAeXyqNZuZ8zdpnCX2qZi6cRWnl1PRJzRUItBAtQ06b.K9x3maCUeeLqLvbWsGwZULH61",
    );
  });
});

describe("the egress settings the provisioner reads", () => {
  it("is off without a mode, and reads every target when there is one", () => {
    expect(egressConfigFromEnv({})).toBeUndefined();
    expect(egressConfigFromEnv({ KADO_EGRESS_MODE: "open" })).toBeUndefined();
    expect(
      egressConfigFromEnv({
        KADO_EGRESS_MODE: "firewall",
        KADO_EGRESS_ENFORCE: "1",
        AWS_REGION: "us-west-2",
        KADO_EGRESS_RULE_GROUP_ARN: "arn:rg",
        KADO_EGRESS_DNS_LIST_ID: "fdl",
        KADO_EGRESS_DNS_EXTRA: "a.example, b.example",
      }),
    ).toMatchObject({
      mode: "firewall",
      enforce: true,
      region: "us-west-2",
      ruleGroupArn: "arn:rg",
      dnsDomainListId: "fdl",
      dnsExtra: ["a.example", "b.example"],
    });
  });
});

describe("keeping the egress allowlist in step", () => {
  it("gives each pool the base list, Kado's own API and its Kado org's hosts", async () => {
    const c = await installation();
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      s3: fakeClient(() => ({})),
      resolver: fakeClient(() => ({})),
    });
    const lists = Object.fromEntries(
      (await sync.poolLists()).map((l) => [l.pool.poolId, l.hosts]),
    );
    expect(lists.acme).toContain("qa.acme.example");
    expect(lists.acme).toContain("api.dev.kado.example");
    expect(lists.acme).toContain("github.com");
    expect(lists.globex).not.toContain("qa.acme.example");
    expect(lists.globex).toContain("api.dev.kado.example");
  });

  it("writes Squid's users and rules once, and again only when a list changes", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const resolver = fakeClient((name) =>
      name === "ListFirewallDomainsCommand" ? { Domains: [] } : {},
    );
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
    });
    expect(await sync.sync()).toEqual([
      "proxy:users",
      "proxy:rules.conf",
      "dns",
    ]);
    const users = bucket.objects.get("egress/users")!.body;
    expect(users).toMatch(/^pool-acme:\$6\$[^$]+\$\S+\npool-globex:\$6\$/);
    // Only hashes: never the password itself.
    expect(users).not.toContain("test-password");
    const rules = bucket.objects.get("egress/rules.conf")!.body;
    expect(rules).toContain("acl kado_user_1 proxy_auth pool-acme");
    expect(rules).toContain("^qa\\.acme\\.example$");
    expect(rules).toContain("http_access deny all");

    // Nothing changed: HeadObject only, no writes.
    const puts = () =>
      bucket.client.sent.filter((s) => s.name === "PutObjectCommand").length;
    expect(puts()).toBe(2);
    await sync.sync();
    expect(puts()).toBe(2);

    await c.setKadoOrgEgress("acme", { add: ["api.vendor.example"] });
    c.kadoOrgs.forget();
    await sync.sync();
    expect(puts()).toBe(3);
    expect(bucket.objects.get("egress/rules.conf")!.body).toContain(
      "^api\\.vendor\\.example$",
    );
  });

  it("writes the files on the first deploy when S3 answers a missing key with 403", async () => {
    const c = await installation();
    const bucket = fakeBucket(403);
    const logged: Array<string> = [];
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver: fakeClient((name) =>
        name === "ListFirewallDomainsCommand" ? { Domains: [] } : {},
      ),
      log: (message) => logged.push(message),
    });
    expect(await sync.sync()).toEqual([
      "proxy:users",
      "proxy:rules.conf",
      "dns",
    ]);
    expect(bucket.objects.get("egress/rules.conf")!.body).toContain(
      "http_access deny all",
    );
    expect(logged).toContain("egress file can't be read; writing it");
  });

  it("still writes the DNS list when S3 fails, then reports the failure", async () => {
    const c = await installation();
    const bucket = fakeBucket(500);
    const resolver = fakeClient((name) =>
      name === "ListFirewallDomainsCommand" ? { Domains: [] } : {},
    );
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
    });
    await expect(sync.sync()).rejects.toThrow("failed for proxy");
    expect(bucket.objects.size).toBe(0);
    expect(resolver.sent.map((s) => s.name)).toContain(
      "UpdateFirewallDomainsCommand",
    );
  });

  it("leaves out pools that have no secret yet, and allows everything while logging", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const sync = new EgressSync({
      config: config({ enforce: false, dnsDomainListId: undefined }),
      coordinator: c,
      credentials: async (pool) =>
        pool.poolId === "acme" ? credentialsFor(pool) : undefined,
      s3: bucket.client,
    });
    await sync.sync();
    expect(bucket.objects.get("egress/users")!.body).not.toContain(
      "pool-globex",
    );
    const rules = bucket.objects.get("egress/rules.conf")!.body;
    expect(rules).toContain("http_access allow all");
    expect(rules).not.toContain("http_access deny");
  });

  it("replaces the DNS Firewall's domains only when they differ", async () => {
    const c = await installation();
    let domains: Array<string> = ["old.example"];
    const resolver = fakeClient((name, input) => {
      if (name === "ListFirewallDomainsCommand") {
        // Two pages, as the API pages them.
        return input.NextToken
          ? { Domains: domains.slice(1) }
          : {
              Domains: domains.slice(0, 1),
              ...(domains.length > 1 ? { NextToken: "next" } : {}),
            };
      }
      domains = [...(input.Domains as Array<string>)];
      return {};
    });
    const sync = new EgressSync({
      config: config({ bucket: undefined }),
      coordinator: c,
      resolver,
    });
    expect(await sync.sync()).toEqual(["dns"]);
    const update = resolver.sent.find(
      (s) => s.name === "UpdateFirewallDomainsCommand",
    )!;
    expect(update.input).toMatchObject({
      FirewallDomainListId: "rslvr-fdl-1",
      Operation: "REPLACE",
    });
    expect(domains).toContain("qa.acme.example");
    expect(domains).toContain("api.dev.kado.example");
    expect(domains).toContain("*.efs.us-east-1.amazonaws.com");
    expect(domains.filter((d) => d.includes("amazonaws"))).toEqual([
      "*.efs.us-east-1.amazonaws.com",
      "efs.us-east-1.amazonaws.com",
    ]);
    expect(await sync.sync()).toEqual([]);
  });

  it("updates the Network Firewall rule group with its update token, one list for every org", async () => {
    const c = await installation();
    let rules = "pass tls old";
    const firewall = fakeClient((name, input) => {
      if (name === "DescribeRuleGroupCommand") {
        return {
          UpdateToken: "token-1",
          RuleGroup: {
            RulesSource: { RulesString: rules },
            StatefulRuleOptions: { RuleOrder: "STRICT_ORDER" },
          },
        };
      }
      rules = (input.RuleGroup as { RulesSource: { RulesString: string } })
        .RulesSource.RulesString;
      return {};
    });
    const sync = new EgressSync({
      config: config({
        mode: "firewall",
        bucket: undefined,
        dnsDomainListId: undefined,
        ruleGroupArn:
          "arn:aws:network-firewall:us-east-1:1:stateful-rulegroup/kado-egress",
      }),
      coordinator: c,
      firewall,
    });
    expect(await sync.sync()).toEqual(["firewall"]);
    const update = firewall.sent.find(
      (s) => s.name === "UpdateRuleGroupCommand",
    )!;
    expect(update.input).toMatchObject({
      UpdateToken: "token-1",
      Type: "STATEFUL",
      RuleGroup: { StatefulRuleOptions: { RuleOrder: "STRICT_ORDER" } },
    });
    expect(rules).toContain('tls.sni; content:"qa.acme.example"');
    expect(rules).toContain('tls.sni; content:"api.dev.kado.example"');
    expect(await sync.sync()).toEqual([]);
  });
});

const emptyResolver = () =>
  fakeClient((name) =>
    name === "ListFirewallDomainsCommand" ? { Domains: [] } : {},
  );

const emptyFirewall = () =>
  fakeClient(() => ({
    UpdateToken: "token-1",
    RuleGroup: { RulesSource: { RulesString: "pass tls old" } },
  }));

describe("product egress controls on EgressSync", () => {
  it("keeps allowed hosts in poolLists() and sync() when controls return allow: true", async () => {
    const c = await installation();
    const seen: Array<EgressRequest> = [];
    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const allowAll: EgressControl = {
      name: "allow-all",
      check: (request) => {
        seen.push(request);
        return { allow: true };
      },
    };
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      egressControls: [allowAll],
      s3: bucket.client,
      resolver,
    });
    const lists = Object.fromEntries(
      (await sync.poolLists()).map((l) => [l.pool.poolId, l.hosts]),
    );
    expect(lists.acme).toContain("qa.acme.example");
    expect(lists.acme).toContain("github.com");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.purpose === "allowlist")).toBe(true);
    expect(seen.every((r) => !r.protectedData)).toBe(true);
    expect(await sync.sync()).toEqual([
      "proxy:users",
      "proxy:rules.conf",
      "dns",
    ]);
    expect(bucket.objects.get("egress/rules.conf")?.body).toContain(
      "^qa\\.acme\\.example$",
    );
  });

  it("blocks and logs refused extra and base hosts across Squid, Firewall, and DNS", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const firewall = emptyFirewall();
    const logs: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const blockHosts: EgressControl = {
      name: "host-policy",
      check: (request) =>
        request.host === "qa.acme.example" || request.host === "pypi.org"
          ? { allow: false, reason: "disallowed destination" }
          : { allow: true },
    };
    const proxySync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      egressControls: [blockHosts],
      s3: bucket.client,
      resolver,
      log: (message, data) => logs.push({ message, data }),
    });
    const lists = Object.fromEntries(
      (await proxySync.poolLists()).map((l) => [l.pool.poolId, l.hosts]),
    );
    expect(lists.acme).not.toContain("qa.acme.example");
    expect(lists.acme).not.toContain("pypi.org");
    expect(lists.globex).not.toContain("pypi.org");
    expect(lists.acme).toContain("github.com");
    expect(logs).toContainEqual({
      message: "egress host refused",
      data: {
        poolId: "acme",
        owner: "acme-co",
        host: "qa.acme.example",
        reason: "host-policy: disallowed destination",
      },
    });
    await proxySync.sync();
    const rules = bucket.objects.get("egress/rules.conf")?.body ?? "";
    expect(rules).not.toContain("qa\\.acme\\.example");
    expect(rules).not.toContain("pypi\\.org");
    expect(rules).toContain("github\\.com");
    const dnsUpdate = resolver.sent.find(
      (s) => s.name === "UpdateFirewallDomainsCommand",
    );
    const dnsDomains = dnsUpdate?.input.Domains as Array<string> | undefined;
    expect(dnsDomains).not.toContain("qa.acme.example");
    expect(dnsDomains).not.toContain("pypi.org");
    expect(dnsDomains).toContain("github.com");
    const fwSync = new EgressSync({
      config: config({
        mode: "firewall",
        bucket: undefined,
        ruleGroupArn:
          "arn:aws:network-firewall:us-east-1:1:stateful-rulegroup/kado-egress",
      }),
      coordinator: c,
      egressControls: [blockHosts],
      firewall,
      resolver: emptyResolver(),
    });
    await fwSync.sync();
    const fwUpdate = firewall.sent.find(
      (s) => s.name === "UpdateRuleGroupCommand",
    );
    const rulesString = JSON.stringify(fwUpdate?.input ?? {});
    expect(rulesString).not.toContain("qa.acme.example");
    expect(rulesString).not.toContain("pypi.org");
  });

  it("isolates base-host refusals per pool in Squid when one owner is protected", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const seen: Array<EgressRequest> = [];
    const noPypiForProtected: EgressControl = {
      name: "protected-egress",
      check: (request) => {
        seen.push(request);
        return request.protectedData && request.host === "pypi.org"
          ? { allow: false, reason: "protected data cannot reach pypi" }
          : { allow: true };
      },
    };
    const sync = new EgressSync({
      config: config({ dnsDomainListId: undefined }),
      coordinator: c,
      credentials: credentialsFor,
      egressControls: [noPypiForProtected],
      protectedOwner: (owner) => owner === "acme-co",
      s3: bucket.client,
    });
    const lists = Object.fromEntries(
      (await sync.poolLists()).map((l) => [l.pool.poolId, l.hosts]),
    );
    expect(lists.acme).not.toContain("pypi.org");
    expect(lists.globex).toContain("pypi.org");
    expect(seen.some((r) => r.owner === "acme-co" && r.protectedData)).toBe(
      true,
    );
    expect(seen.some((r) => r.owner === "globex" && !r.protectedData)).toBe(
      true,
    );
    await sync.sync();
    const rules = bucket.objects.get("egress/rules.conf")?.body ?? "";
    expect(rules).toContain("acl kado_user_2 proxy_auth pool-globex");
    expect(rules).not.toContain("kado_base dstdom_regex -n -i ^pypi\\.org$");
    expect(rules).toContain("kado_hosts_2 dstdom_regex -n -i ^pypi\\.org$");
  });

  it("propagates a throwing EgressControl and blocks poolLists() and sync() before writing AWS targets", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const firewall = emptyFirewall();
    const broken: EgressControl = {
      name: "broken-control",
      check: () => {
        throw new Error("egress policy service unavailable");
      },
    };
    const proxySync = new EgressSync({
      config: config(),
      coordinator: c,
      credentials: credentialsFor,
      egressControls: [broken],
      s3: bucket.client,
      resolver,
    });
    await expect(proxySync.poolLists()).rejects.toThrow(
      "egress policy service unavailable",
    );
    await expect(proxySync.sync()).rejects.toThrow(
      "egress policy service unavailable",
    );
    expect(bucket.client.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);
    const fwSync = new EgressSync({
      config: config({
        mode: "firewall",
        bucket: undefined,
        ruleGroupArn:
          "arn:aws:network-firewall:us-east-1:1:stateful-rulegroup/kado-egress",
      }),
      coordinator: c,
      egressControls: [broken],
      firewall,
      resolver,
    });
    await expect(fwSync.sync()).rejects.toThrow(
      "egress policy service unavailable",
    );
    expect(firewall.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);
  });

  it("still consults egressControls when an active pool has zero owners", async () => {
    const c = await installation();
    await c.pools.put("unowned", PoolSettings.parse({ mode: "on-demand" }));
    const seenOwners: Array<string> = [];
    const control: EgressControl = {
      name: "unowned-check",
      check: (request) => {
        seenOwners.push(request.owner);
        return request.host === "pypi.org"
          ? { allow: false, reason: "no pypi" }
          : { allow: true };
      },
    };
    const sync = new EgressSync({
      config: config(),
      coordinator: c,
      egressControls: [control],
    });
    const lists = Object.fromEntries(
      (await sync.poolLists()).map((l) => [l.pool.poolId, l.hosts]),
    );
    expect(lists.unowned).not.toContain("pypi.org");
    expect(seenOwners).toContain("");
  });

  it("filters base hosts through egressControls even when there are zero active pools", async () => {
    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const blockPypi: EgressControl = {
      name: "no-pypi",
      check: (request) =>
        request.host === "pypi.org"
          ? { allow: false, reason: "pypi blocked" }
          : { allow: true },
    };
    const sync = new EgressSync({
      config: config(),
      coordinator: {
        pools: {
          list: async () => [],
          ownersFor: async () => [],
        } as unknown as Coordinator["pools"],
        guard: { egressForOwners: async () => [] },
      },
      credentials: credentialsFor,
      egressControls: [blockPypi],
      s3: bucket.client,
      resolver,
    });
    expect(await sync.sync()).toEqual([
      "proxy:users",
      "proxy:rules.conf",
      "dns",
    ]);
    const rules = bucket.objects.get("egress/rules.conf")?.body ?? "";
    expect(rules).not.toContain("pypi\\.org");
    expect(rules).toContain("github\\.com");
    const dnsUpdate = resolver.sent.find(
      (s) => s.name === "UpdateFirewallDomainsCommand",
    );
    const dnsDomains = dnsUpdate?.input.Domains as Array<string> | undefined;
    expect(dnsDomains).not.toContain("pypi.org");
    expect(dnsDomains).toContain("github.com");
  });
});

const updatedDnsDomains = (
  resolver: ReturnType<typeof emptyResolver>,
): Array<string> => {
  const update = resolver.sent.find(
    (s) => s.name === "UpdateFirewallDomainsCommand",
  );

  return z.array(z.string()).parse(update?.input.Domains);
};

const firewallRuleInput = (firewall: ReturnType<typeof emptyFirewall>) =>
  JSON.stringify(
    firewall.sent.find((s) => s.name === "UpdateRuleGroupCommand")?.input ?? {},
  );

describe("runtime egress control wiring", () => {
  afterEach(() => {
    installEgressControls(undefined);
  });

  const regulatedControl: EgressControl = {
    name: "regulated-egress",
    check: (request) => {
      if (request.protectedData && request.host === "pypi.org") {
        return { allow: false, reason: "protected owner blocked" };
      }

      if (request.host === "qa.acme.example") {
        return { allow: false, reason: "custom host blocked" };
      }

      return { allow: true };
    },
  };

  const proxyEnv: NodeJS.ProcessEnv = {
    KADO_EGRESS_MODE: "proxy",
    KADO_EGRESS_ENFORCE: "1",
    AWS_REGION: "us-east-1",
    KADO_COORDINATOR_URL: "https://api.dev.kado.example",
    KADO_EGRESS_BUCKET: "rules",
    KADO_EGRESS_PREFIX: "egress/",
    KADO_EGRESS_DNS_LIST_ID: "rslvr-fdl-1",
    KADO_EGRESS_DNS_EXTRA: "*.efs.us-east-1.amazonaws.com",
  };

  const firewallEnv: NodeJS.ProcessEnv = {
    KADO_EGRESS_MODE: "firewall",
    KADO_EGRESS_ENFORCE: "1",
    AWS_REGION: "us-east-1",
    KADO_COORDINATOR_URL: "https://api.dev.kado.example",
    KADO_EGRESS_RULE_GROUP_ARN:
      "arn:aws:network-firewall:us-east-1:1:stateful-rulegroup/kado-egress",
    KADO_EGRESS_DNS_LIST_ID: "rslvr-fdl-1",
    KADO_EGRESS_DNS_EXTRA: "*.efs.us-east-1.amazonaws.com",
  };

  it("keeps default open-source behavior when no controls or egress mode are configured", async () => {
    const c = await installation();

    expect(createEgressSync({ coordinator: c, env: {} })).toBeUndefined();
    await syncEgress(undefined);

    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const sync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      env: proxyEnv,
    });

    expect(sync).toBeDefined();
    await syncEgress(sync);

    const rules = bucket.objects.get("egress/rules.conf")?.body ?? "";

    expect(rules).toContain("^qa\\.acme\\.example$");
    expect(rules).toContain("pypi\\.org");

    const failingBucket = fakeBucket(500);
    const failingResolver = emptyResolver();
    const failingSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: failingBucket.client,
      resolver: failingResolver,
      env: proxyEnv,
    });

    await syncEgress(failingSync);
    expect(failingBucket.objects.size).toBe(0);
    expect(failingResolver.sent.map((s) => s.name)).toContain(
      "UpdateFirewallDomainsCommand",
    );
  });

  it("allows hosts when installed controls permit them", async () => {
    const c = await installation();
    const seen: Array<EgressRequest> = [];
    const bucket = fakeBucket();
    const resolver = emptyResolver();

    installEgressControls([
      {
        name: "allow-all",
        check: (request) => {
          seen.push(request);

          return { allow: true };
        },
      },
    ]);

    const sync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      env: proxyEnv,
    });

    await syncEgress(sync);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.purpose === "allowlist")).toBe(true);
    expect(bucket.objects.get("egress/rules.conf")?.body).toContain(
      "^qa\\.acme\\.example$",
    );
    expect(
      resolver.sent.some((s) => s.name === "UpdateFirewallDomainsCommand"),
    ).toBe(true);
  });

  it("blocks refused hosts across Squid, Firewall, and DNS with protectedOwner isolation", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const proxyResolver = emptyResolver();
    const fwResolver = emptyResolver();
    const firewall = emptyFirewall();
    const logged: Array<{ message: string; data?: Record<string, unknown> }> =
      [];

    installEgressControls([regulatedControl], {
      protectedOwner: (owner) => owner === "acme-co",
    });

    const proxySync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver: proxyResolver,
      env: proxyEnv,
      log: (message, data) => logged.push({ message, data }),
    });

    await syncEgress(proxySync);

    const rules = bucket.objects.get("egress/rules.conf")?.body;

    expect(rules).not.toContain("qa\\.acme\\.example");
    expect(rules).not.toContain("kado_base dstdom_regex -n -i ^pypi\\.org$");
    expect(rules).toContain("kado_hosts_2 dstdom_regex -n -i ^pypi\\.org$");
    expect(logged).toContainEqual({
      message: "egress host refused",
      data: {
        poolId: "acme",
        owner: "acme-co",
        host: "qa.acme.example",
        reason: "regulated-egress: custom host blocked",
      },
    });

    const proxyDns = updatedDnsDomains(proxyResolver);

    expect(proxyDns).not.toContain("qa.acme.example");
    expect(proxyDns).toContain("github.com");

    const fwSync = createEgressSync({
      coordinator: c,
      firewall,
      resolver: fwResolver,
      env: firewallEnv,
    });

    await syncEgress(fwSync);
    expect(firewallRuleInput(firewall)).not.toContain("qa.acme.example");

    const fwDns = updatedDnsDomains(fwResolver);

    expect(fwDns).not.toContain("qa.acme.example");
    expect(fwDns).toContain("github.com");

    installEgressControls(undefined);

    const resetBucket = fakeBucket();
    const resetSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: resetBucket.client,
      resolver: emptyResolver(),
      env: proxyEnv,
    });

    await syncEgress(resetSync);
    expect(resetBucket.objects.get("egress/rules.conf")?.body).toContain(
      "^qa\\.acme\\.example$",
    );
  });

  it("propagates throwing controls, AggregateError controls, throwing protectedOwner, and CoordinatorError fail-closed", async () => {
    const c = await installation();
    const bucket = fakeBucket();
    const resolver = emptyResolver();
    const firewall = emptyFirewall();

    installEgressControls([
      {
        name: "broken-control",
        check: () => {
          throw new Error("egress policy service unavailable");
        },
      },
    ]);

    const brokenSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      firewall,
      env: proxyEnv,
    });

    await expect(syncEgress(brokenSync)).rejects.toThrow(
      "egress policy service unavailable",
    );
    expect(bucket.client.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);
    expect(firewall.sent).toEqual([]);

    installEgressControls([
      {
        name: "aggregate-throw",
        check: () => {
          throw new AggregateError(
            [new Error("nested")],
            "egress allowlist sync failed for proxy",
          );
        },
      },
    ]);

    const aggSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      env: proxyEnv,
    });

    await expect(syncEgress(aggSync)).rejects.toThrow(
      "egress allowlist sync failed for proxy",
    );
    expect(bucket.client.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);

    installEgressControls([
      {
        name: "primitive-throw",
        check: () => {
          throw "egress allowlist sync failed for proxy";
        },
      },
    ]);

    const primitiveSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      firewall,
      env: proxyEnv,
    });

    await expect(syncEgress(primitiveSync)).rejects.toBe(
      "egress allowlist sync failed for proxy",
    );
    expect(bucket.client.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);
    expect(firewall.sent).toEqual([]);

    installEgressControls(
      [
        {
          name: "allow",
          check: () => ({ allow: true }),
        },
      ],
      {
        protectedOwner: () => {
          throw new Error("owner protection store unavailable");
        },
      },
    );

    const ownerFailSync = createEgressSync({
      coordinator: c,
      credentials: credentialsFor,
      s3: bucket.client,
      resolver,
      env: proxyEnv,
    });

    await expect(syncEgress(ownerFailSync)).rejects.toThrow(
      "owner protection store unavailable",
    );
    expect(bucket.client.sent).toEqual([]);
    expect(resolver.sent).toEqual([]);

    const coordError = new CoordinatorError(
      "forbidden",
      "egress policy denied",
    );

    await expect(
      syncEgress({
        sync: async () => {
          throw coordError;
        },
      }),
    ).rejects.toBe(coordError);
  });
});

describe("a Kado org's egress list", () => {
  it("refuses AWS service names: those go through the VPC endpoints", async () => {
    const c = await installation();
    for (const host of [
      "evil.s3.amazonaws.com",
      "*.amazonaws.com",
      "secretsmanager.*",
      "*.com",
      "lambda.us-east-1.api.aws",
      "*.api.aws",
      "abc.lambda-url.us-east-1.on.aws",
      "*.on.aws",
      "s3.cn-north-1.amazonaws.com.cn",
      "*.com.cn",
    ]) {
      await expect(c.setKadoOrgEgress("acme", { add: [host] })).rejects.toThrow(
        /AWS service name.*VPC endpoints/,
      );
    }
    expect(await c.guard.egressForOwners(["acme-co"])).toEqual([
      "qa.acme.example",
    ]);
  });

  it("refuses wildcards on a public suffix, which would open DNS for every pool", async () => {
    const c = await installation();
    for (const host of [
      "*.io",
      "*.dev",
      "*.app",
      "*.co.uk",
      "*.github.io",
      "*.vercel.app",
      "*.pages.dev",
      "*.workers.dev",
      "*.herokuapp.com",
      "*.cloudfront.net",
      "*.azurewebsites.net",
    ]) {
      await expect(c.setKadoOrgEgress("acme", { add: [host] })).rejects.toThrow(
        /public suffix/,
      );
    }
    // Hosts under them, and wildcards on one's own domain, are fine.
    await c.setKadoOrgEgress("acme", {
      add: ["acme.github.io", "*.acme.dev", "staging.acme.vercel.app"],
    });
    c.kadoOrgs.forget();
    expect((await c.guard.egressForOwners(["acme-co"])).sort()).toEqual([
      "*.acme.dev",
      "acme.github.io",
      "qa.acme.example",
      "staging.acme.vercel.app",
    ]);
  });

  it("removes any stored entry, even one add refuses today", async () => {
    const c = await installation();
    // Stored before the rule existed, as an older version could have.
    const org = (await c.kadoOrgs.get("acme"))!;
    await c.kadoOrgs.setEgress(org.id, {});
    await (
      c as unknown as {
        client: DynamoDBDocumentClient;
        tableName: string;
      }
    ).client.send(
      new UpdateCommand({
        TableName: (c as unknown as { tableName: string }).tableName,
        Key: key.kadoOrg(org.id),
        UpdateExpression: "SET egress = :e",
        ExpressionAttributeValues: {
          ":e": ["qa.acme.example", "*.api.aws", "*.io"],
        },
      }),
    );
    c.kadoOrgs.forget();
    await c.setKadoOrgEgress("acme", { remove: ["*.api.aws", "*.IO"] });
    c.kadoOrgs.forget();
    expect((await c.kadoOrgs.get("acme"))!.egress).toEqual(["qa.acme.example"]);
    await expect(
      c.setKadoOrgEgress("acme", { remove: ["not.there.example"] }),
    ).rejects.toThrow(/isn't on/);
  });
});

describe("a worker's own egress allowlist", () => {
  it("comes from its pool's owners, or the owners it names when it has no pool", async () => {
    const c = await installation();
    const router = new Router({
      coordinator: c,
      adminToken: async () => "admin-secret",
    });
    const get = async (token: string, query: Record<string, string> = {}) => {
      const res = await router.handle({
        method: "GET",
        path: "/v1/egress",
        headers: {
          authorization: `Bearer ${token}`,
          [HEADERS.protocolVersion]: String(PROTOCOL_VERSION),
        },
        query,
      });
      expect(res.status).toBe(200);
      return res.body as { hosts: Array<string> };
    };

    const { token: poolToken } = await c.pools.enrollSlot("acme", 1, versions);
    const pooled = await get(poolToken, { owners: "globex" });
    expect(pooled.hosts).toContain("qa.acme.example");
    expect(pooled.hosts).toContain("github.com");

    const { code } = await c.createGrant();
    const { token } = await c.enroll({
      grant: code,
      machineName: "laptop",
      platform: "darwin",
      versions,
    });
    expect((await get(token)).hosts).not.toContain("qa.acme.example");
    // acme-co's work runs in its pool, so a laptop outside it never gets
    // its hosts by naming it.
    expect((await get(token, { owners: "acme-co" })).hosts).not.toContain(
      "qa.acme.example",
    );
    // An organization with no pool: its work is a laptop's to take.
    await c.kadoOrgs.create({ id: "initech", name: "Initech" });
    await c.connectKadoOrg(
      "initech",
      { provider: "github", accountId: "initech" },
      "admin",
    );
    await c.setKadoOrgEgress("initech", { add: ["qa.initech.example"] });
    c.kadoOrgs.forget();
    const laptop = await get(token, { owners: "initech,acme-co" });
    expect(laptop.hosts).toContain("qa.initech.example");
    expect(laptop.hosts).not.toContain("qa.acme.example");
    // A pooled worker gets its own pool's hosts whatever it names.
    expect((await get(poolToken, { owners: "initech" })).hosts).not.toContain(
      "qa.initech.example",
    );
  });

  it("never lets POST /v1/claim conversationsFor leak another tenant's egress hosts", async () => {
    const c = await installation();
    await c.kadoOrgs.create({ id: "globex", name: "Globex" });
    await c.connectKadoOrg(
      "globex",
      { provider: "github", accountId: "globex" },
      "admin",
    );
    await c.setKadoOrgEgress("globex", { add: ["qa.globex.example"] });

    await c.kadoOrgs.create({ id: "initech", name: "Initech" });
    await c.connectKadoOrg(
      "initech",
      { provider: "github", accountId: "initech" },
      "admin",
    );
    await c.setKadoOrgEgress("initech", { add: ["qa.initech.example"] });
    c.kadoOrgs.forget();

    const router = new Router({
      coordinator: c,
      adminToken: async () => "admin-secret",
    });
    const claim = async (token: string, conversationsFor: Array<string>) => {
      const res = await router.handle({
        method: "POST",
        path: "/v1/claim",
        headers: {
          authorization: `Bearer ${token}`,
          [HEADERS.protocolVersion]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({
          profiles: [{ id: "claude", agent: "claude" }],
          conversationsFor,
        }),
      });
      expect(res.status).toBe(200);
    };
    const egress = async (token: string) => {
      const res = await router.handle({
        method: "GET",
        path: "/v1/egress",
        headers: {
          authorization: `Bearer ${token}`,
          [HEADERS.protocolVersion]: String(PROTOCOL_VERSION),
        },
      });
      expect(res.status).toBe(200);
      return z.object({ hosts: z.array(z.string()) }).parse(res.body).hosts;
    };

    const { token: poolToken } = await c.pools.enrollSlot("acme", 1, versions);
    await claim(poolToken, ["globex", "initech"]);
    const pooledHosts = await egress(poolToken);
    expect(pooledHosts).toContain("qa.acme.example");
    expect(pooledHosts).not.toContain("qa.globex.example");
    expect(pooledHosts).not.toContain("qa.initech.example");

    const { code } = await c.createGrant();
    const { token: laptopToken } = await c.enroll({
      grant: code,
      machineName: "laptop",
      platform: "darwin",
      versions,
    });
    await claim(laptopToken, ["acme-co", "GLOBEX", "initech"]);
    const laptopHosts = await egress(laptopToken);
    expect(laptopHosts).toContain("qa.initech.example");
    expect(laptopHosts).not.toContain("qa.acme.example");
    expect(laptopHosts).not.toContain("qa.globex.example");
  });
});
