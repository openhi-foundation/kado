import { describe, expect, it } from "bun:test";
import type { PoolRecord } from "@kado/coordinator/pools";
import { z } from "zod";
import { AwsPoolCloud, STATE_MOUNT, TOOLS_MOUNT } from "../src";

const config = {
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
};

const pool: PoolRecord = {
  poolId: "acme",
  mode: "on-demand",
  slots: 1,
  cpu: 1024,
  memory: 4096,
  idleExitMs: 60_000,
  warm: 0,
  status: "active",
  resources: {},
  createdAt: "",
  updatedAt: "",
};

const resources = {
  roleArn: "arn:role",
  secretArn: "arn:secret",
  accessPointId: "fsap-state",
  accessPointArn: "arn:ap:state",
  toolsAccessPointId: "fsap-tools",
  toolsAccessPointArn: "arn:ap:tools",
};

/** Records each command an AWS client was sent, answering with `reply`. */
const recording = (reply: Record<string, unknown>) => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  return {
    sent,
    client: {
      send: async (command: {
        constructor: { name: string };
        input: Record<string, unknown>;
      }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return reply;
      },
    },
  };
};

describe("a pool's containers on AWS", () => {
  it("mounts the journals where the agent can't go and the tool cache where it can", async () => {
    const cloud = new AwsPoolCloud(config);
    const ecs = recording({ taskDefinition: { taskDefinitionArn: "arn:td" } });
    (cloud as unknown as { ecs: unknown }).ecs = ecs.client;
    await cloud.registerTaskDefinition(pool, resources);
    const input = ecs.sent[0].input as {
      volumes: Array<{
        name: string;
        efsVolumeConfiguration: {
          authorizationConfig: { accessPointId: string };
        };
      }>;
      containerDefinitions: Array<{
        mountPoints: Array<{ sourceVolume: string; containerPath: string }>;
        environment: Array<{ name: string; value: string }>;
      }>;
    };
    expect(
      input.volumes.map((v) => [
        v.name,
        v.efsVolumeConfiguration.authorizationConfig.accessPointId,
      ]),
    ).toEqual([
      ["state", "fsap-state"],
      ["tools", "fsap-tools"],
    ]);
    const container = input.containerDefinitions[0];
    expect(container.mountPoints).toEqual([
      { sourceVolume: "state", containerPath: STATE_MOUNT, readOnly: false },
      { sourceVolume: "tools", containerPath: TOOLS_MOUNT, readOnly: false },
    ] as never);
    // The journals sit inside the worker's own home, which the image makes
    // node's alone; the access point would let any user through.
    expect(STATE_MOUNT.startsWith("/home/node/")).toBe(true);
    expect(TOOLS_MOUNT.startsWith("/home/node/")).toBe(false);
    const env = Object.fromEntries(
      container.environment.map((e) => [e.name, e.value]),
    );
    expect(env.KADO_STATE_DIR).toBe(STATE_MOUNT);
    expect(env.KADO_TOOLS_DIR).toBe(TOOLS_MOUNT);
  });

  it("lets the task role mount only the pool's two access points", async () => {
    const cloud = new AwsPoolCloud(config);
    const iam = recording({ Role: { Arn: "arn:role" } });
    (cloud as unknown as { iam: unknown }).iam = iam.client;
    await cloud.ensureRole(pool, resources);
    const policy = z
      .object({
        Statement: z.array(
          z.object({
            Sid: z.string().optional(),
            Condition: z
              .record(z.string(), z.record(z.string(), z.unknown()))
              .optional(),
          }),
        ),
      })
      .parse(
        JSON.parse(
          String(
            iam.sent.find((s) => s.name === "PutRolePolicyCommand")?.input
              .PolicyDocument,
          ),
        ),
      );
    const mount = policy.Statement.find((s) => s.Sid === "OwnStateOnly");
    expect(
      mount?.Condition?.StringEquals["elasticfilesystem:AccessPointArn"],
    ).toEqual(["arn:ap:state", "arn:ap:tools"]);
  });

  it("injects the decoy key as a secret, never as an environment value", async () => {
    const cloud = new AwsPoolCloud({
      ...config,
      decoyKeySecretArn: "arn:decoy-key",
    });
    const ecs = recording({ taskDefinition: { taskDefinitionArn: "arn:td" } });
    (cloud as unknown as { ecs: unknown }).ecs = ecs.client;
    await cloud.registerTaskDefinition(pool, resources);
    const container = (
      ecs.sent[0].input as {
        containerDefinitions: Array<{
          secrets?: Array<{ name: string; valueFrom: string }>;
          environment: Array<{ name: string; value: string }>;
        }>;
      }
    ).containerDefinitions[0];
    expect(container.secrets).toEqual([
      { name: "KADO_DECOY_KEY", valueFrom: "arn:decoy-key" },
    ]);
    expect(container.environment.map((e) => e.name)).not.toContain(
      "KADO_DECOY_KEY",
    );
    expect(JSON.stringify(container.environment)).not.toContain(
      "arn:decoy-key",
    );
  });

  it("changes the fingerprint when the decoy key secret is added or moved", () => {
    const base = new AwsPoolCloud(config).fingerprint(pool);
    const withKey = new AwsPoolCloud({
      ...config,
      decoyKeySecretArn: "arn:decoy-key",
    }).fingerprint(pool);
    const moved = new AwsPoolCloud({
      ...config,
      decoyKeySecretArn: "arn:decoy-key-2",
    }).fingerprint(pool);
    expect(withKey).not.toBe(base);
    expect(moved).not.toBe(withKey);
    expect(
      new AwsPoolCloud({
        ...config,
        decoyKeySecretArn: "arn:decoy-key",
      }).fingerprint(pool),
    ).toBe(withKey);
  });

  it("refuses to launch a stored pool whose image isn't in a kado-pool-* ECR repository", async () => {
    const cloud = new AwsPoolCloud(config);
    const ecs = recording({ taskDefinition: { taskDefinitionArn: "arn:td" } });
    (cloud as unknown as { ecs: unknown }).ecs = ecs.client;
    await expect(
      cloud.registerTaskDefinition(
        { ...pool, image: "docker.io/evil/miner:1" },
        resources,
      ),
    ).rejects.toThrow("kado-pool-");
    await expect(
      cloud.registerTaskDefinition(
        { ...pool, roleImages: { designer: "evil.example/x:1" } },
        resources,
      ),
    ).rejects.toThrow("kado-pool-");
    await expect(
      cloud.registerTaskDefinition(pool, resources, "evil.example/x:1"),
    ).rejects.toThrow("kado-pool-");
    expect(ecs.sent).toEqual([]);
    await cloud.registerTaskDefinition(
      {
        ...pool,
        image: "123456789012.dkr.ecr.us-east-1.amazonaws.com/kado-pool-gpu:1",
      },
      resources,
    );
    expect(ecs.sent).toHaveLength(1);
  });
});
