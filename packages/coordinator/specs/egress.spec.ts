import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { HEADERS, PoolSettings, PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  AwsPoolCloud,
  Coordinator,
  createDocumentClient,
  createTable,
  EgressSync,
  egressConfigFromEnv,
  FileArtifactStore,
  key,
  LOCAL_AWS_CONFIG,
  md5Crypt,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type EgressConfig,
  type PoolRecord,
} from "../src";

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
  await c.putPool("acme", PoolSettings.parse({ mode: "on-demand" }));
  await c.putPool("globex", PoolSettings.parse({ mode: "on-demand" }));
  await c.assignOwner("acme-co", "acme");
  await c.assignOwner("globex", "globex");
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
  reply: (name: string, input: Record<string, unknown>) => unknown,
) => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  return {
    sent,
    send: async (command: unknown) => {
      const c = command as {
        constructor: { name: string };
        input: Record<string, unknown>;
      };
      sent.push({ name: c.constructor.name, input: c.input });
      return reply(c.constructor.name, c.input);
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

describe("md5-crypt for Squid's users file", () => {
  it("matches the standard algorithm", () => {
    // openssl passwd -1 -salt saltsalt password
    expect(md5Crypt("password", "saltsalt")).toBe(
      "$1$saltsalt$qjXMvbEw8oaL.CzflDtaK/",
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
    expect(users).toMatch(/^pool-acme:\$1\$[^$]+\$\S+\npool-globex:\$1\$/);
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

describe("a pool's proxy credentials", () => {
  const cloud = (egress = true) =>
    new AwsPoolCloud({
      prefix: "kado",
      region: "us-east-1",
      accountId: "123456789012",
      clusterArn: "arn:cluster",
      subnetIds: ["subnet-1"],
      securityGroupId: "sg-1",
      fileSystemId: "fs-1",
      fileSystemArn: "arn:fs",
      image: "img:1",
      executionRoleArn: "arn:exec",
      boundaryArn: "arn:boundary",
      logGroup: "logs",
      coordinatorUrl: "https://kado",
      ...(egress
        ? {
            egressProxy: "http://proxy.kado-egress.internal:3128",
            noProxy: "localhost,.efs.us-east-1.amazonaws.com",
            egressEnforce: false,
          }
        : {}),
    });
  const pool = {
    poolId: "acme",
    mode: "on-demand",
    slots: 1,
    cpu: 1024,
    memory: 4096,
    idleExitMs: 60_000,
    status: "active",
    resources: { secretArn: "arn:secret" },
    createdAt: "",
    updatedAt: "",
  } as unknown as PoolRecord;

  /** A secret store of one secret. */
  const secretStore = (initial: Record<string, unknown> | undefined) => {
    let value = initial ? JSON.stringify(initial) : undefined;
    const client = fakeClient((name, input) => {
      if (name === "GetSecretValueCommand") {
        if (value === undefined) {
          throw Object.assign(new Error("missing"), {
            name: "ResourceNotFoundException",
          });
        }
        return { SecretString: value };
      }
      value = String(input.SecretString);
      return { ARN: "arn:secret" };
    });
    return { client, read: () => JSON.parse(value ?? "{}") };
  };

  it("are made once and kept in the pool's secret beside the slots", async () => {
    const aws = cloud();
    const store = secretStore({
      slots: { "1": { workerId: "w", token: "t" } },
    });
    (aws as unknown as { secrets: unknown }).secrets = store.client;
    const first = await aws.proxyCredentials(pool);
    expect(first?.user).toBe("pool-acme");
    expect(first?.password.length).toBeGreaterThanOrEqual(32);
    expect(store.read().slots["1"].workerId).toBe("w");
    expect(await aws.proxyCredentials(pool)).toEqual(first);
    // New slots keep the same credentials.
    await aws.writeIdentities(pool, { "2": { workerId: "w2", token: "t2" } });
    expect(store.read()).toEqual({
      slots: { "2": { workerId: "w2", token: "t2" } },
      proxy: first,
    });
  });

  it("survive a slot update that runs beside the first sync", async () => {
    const aws = cloud();
    const store = secretStore({ slots: {} });
    (aws as unknown as { secrets: unknown }).secrets = store.client;
    const [credentials] = await Promise.all([
      aws.proxyCredentials(pool),
      aws.writeIdentities(pool, { "1": { workerId: "w", token: "t" } }),
    ]);
    expect(credentials?.user).toBe("pool-acme");
    expect(store.read()).toEqual({
      slots: { "1": { workerId: "w", token: "t" } },
      proxy: credentials,
    });
  });

  it("aren't made without an egress proxy", async () => {
    const aws = cloud(false);
    const store = secretStore({ slots: {} });
    (aws as unknown as { secrets: unknown }).secrets = store.client;
    expect(await aws.proxyCredentials(pool)).toBeUndefined();
    await aws.writeIdentities(pool, {});
    expect(store.read()).toEqual({ slots: {} });
  });

  it("aren't in the task definition: only the proxy's address is", async () => {
    const aws = cloud();
    const ecs = fakeClient(() => ({
      taskDefinition: { taskDefinitionArn: "arn:td" },
    }));
    (aws as unknown as { ecs: unknown }).ecs = ecs;
    await aws.registerTaskDefinition(pool, {
      roleArn: "arn:role",
      secretArn: "arn:secret",
      accessPointId: "fsap",
      accessPointArn: "arn:ap",
    });
    const env = Object.fromEntries(
      (
        ecs.sent[0].input as {
          containerDefinitions: Array<{
            environment: Array<{ name: string; value: string }>;
          }>;
        }
      ).containerDefinitions[0].environment.map((e) => [e.name, e.value]),
    );
    expect(env.KADO_EGRESS_PROXY).toBe(
      "http://proxy.kado-egress.internal:3128",
    );
    expect(env.KADO_EGRESS_NO_PROXY).toContain(".efs.us-east-1.amazonaws.com");
    expect(env.KADO_EGRESS_ENFORCE).toBe("0");
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("@");
    expect(aws.fingerprint(pool)).not.toBe(cloud(false).fingerprint(pool));
  });

  it("tell the workers' guard whether egress enforces in firewall mode too, and nothing when open", async () => {
    const envOf = async (
      extra: Partial<ConstructorParameters<typeof AwsPoolCloud>[0]>,
    ) => {
      const aws = new AwsPoolCloud({
        ...(cloud(false) as unknown as { config: object }).config,
        ...extra,
      } as ConstructorParameters<typeof AwsPoolCloud>[0]);
      const ecs = fakeClient(() => ({
        taskDefinition: { taskDefinitionArn: "arn:td" },
      }));
      (aws as unknown as { ecs: unknown }).ecs = ecs;
      await aws.registerTaskDefinition(pool, {
        roleArn: "arn:role",
        secretArn: "arn:secret",
        accessPointId: "fsap",
        accessPointArn: "arn:ap",
      });
      return Object.fromEntries(
        (
          ecs.sent[0].input as {
            containerDefinitions: Array<{
              environment: Array<{ name: string; value: string }>;
            }>;
          }
        ).containerDefinitions[0].environment.map((e) => [e.name, e.value]),
      );
    };
    expect(
      (await envOf({ egressMode: "firewall", egressEnforce: false }))
        .KADO_EGRESS_ENFORCE,
    ).toBe("0");
    expect(
      (await envOf({ egressMode: "firewall", egressEnforce: true }))
        .KADO_EGRESS_ENFORCE,
    ).toBe("1");
    expect((await envOf({})).KADO_EGRESS_ENFORCE).toBeUndefined();
  });

  it("go with workers that have no public IP behind the firewall", async () => {
    const aws = new AwsPoolCloud({
      ...(cloud(false) as unknown as { config: object }).config,
      assignPublicIp: false,
    } as ConstructorParameters<typeof AwsPoolCloud>[0]);
    const ecs = fakeClient(() => ({ failures: [] }));
    (aws as unknown as { ecs: unknown }).ecs = ecs;
    await aws.runTask(pool, "arn:td", 1);
    expect(
      (
        ecs.sent[0].input as {
          networkConfiguration: {
            awsvpcConfiguration: { assignPublicIp: string };
          };
        }
      ).networkConfiguration.awsvpcConfiguration.assignPublicIp,
    ).toBe("DISABLED");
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
    expect(await c.egressForOwners(["acme-co"])).toEqual(["qa.acme.example"]);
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
    expect((await c.egressForOwners(["acme-co"])).sort()).toEqual([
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
        client: { send(command: unknown): Promise<unknown> };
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

    const { token: poolToken } = await c.enrollSlot("acme", 1, versions);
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
});
