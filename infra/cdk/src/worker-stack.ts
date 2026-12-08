import { dirname, join } from "node:path";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  MathExpression,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { Table } from "aws-cdk-lib/aws-dynamodb";
import { SecurityGroup, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import { Cluster } from "aws-cdk-lib/aws-ecs";
import {
  FileSystem,
  PerformanceMode,
  ThroughputMode,
} from "aws-cdk-lib/aws-efs";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import {
  ManagedPolicy,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  FilterCriteria,
  FilterRule,
  Runtime,
  StartingPosition,
} from "aws-cdk-lib/aws-lambda";
import { DynamoEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import type { Bucket } from "aws-cdk-lib/aws-s3";
import { type ISecret, Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { ITopic } from "aws-cdk-lib/aws-sns";
import type { Construct } from "constructs";
import {
  efsThroughputAlarm,
  egressAlarms,
  securityNamespace,
  watchEgressLogs,
  watchGuardLogs,
} from "./alarms";
import { type EgressSettings, WorkerEgress } from "./egress";

/**
 * A busy hour of real work stays under ~20M tokens, almost all cache reads;
 * the restart loop of 2026-11-02 ran 30 to 40M an hour for a day.
 */
export const DEFAULT_SPEND_ALARM_TOKENS_PER_HOUR = 30_000_000;

export interface WorkerStackProps extends StackProps {
  readonly installationName: string;
  readonly coordinatorUrl: string;
  readonly table: Table;
  readonly artifacts: Bucket;
  /** The installation's decoy key, which each worker container gets as KADO_DECOY_KEY. */
  readonly decoyKey: ISecret;
  /** Let Claude Code use Amazon Bedrock through each pool's task role. */
  readonly bedrock: boolean;
  /**
   * The Bedrock model (inference profile) Claude Code uses, pinned so it
   * never falls back to a default the account has not enabled.
   */
  readonly bedrockModel: string;
  /** JSON worker settings shared by every pool, such as agent options. */
  readonly settings?: string;
  readonly logRetention: RetentionDays;
  /** Where the workers' alarms send, the installation's one alarm topic. */
  readonly alarmTopic: ITopic;
  /**
   * An alarm fires when the workers' Bedrock model uses more than this many
   * tokens in an hour.
   */
  readonly spendAlarmTokensPerHour?: number;
  /** `kado:egress`: how the pools reach the internet (Phase 3). */
  readonly egress: EgressSettings;
  /**
   * `kado:workerImage`: a published worker image, such as
   * `ghcr.io/openhi-foundation/kado-worker:1.2.3`. Unset builds it from this
   * checkout. The pools' tasks pull it from the registry, which they must be
   * able to reach.
   */
  readonly workerImage?: string;
  /** `kado:egressImage`: a published egress proxy image; unset builds it. */
  readonly egressImage?: string;
}

const COORDINATOR_DIR = dirname(
  require.resolve("@kado/coordinator/package.json"),
);
const REPO_ROOT = join(__dirname, "..", "..", "..");
/** Must match ROLE_PATH in @kado/coordinator's pool provisioner. */
const POOL_ROLE_PATH = "/kado/pools/";

/**
 * What every worker pool shares: the network (outbound only, no NAT), the
 * cluster, the worker image, one encrypted file system, and the provisioner.
 * Pools themselves are records in the coordinator's database; the provisioner
 * gives each its own IAM role, EFS access point, identities and containers
 * at run time, so adding a pool or an organization needs no deploy.
 */
export class WorkerStack extends Stack {
  public constructor(scope: Construct, id: string, props: WorkerStackProps) {
    super(scope, id, props);
    const prefix = props.installationName;

    const vpc = new Vpc(this, "Network", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: SubnetType.PUBLIC, cidrMask: 24 },
      ],
    });
    // An enforcing proxy leaves the workers only the proxy, EFS and the VPC
    // endpoints; the egress construct adds those rules.
    const securityGroup = new SecurityGroup(this, "NoInbound", {
      vpc,
      description: "Kado workers: outbound only",
      allowAllOutbound: !(
        props.egress.mode === "proxy" && props.egress.enforce
      ),
    });

    // Image pulls from ghcr.io go out through the workers' own route, not
    // the ECR endpoints, and the allowlists don't name GHCR's hosts.
    if (
      (props.workerImage || props.egressImage) &&
      props.egress.mode !== "open" &&
      props.egress.enforce
    ) {
      throw new Error(
        "kado:workerImage and kado:egressImage can't be used with enforced egress: Fargate would pull from ghcr.io through the allowlist. Build the images locally, or leave kado:egress unenforced.",
      );
    }

    // Written by `kado cloud credentials`; the placeholder means none.
    const agentCredentials = new Secret(this, "AgentCredentials", {
      description: "Kado's own agent credentials for worker pools",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    const cluster = new Cluster(this, "Cluster", { vpc });
    const egress =
      props.egress.mode === "open"
        ? undefined
        : new WorkerEgress(this, "Egress", {
            vpc,
            cluster,
            workers: securityGroup,
            settings: props.egress,
            installationName: prefix,
            coordinatorUrl: props.coordinatorUrl,
            logRetention: props.logRetention,
            proxyImage: props.egressImage,
          });
    // Journals and uploads outlive any one container. Each pool sees only its
    // own directory, through its own access point. The mount targets sit
    // in the workers' own subnets: behind the firewall, the public subnets
    // send replies to the workers through the firewall, which would see
    // only half of each NFS connection.
    const state = new FileSystem(this, "State", {
      vpc,
      vpcSubnets: egress
        ? { subnets: [...egress.workerSubnets] }
        : { subnetType: SubnetType.PUBLIC },
      encrypted: true,
      performanceMode: PerformanceMode.GENERAL_PURPOSE,
      throughputMode: ThroughputMode.ELASTIC,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    state.connections.allowDefaultPortFrom(securityGroup);

    // A published image is pulled as it is; otherwise it is built here and
    // pushed to this account's asset repository.
    const asset = props.workerImage
      ? undefined
      : new DockerImageAsset(this, "WorkerImage", {
          directory: REPO_ROOT,
          file: "infra/worker/Dockerfile",
          platform: Platform.LINUX_ARM64,
          // Built in this account and never published, so it bundles
          // Claude Code; the published image installs it on first start.
          buildArgs: { AGENTS: "claude,codex,opencode" },
        });
    const imageUri = props.workerImage ?? asset!.imageUri;
    const logGroup = new LogGroup(this, "WorkerLogs", {
      retention: props.logRetention,
    });
    const executionRole = new Role(this, "WorkerExecution", {
      assumedBy: new ServicePrincipal("ecs-tasks.amazonaws.com"),
    });
    asset?.repository.grantPull(executionRole);
    // A pool may run its own image built FROM this one, from a repository
    // named kado-pool-* in this account.
    executionRole.addToPolicy(
      new PolicyStatement({
        actions: [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer",
        ],
        resources: [
          `arn:${this.partition}:ecr:${this.region}:${this.account}:repository/kado-pool-*`,
        ],
      }),
    );
    logGroup.grantWrite(executionRole);
    // ECS injects it into the worker container (never the agent's: the
    // sandbox drops every KADO_ name it isn't given).
    props.decoyKey.grantRead(executionRole);

    const poolSecrets = `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${prefix}/pools/*`;
    // The most any pool role can ever do, whatever the provisioner writes:
    // mount the file system, read secrets, and call models.
    const boundary = new ManagedPolicy(this, "PoolBoundary", {
      description: "Upper limit for every Kado worker pool role",
      statements: [
        new PolicyStatement({
          actions: [
            "elasticfilesystem:ClientMount",
            "elasticfilesystem:ClientWrite",
          ],
          resources: [state.fileSystemArn],
        }),
        new PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [poolSecrets, agentCredentials.secretArn],
        }),
        ...(props.bedrock
          ? [
              new PolicyStatement({
                actions: [
                  "bedrock:InvokeModel",
                  "bedrock:InvokeModelWithResponseStream",
                ],
                resources: [
                  "arn:aws:bedrock:*::foundation-model/anthropic.*",
                  "arn:aws:bedrock:*::foundation-model/amazon.ergo-1.0",
                  `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
                ],
              }),
            ]
          : []),
      ],
    });

    const provisioner = new NodejsFunction(this, "Provisioner", {
      entry: join(COORDINATOR_DIR, "src", "lambda", "pools.ts"),
      handler: "handler",
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(120),
      projectRoot: REPO_ROOT,
      depsLockFilePath: join(REPO_ROOT, "bun.lock"),
      bundling: { minify: true, sourceMap: true, target: "node24" },
      logGroup: new LogGroup(this, "ProvisionerLogs", {
        retention: props.logRetention,
      }),
      environment: {
        KADO_TABLE_NAME: props.table.tableName,
        KADO_ARTIFACT_BUCKET: props.artifacts.bucketName,
        KADO_COORDINATOR_URL: props.coordinatorUrl,
        KADO_POOL_PREFIX: prefix,
        KADO_POOL_ACCOUNT: this.account,
        KADO_POOL_CLUSTER: cluster.clusterArn,
        KADO_POOL_SUBNETS: (egress?.workerSubnets ?? vpc.publicSubnets)
          .map((s) => s.subnetId)
          .join(","),
        ...(egress && !egress.assignPublicIp
          ? { KADO_POOL_ASSIGN_PUBLIC_IP: "DISABLED" }
          : {}),
        ...egress?.environment,
        KADO_POOL_SECURITY_GROUP: securityGroup.securityGroupId,
        KADO_POOL_FILE_SYSTEM_ID: state.fileSystemId,
        KADO_POOL_FILE_SYSTEM_ARN: state.fileSystemArn,
        KADO_POOL_IMAGE: imageUri,
        KADO_POOL_EXECUTION_ROLE: executionRole.roleArn,
        KADO_POOL_BOUNDARY: boundary.managedPolicyArn,
        KADO_POOL_LOG_GROUP: logGroup.logGroupName,
        KADO_AGENT_SECRET_ARN: agentCredentials.secretArn,
        KADO_DECOY_KEY_SECRET_ARN: props.decoyKey.secretArn,
        ...(props.bedrock
          ? { KADO_POOL_BEDROCK_MODEL: props.bedrockModel }
          : {}),
        ...(props.settings ? { KADO_WORKER_SETTINGS: props.settings } : {}),
      },
    });
    props.table.grantReadWriteData(provisioner);
    egress?.grantSync(provisioner);

    const poolRoles = `arn:${this.partition}:iam::${this.account}:role${POOL_ROLE_PATH}${prefix}-pool-*`;
    const clusterCondition = {
      ArnEquals: { "ecs:cluster": cluster.clusterArn },
    };
    for (const statement of [
      // Pool roles: only under the pool path, only with the boundary.
      new PolicyStatement({
        actions: ["iam:CreateRole", "iam:PutRolePolicy"],
        resources: [poolRoles],
        conditions: {
          StringEquals: {
            "iam:PermissionsBoundary": boundary.managedPolicyArn,
          },
        },
      }),
      new PolicyStatement({
        actions: [
          "iam:GetRole",
          "iam:TagRole",
          "iam:DeleteRole",
          "iam:DeleteRolePolicy",
        ],
        resources: [poolRoles],
      }),
      new PolicyStatement({
        actions: ["iam:PassRole"],
        resources: [poolRoles, executionRole.roleArn],
        conditions: {
          StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" },
        },
      }),
      // Task definitions cannot be scoped by name when registered.
      new PolicyStatement({
        actions: [
          "ecs:RegisterTaskDefinition",
          "ecs:DeregisterTaskDefinition",
          "ecs:ListTaskDefinitions",
        ],
        resources: ["*"],
      }),
      new PolicyStatement({
        actions: ["ecs:RunTask"],
        resources: [
          `arn:${this.partition}:ecs:${this.region}:${this.account}:task-definition/${prefix}-pool-*:*`,
        ],
        conditions: clusterCondition,
      }),
      new PolicyStatement({
        actions: ["ecs:ListTasks", "ecs:DescribeTasks", "ecs:StopTask"],
        resources: ["*"],
        conditions: clusterCondition,
      }),
      new PolicyStatement({
        actions: ["ecs:TagResource"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "ecs:CreateAction": ["RunTask", "RegisterTaskDefinition"],
          },
        },
      }),
      new PolicyStatement({
        actions: [
          "elasticfilesystem:CreateAccessPoint",
          "elasticfilesystem:DescribeAccessPoints",
          "elasticfilesystem:TagResource",
        ],
        resources: [state.fileSystemArn],
      }),
      new PolicyStatement({
        actions: [
          "elasticfilesystem:DeleteAccessPoint",
          "elasticfilesystem:TagResource",
        ],
        resources: [
          `arn:${this.partition}:elasticfilesystem:${this.region}:${this.account}:access-point/*`,
        ],
        conditions: {
          StringEquals: { "aws:ResourceTag/kado:installation": prefix },
        },
      }),
      new PolicyStatement({
        actions: [
          "secretsmanager:CreateSecret",
          "secretsmanager:PutSecretValue",
          "secretsmanager:GetSecretValue",
          "secretsmanager:DeleteSecret",
          "secretsmanager:TagResource",
        ],
        resources: [poolSecrets],
      }),
    ]) {
      provisioner.addToRolePolicy(statement);
    }

    // Start containers as soon as a pool has queued work, and keep every
    // pool in line once a minute. Pool records are not watched: the
    // provisioner writes them itself, and a new or changed pool waits at most
    // a minute.
    provisioner.addEventSource(
      new DynamoEventSource(props.table, {
        startingPosition: StartingPosition.LATEST,
        batchSize: 25,
        retryAttempts: 2,
        filters: [
          FilterCriteria.filter({
            dynamodb: {
              NewImage: {
                type: { S: FilterRule.isEqual("assignment") },
                state: { S: FilterRule.isEqual("queued") },
                poolId: { S: FilterRule.exists() },
              },
            },
          }),
          // A Kado org's egress list or an owner's pool changed: bring the
          // allowlist in step now rather than on the next minute.
          ...(egress
            ? [
                FilterCriteria.filter({
                  dynamodb: {
                    NewImage: {
                      type: { S: FilterRule.or("kado_org", "owner") },
                    },
                  },
                }),
              ]
            : []),
        ],
      }),
    );
    new Rule(this, "PoolSchedule", {
      description: "Keep every worker pool in line with its settings",
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(provisioner, { retryAttempts: 0 })],
    });

    // Phase 4: the guard's lines from the workers, and the egress logs.
    const namespace = securityNamespace(prefix);
    watchGuardLogs(this, "WorkerGuard", logGroup, namespace);
    efsThroughputAlarm(this, {
      fileSystemId: state.fileSystemId,
      topic: props.alarmTopic,
    });
    if (egress?.logGroups.dns) {
      watchEgressLogs(this, {
        namespace,
        dns: egress.logGroups.dns,
        ...(egress.logGroups.proxy ? { proxy: egress.logGroups.proxy } : {}),
        ...(egress.logGroups.firewall
          ? { firewall: egress.logGroups.firewall }
          : {}),
      });
      egressAlarms(this, {
        namespace,
        topic: props.alarmTopic,
        enforce: props.egress.enforce,
        proxy: Boolean(egress.logGroups.proxy),
        firewall: Boolean(egress.logGroups.firewall),
      });
    }

    if (props.bedrock) {
      this.spendAlarm(
        props.bedrockModel,
        props.spendAlarmTokensPerHour ?? DEFAULT_SPEND_ALARM_TOKENS_PER_HOUR,
        props.alarmTopic,
      );
    }

    new CfnOutput(this, "AgentCredentialsSecretArn", {
      value: agentCredentials.secretArn,
    });
  }

  /**
   * Every token the workers' model reads or writes in an hour, cached or
   * not. A run that keeps restarting shows up here first: each restart is a
   * whole agent run.
   */
  private spendAlarm(model: string, tokensPerHour: number, topic: ITopic) {
    const metric = (name: string) =>
      new Metric({
        namespace: "AWS/Bedrock",
        metricName: name,
        dimensionsMap: { ModelId: model },
        statistic: "Sum",
        period: Duration.hours(1),
      });
    const alarm = new Alarm(this, "BedrockTokensPerHour", {
      alarmDescription: `Kado's workers used more than ${tokensPerHour.toLocaleString("en-US")} ${model} tokens in an hour. Check kado status for a task that keeps restarting.`,
      metric: new MathExpression({
        expression: "FILL(i, 0) + FILL(o, 0) + FILL(r, 0) + FILL(w, 0)",
        usingMetrics: {
          i: metric("InputTokenCount"),
          o: metric("OutputTokenCount"),
          r: metric("CacheReadInputTokenCount"),
          w: metric("CacheWriteInputTokenCount"),
        },
        label: "Bedrock tokens per hour",
        period: Duration.hours(1),
      }),
      threshold: tokensPerHour,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new SnsAction(topic));
  }
}
