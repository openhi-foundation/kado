import { createHash, randomBytes } from "node:crypto";
import {
  DeregisterTaskDefinitionCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTaskDefinitionsCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from "@aws-sdk/client-ecs";
import {
  CreateAccessPointCommand,
  DeleteAccessPointCommand,
  DescribeAccessPointsCommand,
  EFSClient,
} from "@aws-sdk/client-efs";
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  GetRoleCommand,
  IAMClient,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { DECOY_KEY_ENV, poolProxyUser, type TierModels } from "@kado/protocol";
import {
  poolImageError,
  SlotIdentity,
  type PoolCloud,
  type PoolRecord,
  type PoolResources,
  type ProxyCredentials,
  type RunningSlot,
} from "@kado/coordinator/pools";
import { z } from "zod";
import { defineAwsAdapter } from "./registration";

/** What the CDK app tells the provisioner about the shared pool infrastructure. */
export interface PoolCloudConfig {
  /** Installation name; every pool resource name starts with it. */
  readonly prefix: string;
  readonly region: string;
  readonly accountId: string;
  readonly clusterArn: string;
  readonly subnetIds: ReadonlyArray<string>;
  readonly securityGroupId: string;
  readonly fileSystemId: string;
  readonly fileSystemArn: string;
  readonly image: string;
  readonly executionRoleArn: string;
  /** Every pool role is created with this permissions boundary. */
  readonly boundaryArn: string;
  readonly logGroup: string;
  readonly coordinatorUrl: string;
  readonly agentSecretArn?: string;
  /** The secret ECS injects into each worker container as KADO_DECOY_KEY. */
  readonly decoyKeySecretArn?: string;
  readonly bedrockModel?: string;
  /** JSON worker settings (agent options) shared by every pool. */
  readonly workerSettings?: string;
  /** False when workers sit in private subnets behind the firewall. */
  readonly assignPublicIp?: boolean;
  /**
   * The egress proxy (proxy mode), without credentials: each pool's worker
   * adds its own from the pool's secret.
   */
  readonly egressProxy?: string;
  /** Hosts reached around the proxy: localhost, EFS, the VPC endpoints. */
  readonly noProxy?: string;
  /** False while the proxy only logs. */
  readonly egressEnforce?: boolean;
  /**
   * The installation's egress mode (proxy or firewall); unset when the
   * network is open. The workers' guard follows enforce in either mode.
   */
  readonly egressMode?: string;
}

export const ROLE_PATH = "/kado/pools/";
/**
 * The pool's journals and uploads, mounted under the worker's own home,
 * which the agent's user can't enter. The access point acts as uid 1000
 * for every process in the container, so the mount's own permissions
 * don't keep the agent out; the folder it sits in does.
 */
export const STATE_MOUNT = "/home/node/state";
/**
 * The pool's tool versions and package caches, which the agent writes to,
 * through their own access point so the agent never sees the journals.
 * The same EFS folder used to mount at /mnt/kado-state/tools; the worker
 * image links that path here, since installs made then name it.
 */
export const TOOLS_MOUNT = "/opt/kado/tools";
/** Changes when the task definition's volumes or mounts change. */
const LAYOUT = 2;
const CONTAINER = "Worker";

export const poolConfigFromEnv = (
  env: NodeJS.ProcessEnv = process.env,
): PoolCloudConfig => {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return {
    prefix: need("KADO_POOL_PREFIX"),
    region: need("AWS_REGION"),
    accountId: need("KADO_POOL_ACCOUNT"),
    clusterArn: need("KADO_POOL_CLUSTER"),
    subnetIds: need("KADO_POOL_SUBNETS").split(","),
    securityGroupId: need("KADO_POOL_SECURITY_GROUP"),
    fileSystemId: need("KADO_POOL_FILE_SYSTEM_ID"),
    fileSystemArn: need("KADO_POOL_FILE_SYSTEM_ARN"),
    image: need("KADO_POOL_IMAGE"),
    executionRoleArn: need("KADO_POOL_EXECUTION_ROLE"),
    boundaryArn: need("KADO_POOL_BOUNDARY"),
    logGroup: need("KADO_POOL_LOG_GROUP"),
    coordinatorUrl: need("KADO_COORDINATOR_URL"),
    agentSecretArn: env.KADO_AGENT_SECRET_ARN || undefined,
    decoyKeySecretArn: env.KADO_DECOY_KEY_SECRET_ARN || undefined,
    bedrockModel: env.KADO_POOL_BEDROCK_MODEL || undefined,
    workerSettings: env.KADO_WORKER_SETTINGS || undefined,
    assignPublicIp: env.KADO_POOL_ASSIGN_PUBLIC_IP !== "DISABLED",
    egressProxy: env.KADO_POOL_EGRESS_PROXY || undefined,
    noProxy: env.KADO_POOL_NO_PROXY || undefined,
    egressEnforce: env.KADO_EGRESS_ENFORCE !== "0",
    egressMode: env.KADO_EGRESS_MODE || undefined,
  };
};

/** Claude's tiers on Bedrock when a pool names none. */
const CLAUDE_BEDROCK_TIERS = {
  small: "us.anthropic.claude-haiku-5-5",
  large: "us.anthropic.claude-opus-5-5",
} as const;

/**
 * A pool's model per tier for each agent, with Claude on Bedrock filled in
 * from the installation's model when the pool doesn't say.
 */
export const poolModels = (
  pool: Pick<PoolRecord, "models">,
  bedrockModel: string | undefined,
): Record<string, TierModels> => {
  const models: Record<string, TierModels> = { ...pool.models };
  if (bedrockModel) {
    models.claude = {
      small: CLAUDE_BEDROCK_TIERS.small,
      medium: bedrockModel,
      large: CLAUDE_BEDROCK_TIERS.large,
      ...models.claude,
    };
  }
  return models;
};

/** A pool's secret: its slots' worker identities, among other keys. */
const PoolSecret = z.record(z.string(), z.unknown());
const PoolSlots = z.object({
  slots: z.record(z.string(), SlotIdentity).optional(),
});

const errorName = (error: unknown) =>
  (error as { name?: string } | undefined)?.name ?? "";

export class AwsPoolCloud implements PoolCloud {
  private readonly ecs: ECSClient;
  private readonly efs: EFSClient;
  private readonly iam: IAMClient;
  private readonly secrets: SecretsManagerClient;

  /** Secret writes in flight, by pool secret, so read-modify-writes queue. */
  private readonly secretQueues = new Map<string, Promise<unknown>>();

  public constructor(private readonly config: PoolCloudConfig) {
    this.ecs = new ECSClient({ region: config.region });
    this.efs = new EFSClient({ region: config.region });
    this.iam = new IAMClient({ region: config.region });
    this.secrets = new SecretsManagerClient({ region: config.region });
  }

  private name(pool: PoolRecord) {
    return `${this.config.prefix}-pool-${pool.poolId}`;
  }

  private tags(pool: PoolRecord) {
    return [
      { key: "kado:pool", value: pool.poolId },
      { key: "kado:installation", value: this.config.prefix },
    ];
  }

  private environment(
    pool: PoolRecord,
    resources: PoolResources,
    image?: string,
  ) {
    const c = this.config;
    const models = poolModels(pool, c.bedrockModel);
    const claude = c.bedrockModel ? models.claude : undefined;
    return Object.entries({
      KADO_COORDINATOR_URL: c.coordinatorUrl,
      KADO_WORKER_TOKEN_SECRET_ARN: resources.secretArn,
      KADO_AGENT_SECRET_ARN: c.agentSecretArn,
      KADO_POOL: pool.poolId,
      AWS_REGION: c.region,
      KADO_STATE_DIR: STATE_MOUNT,
      KADO_TOOLS_DIR: resources.toolsAccessPointId ? TOOLS_MOUNT : undefined,
      // Inside the 120-second stop timeout, leaving time to hand back.
      KADO_DRAIN_MS: "100000",
      KADO_IDLE_EXIT_MS:
        pool.mode === "on-demand" ? String(pool.idleExitMs) : undefined,
      KADO_WORKER_SETTINGS: c.workerSettings,
      CLAUDE_CODE_USE_BEDROCK: c.bedrockModel ? "1" : undefined,
      ANTHROPIC_MODEL: claude?.medium ?? c.bedrockModel,
      // Claude Code's own names for its models (subagents, background
      // calls) otherwise fall back to whatever its version defaults to,
      // which may be a model Bedrock is retiring.
      ANTHROPIC_DEFAULT_HAIKU_MODEL: claude?.small,
      ANTHROPIC_SMALL_FAST_MODEL: claude?.small,
      ANTHROPIC_DEFAULT_SONNET_MODEL: claude?.medium,
      ANTHROPIC_DEFAULT_OPUS_MODEL: claude?.large,
      KADO_TIER_MODELS: JSON.stringify(models),
      KADO_MAX_TIER: pool.maxTier,
      // A role's own image: its containers take only that role's work.
      KADO_IMAGE: image,
      // The egress proxy; the worker adds the pool's credentials.
      KADO_EGRESS_PROXY: c.egressProxy,
      KADO_EGRESS_NO_PROXY: c.egressProxy ? c.noProxy : undefined,
      // The worker's guard reads it too, so in firewall mode as well; with
      // the network open it's unset and the guard refuses off-list hosts.
      KADO_EGRESS_ENFORCE:
        c.egressProxy || c.egressMode
          ? c.egressEnforce !== false
            ? "1"
            : "0"
          : undefined,
    })
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([name, value]) => ({ name, value }));
  }

  public fingerprint(pool: PoolRecord, image?: string): string {
    return createHash("sha256")
      .update(
        JSON.stringify({
          image: image ?? pool.image ?? this.config.image,
          cpu: pool.cpu,
          memory: pool.memory,
          mode: pool.mode,
          idleExitMs: pool.idleExitMs,
          settings: this.config.workerSettings,
          model: this.config.bedrockModel,
          models: poolModels(pool, this.config.bedrockModel),
          maxTier: pool.maxTier,
          url: this.config.coordinatorUrl,
          layout: LAYOUT,
          ...(this.config.decoyKeySecretArn
            ? { decoyKey: this.config.decoyKeySecretArn }
            : {}),
          ...(this.config.egressProxy
            ? {
                egress: [
                  this.config.egressProxy,
                  this.config.noProxy,
                  this.config.egressEnforce,
                ],
              }
            : {}),
        }),
      )
      .digest("hex")
      .slice(0, 16);
  }

  public async listSlots(pool: PoolRecord): Promise<Array<RunningSlot>> {
    const arns: Array<string> = [];
    // Tasks asked to stop are listed under STOPPED while they drain.
    for (const desiredStatus of ["RUNNING", "STOPPED"] as const) {
      let nextToken: string | undefined;
      do {
        const page = await this.ecs.send(
          new ListTasksCommand({
            cluster: this.config.clusterArn,
            family: this.name(pool),
            desiredStatus,
            nextToken,
          }),
        );
        arns.push(...(page.taskArns ?? []));
        nextToken = page.nextToken;
      } while (nextToken);
    }
    const tasks: Array<Task> = [];
    for (let i = 0; i < arns.length; i += 100) {
      const { tasks: page = [] } = await this.ecs.send(
        new DescribeTasksCommand({
          cluster: this.config.clusterArn,
          tasks: arns.slice(i, i + 100),
        }),
      );
      tasks.push(...page);
    }
    return tasks
      .filter((t) => t.lastStatus !== "STOPPED")
      .map((t) => {
        const started = /^slot\/(\d+)(\/warm)?$/.exec(t.startedBy ?? "");
        return {
          slot: Number(started?.[1] ?? 0),
          ...(started?.[2] ? { warm: true } : {}),
          taskArn: t.taskArn ?? "",
          taskDefinitionArn: t.taskDefinitionArn ?? "",
          stopping: t.desiredStatus === "STOPPED",
        };
      })
      .filter((t) => t.slot > 0);
  }

  public async ensureAccessPoint(pool: PoolRecord) {
    const name = this.name(pool);
    const existing = await this.efs.send(
      new DescribeAccessPointsCommand({
        FileSystemId: this.config.fileSystemId,
      }),
    );
    const point = async (tag: string, path: string, permissions: string) =>
      existing.AccessPoints?.find((a) =>
        a.Tags?.some((t) => t.Key === "Name" && t.Value === tag),
      ) ??
      (await this.efs.send(
        new CreateAccessPointCommand({
          ClientToken: tag,
          FileSystemId: this.config.fileSystemId,
          PosixUser: { Uid: 1000, Gid: 1000 },
          RootDirectory: {
            Path: path,
            CreationInfo: {
              OwnerUid: 1000,
              OwnerGid: 1000,
              Permissions: permissions,
            },
          },
          Tags: [
            { Key: "Name", Value: tag },
            ...this.tags(pool).map((t) => ({ Key: t.key, Value: t.value })),
          ],
        }),
      ));
    const state = await point(name, `/pools/${pool.poolId}`, "700");
    // The same folder the tool cache always used, under the pool's own.
    const tools = await point(
      `${name}-tools`,
      `/pools/${pool.poolId}/tools`,
      "755",
    );
    return {
      accessPointId: state.AccessPointId!,
      accessPointArn: state.AccessPointArn!,
      toolsAccessPointId: tools.AccessPointId!,
      toolsAccessPointArn: tools.AccessPointArn!,
    };
  }

  public async readIdentities(
    secretArn: string,
  ): Promise<Record<string, SlotIdentity>> {
    try {
      const { SecretString } = await this.secrets.send(
        new GetSecretValueCommand({ SecretId: secretArn }),
      );
      const parsed = PoolSlots.parse(JSON.parse(SecretString ?? "{}"));
      return parsed.slots ?? {};
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return {};
      throw error;
    }
  }

  /** The pool's secret as JSON, or nothing when it doesn't exist yet. */
  private async readPoolSecret(
    secretId: string,
  ): Promise<Record<string, unknown>> {
    try {
      const { SecretString } = await this.secrets.send(
        new GetSecretValueCommand({ SecretId: secretId }),
      );
      const parsed = PoolSecret.safeParse(JSON.parse(SecretString ?? "{}"));
      return parsed.success ? parsed.data : {};
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return {};
      throw error;
    }
  }

  /**
   * The pool's proxy credentials as kept in its secret, or new ones when
   * there's an egress proxy and the secret has none yet.
   */
  private proxyFrom(
    pool: PoolRecord,
    secret: Record<string, unknown>,
  ): ProxyCredentials | undefined {
    const kept = secret.proxy as Partial<ProxyCredentials> | undefined;
    if (typeof kept?.user === "string" && typeof kept.password === "string") {
      return { user: kept.user, password: kept.password };
    }
    if (!this.config.egressProxy) return undefined;
    return {
      user: poolProxyUser(pool.poolId),
      password: randomBytes(24).toString("base64url"),
    };
  }

  /**
   * The pool's proxy credentials for the egress sync, made and stored in
   * its secret when missing. Undefined before the pool has a secret.
   */
  public async proxyCredentials(
    pool: PoolRecord,
  ): Promise<ProxyCredentials | undefined> {
    const secretArn = pool.resources.secretArn;
    if (!secretArn || !this.config.egressProxy) return undefined;
    return this.serialized(
      `${this.config.prefix}/pools/${pool.poolId}`,
      async () => {
        const secret = await this.readPoolSecret(secretArn);
        const proxy = this.proxyFrom(pool, secret);
        if (proxy && !secret.proxy) {
          await this.secrets.send(
            new PutSecretValueCommand({
              SecretId: secretArn,
              SecretString: JSON.stringify({ ...secret, proxy }),
            }),
          );
        }
        return proxy;
      },
    );
  }

  /** Runs `work` after earlier work on the same pool secret has finished. */
  private serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.secretQueues.get(key) ?? Promise.resolve()).then(
      work,
      work,
    );
    const tail = run.catch(() => undefined);
    this.secretQueues.set(key, tail);
    void tail.then(() => {
      if (this.secretQueues.get(key) === tail) this.secretQueues.delete(key);
    });
    return run;
  }

  public async writeIdentities(
    pool: PoolRecord,
    identities: Record<string, SlotIdentity>,
  ): Promise<string> {
    const name = `${this.config.prefix}/pools/${pool.poolId}`;
    return this.serialized(name, () =>
      this.putIdentities(pool, name, identities),
    );
  }

  private async putIdentities(
    pool: PoolRecord,
    name: string,
    identities: Record<string, SlotIdentity>,
  ): Promise<string> {
    // The proxy credentials stay as they are when the slots change.
    const proxy = this.proxyFrom(pool, await this.readPoolSecret(name));
    const value = JSON.stringify({
      slots: identities,
      ...(proxy ? { proxy } : {}),
    });
    try {
      const { ARN } = await this.secrets.send(
        new PutSecretValueCommand({ SecretId: name, SecretString: value }),
      );
      return ARN!;
    } catch (error) {
      if (errorName(error) !== "ResourceNotFoundException") throw error;
    }
    const { ARN } = await this.secrets.send(
      new CreateSecretCommand({
        Name: name,
        Description: `Kado worker identities for pool ${pool.poolId}`,
        SecretString: value,
        Tags: this.tags(pool).map((t) => ({ Key: t.key, Value: t.value })),
      }),
    );
    return ARN!;
  }

  public async ensureRole(
    pool: PoolRecord,
    resources: PoolResources,
  ): Promise<string> {
    const c = this.config;
    const roleName = this.name(pool);
    let arn: string;
    try {
      const { Role } = await this.iam.send(
        new CreateRoleCommand({
          RoleName: roleName,
          Path: ROLE_PATH,
          PermissionsBoundary: c.boundaryArn,
          Description: `Kado worker pool ${pool.poolId}`,
          AssumeRolePolicyDocument: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { Service: "ecs-tasks.amazonaws.com" },
                Action: "sts:AssumeRole",
                Condition: {
                  StringEquals: { "aws:SourceAccount": c.accountId },
                },
              },
            ],
          }),
          Tags: this.tags(pool).map((t) => ({ Key: t.key, Value: t.value })),
        }),
      );
      arn = Role!.Arn!;
    } catch (error) {
      if (errorName(error) !== "EntityAlreadyExistsException") throw error;
      const { Role } = await this.iam.send(
        new GetRoleCommand({ RoleName: roleName }),
      );
      arn = Role!.Arn!;
    }

    const statements: Array<Record<string, unknown>> = [
      {
        Sid: "OwnStateOnly",
        Effect: "Allow",
        Action: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
        ],
        Resource: c.fileSystemArn,
        Condition: {
          StringEquals: {
            "elasticfilesystem:AccessPointArn": [
              resources.accessPointArn,
              resources.toolsAccessPointArn,
            ].filter(Boolean),
          },
        },
      },
      {
        Sid: "OwnIdentities",
        Effect: "Allow",
        Action: "secretsmanager:GetSecretValue",
        Resource: [resources.secretArn, c.agentSecretArn].filter(Boolean),
      },
    ];
    if (c.bedrockModel) {
      statements.push({
        Sid: "Models",
        Effect: "Allow",
        Action: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        Resource: [
          "arn:aws:bedrock:*::foundation-model/anthropic.*",
          "arn:aws:bedrock:*::foundation-model/amazon.ergo-1.0",
          `arn:aws:bedrock:*:${c.accountId}:inference-profile/*`,
        ],
      });
    }
    await this.iam.send(
      new PutRolePolicyCommand({
        RoleName: roleName,
        PolicyName: "pool",
        PolicyDocument: JSON.stringify({
          Version: "2012-10-17",
          Statement: statements,
        }),
      }),
    );
    return arn;
  }

  public async registerTaskDefinition(
    pool: PoolRecord,
    resources: PoolResources,
    image?: string,
  ): Promise<string> {
    const c = this.config;
    const imageError = poolImageError({
      image: image ?? pool.image,
      roleImages: pool.roleImages,
    });
    if (imageError) throw new Error(`pool ${pool.poolId}: ${imageError}`);
    const { taskDefinition } = await this.ecs.send(
      new RegisterTaskDefinitionCommand({
        family: this.name(pool),
        networkMode: "awsvpc",
        requiresCompatibilities: ["FARGATE"],
        cpu: String(pool.cpu),
        memory: String(pool.memory),
        runtimePlatform: {
          cpuArchitecture: "ARM64",
          operatingSystemFamily: "LINUX",
        },
        ephemeralStorage: { sizeInGiB: 100 },
        executionRoleArn: c.executionRoleArn,
        taskRoleArn: resources.roleArn,
        volumes: [
          {
            name: "state",
            efsVolumeConfiguration: {
              fileSystemId: c.fileSystemId,
              transitEncryption: "ENABLED",
              authorizationConfig: {
                accessPointId: resources.accessPointId,
                iam: "ENABLED",
              },
            },
          },
          ...(resources.toolsAccessPointId
            ? [
                {
                  name: "tools",
                  efsVolumeConfiguration: {
                    fileSystemId: c.fileSystemId,
                    transitEncryption: "ENABLED" as const,
                    authorizationConfig: {
                      accessPointId: resources.toolsAccessPointId,
                      iam: "ENABLED" as const,
                    },
                  },
                },
              ]
            : []),
        ],
        containerDefinitions: [
          {
            name: CONTAINER,
            image: image ?? pool.image ?? c.image,
            essential: true,
            stopTimeout: 120,
            environment: this.environment(pool, resources, image),
            ...(c.decoyKeySecretArn
              ? {
                  secrets: [
                    { name: DECOY_KEY_ENV, valueFrom: c.decoyKeySecretArn },
                  ],
                }
              : {}),
            mountPoints: [
              {
                sourceVolume: "state",
                containerPath: STATE_MOUNT,
                readOnly: false,
              },
              ...(resources.toolsAccessPointId
                ? [
                    {
                      sourceVolume: "tools",
                      containerPath: TOOLS_MOUNT,
                      readOnly: false,
                    },
                  ]
                : []),
            ],
            logConfiguration: {
              logDriver: "awslogs",
              options: {
                "awslogs-group": c.logGroup,
                "awslogs-region": c.region,
                "awslogs-stream-prefix": `pool-${pool.poolId}`,
              },
            },
          },
        ],
        tags: this.tags(pool),
      }),
    );
    return taskDefinition!.taskDefinitionArn!;
  }

  public async runTask(
    pool: PoolRecord,
    taskDefinitionArn: string,
    slot: number,
    warm = false,
  ): Promise<void> {
    const c = this.config;
    const { failures = [] } = await this.ecs.send(
      new RunTaskCommand({
        cluster: c.clusterArn,
        taskDefinition: taskDefinitionArn,
        launchType: "FARGATE",
        count: 1,
        // A warm container is marked, so a pool keeping fewer can find it.
        startedBy: `slot/${slot}${warm ? "/warm" : ""}`,
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: [...c.subnetIds],
            securityGroups: [c.securityGroupId],
            // Behind the firewall, workers have no public address.
            assignPublicIp: c.assignPublicIp === false ? "DISABLED" : "ENABLED",
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: CONTAINER,
              environment: [
                { name: "KADO_SLOT", value: String(slot) },
                // Stays up while idle; the pool's warm containers.
                ...(warm ? [{ name: "KADO_WARM", value: "1" }] : []),
              ],
            },
          ],
        },
        enableECSManagedTags: true,
        tags: [...this.tags(pool), { key: "kado:slot", value: String(slot) }],
      }),
    );
    if (failures.length > 0) {
      throw new Error(
        `could not start pool ${pool.poolId} slot ${slot}: ${failures.map((f) => f.reason).join(", ")}`,
      );
    }
  }

  public async stopTask(taskArn: string, reason: string): Promise<void> {
    await this.ecs.send(
      new StopTaskCommand({
        cluster: this.config.clusterArn,
        task: taskArn,
        reason,
      }),
    );
  }

  public async deleteResources(pool: PoolRecord): Promise<void> {
    const r = pool.resources;
    let nextToken: string | undefined;
    do {
      const page = await this.ecs.send(
        new ListTaskDefinitionsCommand({
          familyPrefix: this.name(pool),
          status: "ACTIVE",
          nextToken,
        }),
      );
      for (const arn of page.taskDefinitionArns ?? []) {
        await this.ecs.send(
          new DeregisterTaskDefinitionCommand({ taskDefinition: arn }),
        );
      }
      nextToken = page.nextToken;
    } while (nextToken);

    const ignoreMissing = (error: unknown) => {
      if (
        ![
          "NoSuchEntityException",
          "ResourceNotFoundException",
          "AccessPointNotFound",
        ].includes(errorName(error))
      ) {
        throw error;
      }
    };
    await this.iam
      .send(
        new DeleteRolePolicyCommand({
          RoleName: this.name(pool),
          PolicyName: "pool",
        }),
      )
      .catch(ignoreMissing);
    await this.iam
      .send(new DeleteRoleCommand({ RoleName: this.name(pool) }))
      .catch(ignoreMissing);
    if (r.secretArn) {
      // Scheduled, not immediate: the default recovery window applies.
      await this.secrets
        .send(new DeleteSecretCommand({ SecretId: r.secretArn }))
        .catch(ignoreMissing);
    }
    // Only the access points go; the pool's files stay on the file system.
    for (const id of [r.accessPointId, r.toolsAccessPointId]) {
      if (!id) continue;
      await this.efs
        .send(new DeleteAccessPointCommand({ AccessPointId: id }))
        .catch(ignoreMissing);
    }
  }
}

/** The ECS/IAM compute pool adapter, for composition roots to choose. */
export const awsPoolCloud = defineAwsAdapter({
  id: "ecs",
  create: (config: PoolCloudConfig) => new AwsPoolCloud(config),
});
