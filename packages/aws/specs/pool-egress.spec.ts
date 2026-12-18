import { egressConfigFromEnv } from "@kado/coordinator/egress";
import type { PoolRecord } from "@kado/coordinator/pools";
import { describe, expect, it } from "bun:test";
import { AwsPoolCloud } from "../src";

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
  const pool: PoolRecord = {
    poolId: "acme",
    mode: "on-demand",
    slots: 1,
    cpu: 1024,
    memory: 4096,
    idleExitMs: 60_000,
    warm: 0,
    status: "active",
    resources: { secretArn: "arn:secret" },
    createdAt: "",
    updatedAt: "",
  };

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
    expect(
      (await envOf({ egressMode: "firewall", egressEnforce: undefined }))
        .KADO_EGRESS_ENFORCE,
    ).toBe("1");
    expect((await envOf({})).KADO_EGRESS_ENFORCE).toBeUndefined();
  });

  it("defaults egress enforcement to true when KADO_EGRESS_ENFORCE is unset", () => {
    expect(
      egressConfigFromEnv({
        KADO_EGRESS_MODE: "proxy",
        AWS_REGION: "us-east-1",
      })?.enforce,
    ).toBe(true);
    expect(
      egressConfigFromEnv({
        KADO_EGRESS_MODE: "proxy",
        KADO_EGRESS_ENFORCE: "0",
        AWS_REGION: "us-east-1",
      })?.enforce,
    ).toBe(false);
    expect(
      egressConfigFromEnv({
        KADO_EGRESS_MODE: "proxy",
        KADO_EGRESS_ENFORCE: "1",
        AWS_REGION: "us-east-1",
      })?.enforce,
    ).toBe(true);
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
