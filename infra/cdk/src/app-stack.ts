import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ArnFormat,
  CfnOutput,
  Duration,
  SecretValue,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import {
  DomainName,
  SecurityPolicy,
  HttpApi,
  type CfnApi,
  type CfnStage,
} from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  Certificate,
  CertificateValidation,
} from "aws-cdk-lib/aws-certificatemanager";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { Table } from "aws-cdk-lib/aws-dynamodb";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  FilterCriteria,
  Runtime,
  StartingPosition,
} from "aws-cdk-lib/aws-lambda";
import {
  DynamoEventSource,
  SqsDlq,
  SqsEventSource,
} from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  AaaaRecord,
  ARecord,
  HostedZone,
  RecordTarget,
} from "aws-cdk-lib/aws-route53";
import { ApiGatewayv2DomainProperties } from "aws-cdk-lib/aws-route53-targets";
import type { Bucket } from "aws-cdk-lib/aws-s3";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { guardAlarms, securityNamespace, watchGuardLogs } from "./alarms";

export interface AppStackProps extends StackProps {
  /** Names the secrets QA runs use: `<installationName>/secrets/...`. */
  readonly installationName: string;
  readonly table: Table;
  readonly artifacts: Bucket;
  /** Where QA screenshots are published, and the domain serving them. */
  readonly screenshots: Bucket;
  readonly screenshotsDomain: string;
  readonly leaseSeconds: number;
  /** Each organization's monthly cap in dollars until an operator sets one. */
  readonly defaultMonthlyCapUsd: number;
  readonly apiRateLimit: number;
  readonly apiBurstLimit: number;
  readonly logRetention: RetentionDays;
  /**
   * The API's own name, such as api.example.org. A public Route 53 zone of that
   * exact name must already exist in the account and be delegated, so the
   * certificate validates during the deploy.
   */
  readonly domainName?: string;
  /** The router's model on Bedrock until a catalog names another. */
  readonly routerModel: string;
  /** Subscribed to the installation's alarm topic, if given. */
  readonly alarmEmail?: string;
  /**
   * True once worker egress enforces. Until then the guard's refusals and
   * holds are counted but page nobody: the guard only logs off-list hosts,
   * and what it still refuses (a repository's deny list) is routine.
   */
  readonly egressEnforce?: boolean;
}

const COORDINATOR_DIR = dirname(
  require.resolve("@kado/coordinator/package.json"),
);
const REPO_ROOT = join(__dirname, "..", "..", "..");

/** Amazon Nova Canvas on Bedrock, which makes runs' pictures. */
const IMAGE_MODEL = "amazon.nova-canvas-v1:0";

/**
 * APIs, handlers, queues, and recovery. No VPC and no always-on server: every
 * component is pay-per-use.
 */
export class AppStack extends Stack {
  /** The coordinator's HTTPS endpoint, for workers. */
  public readonly apiUrl: string;
  /** Every alarm in the installation, this stack's and the workers', sends here. */
  public readonly alarmTopic: Topic;
  /** The installation's decoy key, shared with the workers. */
  public readonly decoyKey: Secret;

  public constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);

    const adminSecret = new Secret(this, "OperatorToken", {
      description: "Kado operator token; the CLI reads it with AWS credentials",
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });

    // Keys the checksums of the decoys Kado plants in runs, so only this
    // installation can mint one that stops a run. The coordinator reads it
    // at start-up and the workers get it as KADO_DECOY_KEY; agents never do.
    const decoyKey = new Secret(this, "DecoyKey", {
      description:
        "Kado decoy checksum key; shared by the coordinator and workers",
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    this.decoyKey = decoyKey;

    // Filled in by `kado connect github`. Until then it holds a placeholder
    // and GitHub stays disconnected.
    const gitHubSecret = new Secret(this, "GitHubApp", {
      description:
        "Kado GitHub App: app id, private key, webhook secret, account login",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Filled in by `kado github connect-account`, which is optional: the
    // account's user token lets Kado move cards across organizations. The
    // coordinator writes it back each time it refreshes the token.
    const gitHubAccountSecret = new Secret(this, "GitHubAccount", {
      description:
        "Kado's account user token for cross-organization board cards",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Filled in by `kado slack connect`: the Slack app's signing secret and
    // OAuth client. Until then Slack stays disconnected.
    const slackSecret = new Secret(this, "SlackApp", {
      description: "Kado Slack app: signing secret, client id and secret",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Bot tokens by workspace, written by the OAuth callback when a
    // workspace Kado serves installs the app.
    const slackInstallsSecret = new Secret(this, "SlackInstalls", {
      description: "Kado Slack bot tokens, one per installed workspace",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Filled in by `kado models keys`: API keys for model providers other
    // than Bedrock, such as a router on the Anthropic or OpenAI API.
    const modelKeysSecret = new Secret(this, "ModelKeys", {
      description: "Kado model provider API keys",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Filled in by `kado org figma`: Figma tokens by Kado org (or GitHub
    // organization login), which the coordinator uses to read, and to write
    // where an owner allowed it. Whether the MCP write tools take a personal
    // access token is not yet verified.
    const figmaSecret = new Secret(this, "FigmaTokens", {
      description: "Kado Figma tokens, one per organization",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    // Filled in by `kado org connect <org> contextnest`: nest keys by Kado org
    // and connection label. Only the coordinator reads them; no worker does.
    const contextNestSecret = new Secret(this, "ContextNestKeys", {
      description: "Kado ContextNest nest keys, one per connected nest",
      secretStringValue: SecretValue.unsafePlainText("{}"),
    });

    const ingressDlq = new Queue(this, "IngressDeadLetters", {
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });
    const ingressQueue = new Queue(this, "Ingress", {
      visibilityTimeout: Duration.seconds(180),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: ingressDlq, maxReceiveCount: 5 },
    });
    const dispatchDlq = new Queue(this, "DispatchDeadLetters", {
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    const environment = {
      KADO_TABLE_NAME: props.table.tableName,
      KADO_ARTIFACT_BUCKET: props.artifacts.bucketName,
      KADO_ADMIN_SECRET_ARN: adminSecret.secretArn,
      KADO_DECOY_KEY_SECRET_ARN: decoyKey.secretArn,
      KADO_GITHUB_SECRET_ARN: gitHubSecret.secretArn,
      KADO_GITHUB_ACCOUNT_SECRET_ARN: gitHubAccountSecret.secretArn,
      KADO_SLACK_SECRET_ARN: slackSecret.secretArn,
      KADO_SLACK_INSTALLS_SECRET_ARN: slackInstallsSecret.secretArn,
      KADO_INGRESS_QUEUE_URL: ingressQueue.queueUrl,
      KADO_LEASE_MS: String(props.leaseSeconds * 1000),
      KADO_DEFAULT_MONTHLY_CAP_USD: String(props.defaultMonthlyCapUsd),
      KADO_ROUTER_MODEL: props.routerModel,
      KADO_MODEL_KEYS_SECRET_ARN: modelKeysSecret.secretArn,
      KADO_FIGMA_SECRET_ARN: figmaSecret.secretArn,
      KADO_CONTEXTNEST_SECRET_ARN: contextNestSecret.secretArn,
      // The model runs' image tool uses, called by the coordinator only.
      KADO_IMAGE_MODEL: IMAGE_MODEL,
      // Logins QA runs may use, one secret each under this prefix.
      KADO_SECRET_PREFIX: `${props.installationName}/secrets`,
      KADO_SCREENSHOTS_BUCKET: props.screenshots.bucketName,
      KADO_SCREENSHOTS_DOMAIN: props.screenshotsDomain,
    };

    // Every function's logs: Kado's guard can run in any of them.
    const functionLogs: Array<LogGroup> = [];
    // The hosted build wraps some functions (src/lambda/hosted/) to add what
    // only it has, such as reading GFL text; the public copy has no such folder.
    const lambdaEntry = (entry: string) => {
      const hosted = join(COORDINATOR_DIR, "src", "lambda", "hosted", entry);
      return existsSync(hosted)
        ? hosted
        : join(COORDINATOR_DIR, "src", "lambda", entry);
    };
    const handler = (name: string, entry: string, timeout: Duration) =>
      new NodejsFunction(this, name, {
        entry: lambdaEntry(entry),
        handler: "handler",
        runtime: Runtime.NODEJS_24_X,
        architecture: Architecture.ARM_64,
        memorySize: 512,
        timeout,
        environment,
        projectRoot: REPO_ROOT,
        depsLockFilePath: join(REPO_ROOT, "bun.lock"),
        bundling: { minify: true, sourceMap: true, target: "node24" },
        logGroup: (() => {
          const group = new LogGroup(this, `${name}Logs`, {
            retention: props.logRetention,
          });
          functionLogs.push(group);
          return group;
        })(),
      });

    const api = handler("Api", "api.ts", Duration.seconds(29));
    // The router reads each Slack message while processing its event, and
    // turns that need only Kado's tools are answered here: each gets at
    // most a minute, and a turn starts only with 20 seconds to spare after
    // it. Within the ingress queue's visibility timeout (180 seconds).
    const ingress = handler(
      "IngressProcessor",
      "ingress.ts",
      Duration.seconds(150),
    );
    ingress.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          "arn:aws:bedrock:*::foundation-model/anthropic.*",
          `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
        ],
      }),
    );
    // Runs' pictures are made here, with Kado's own account: workers hold
    // no credential and reach no new host. The Api also runs `kado chat`
    // turns, so it gets the same Claude grant as ingress.
    api.addToRolePolicy(
      new PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          "arn:aws:bedrock:*::foundation-model/anthropic.*",
          `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
          `arn:aws:bedrock:${this.region}::foundation-model/${IMAGE_MODEL}`,
        ],
      }),
    );
    const dispatch = handler("Dispatcher", "dispatch.ts", Duration.seconds(60));
    const recovery = handler("Recovery", "recovery.ts", Duration.seconds(120));
    // Both Dispatcher (delivery targets with Lead) and Recovery (periodic Lead
    // sweep) invoke Bedrock like ingress/api.
    for (const fn of [dispatch, recovery]) {
      fn.addToRolePolicy(
        new PolicyStatement({
          actions: ["bedrock:InvokeModel"],
          resources: [
            "arn:aws:bedrock:*::foundation-model/anthropic.*",
            `arn:aws:bedrock:*:${this.account}:inference-profile/*`,
          ],
        }),
      );
    }
    // It runs every minute anyway. Lambda's own async retries (two by
    // default) would triple a failing run, and each run can cost hundreds of
    // GitHub calls from one installation's hourly limit.
    recovery.configureAsyncInvoke({ retryAttempts: 0 });

    // What the provider charges: published rates to price each model call
    // (the lambdas that take a run's result), and the account's bill to
    // check Kado's figure against (recovery alone does). Neither has a
    // resource to name.
    for (const fn of [api, ingress, dispatch, recovery]) {
      fn.addToRolePolicy(
        new PolicyStatement({
          actions: ["pricing:GetProducts"],
          resources: ["*"],
        }),
      );
    }
    recovery.addToRolePolicy(
      new PolicyStatement({
        actions: ["ce:GetCostAndUsage"],
        resources: ["*"],
      }),
    );

    for (const fn of [api, ingress, dispatch, recovery]) {
      props.table.grantReadWriteData(fn);
    }
    props.artifacts.grantPut(api);
    // Images from Slack and GitHub, kept for the runs they came with.
    props.artifacts.grantPut(ingress, "attachments/*");
    // Follow-up runs, which recovery starts, bring the PR's images too.
    props.artifacts.grantPut(recovery, "attachments/*");
    // Saved agent sessions go back to the worker that resumes them.
    props.artifacts.grantRead(api);
    props.artifacts.grantRead(dispatch);
    props.artifacts.grantRead(recovery);
    adminSecret.grantRead(api);
    for (const fn of [api, ingress, dispatch, recovery]) {
      decoyKey.grantRead(fn);
      gitHubSecret.grantRead(fn);
      gitHubAccountSecret.grantRead(fn);
      gitHubAccountSecret.grantWrite(fn);
      slackSecret.grantRead(fn);
      slackInstallsSecret.grantRead(fn);
      modelKeysSecret.grantRead(fn);
    }
    // Webhooks attach issues' Figma frames; the assistant's tools read Figma.
    figmaSecret.grantRead(ingress);
    figmaSecret.grantRead(api);
    // Runs' notes are read from a nest when the webhook builds them, and
    // the API tests a nest when it's connected.
    contextNestSecret.grantRead(ingress);
    contextNestSecret.grantRead(api);
    // Per-org connection secrets (`kado/connections/<org>/<provider>/<account>`)
    // are read first; the shared secret above stays readable as the fallback.
    for (const fn of [ingress, api]) {
      fn.addToRolePolicy(
        new PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: "kado/connections/*",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
      );
    }
    // Only the OAuth callback adds a workspace's token.
    slackInstallsSecret.grantWrite(api);
    // Logins for QA runs. The API stores them (from the CLI and Slack's
    // modal) and hands a QA run's worker its organization's; delivery
    // reads them only to take their values out of what it posts. Workers
    // have no Secrets Manager access of their own.
    const qaSecrets = `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${props.installationName}/secrets/*`;
    api.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "secretsmanager:CreateSecret",
          "secretsmanager:PutSecretValue",
          "secretsmanager:GetSecretValue",
          "secretsmanager:DeleteSecret",
        ],
        resources: [qaSecrets],
      }),
    );
    for (const fn of [dispatch, recovery]) {
      fn.addToRolePolicy(
        new PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [qaSecrets],
        }),
      );
      // Delivery publishes QA reports' screenshots, and nothing else there.
      props.screenshots.grantPut(fn, "qa/*");
    }
    // Pictures runs made go under qa/ with the screenshots, linked from the issue or PR they're posted on.
    props.screenshots.grantPut(api, "qa/*");
    ingressQueue.grantSendMessages(api);

    ingress.addEventSource(
      new SqsEventSource(ingressQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
      }),
    );

    dispatch.addEventSource(
      new DynamoEventSource(props.table, {
        startingPosition: StartingPosition.LATEST,
        batchSize: 25,
        retryAttempts: 5,
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
        onFailure: new SqsDlq(dispatchDlq),
        filters: [
          FilterCriteria.filter({
            eventName: ["INSERT"],
            dynamodb: {
              NewImage: { type: { S: ["outbox"] } },
            },
          }),
        ],
      }),
    );

    new Rule(this, "RecoverySchedule", {
      description: "Expire leases and redeliver pending status updates",
      schedule: Schedule.rate(Duration.minutes(1)),
      targets: [new LambdaFunction(recovery, { retryAttempts: 0 })],
    });

    const domain = props.domainName
      ? this.apiDomain(props.domainName)
      : undefined;
    const httpApi = new HttpApi(this, "Http", {
      description: "Kado coordinator",
      // The custom name is the way in; the default endpoint would skip its TLS policy.
      ...(domain ? { disableExecuteApiEndpoint: true } : {}),
      defaultIntegration: new HttpLambdaIntegration("Coordinator", api),
      ...(domain ? { defaultDomainMapping: { domainName: domain } } : {}),
    });
    const stage = httpApi.defaultStage!.node.defaultChild as CfnStage;
    stage.addPropertyOverride("DefaultRouteSettings", {
      ThrottlingRateLimit: props.apiRateLimit,
      ThrottlingBurstLimit: props.apiBurstLimit,
    });

    this.alarmTopic = new Topic(this, "AlarmTopic", {
      displayName: "Kado alarms",
    });
    // Who hears is the operator's business, not the repository's: subscribe
    // with `aws sns subscribe` or name one with kado:alarmEmail.
    if (props.alarmEmail) {
      this.alarmTopic.addSubscription(new EmailSubscription(props.alarmEmail));
    }
    const notify = new SnsAction(this.alarmTopic);

    for (const [name, queue] of [
      ["IngressDeadLetters", ingressDlq],
      ["DispatchDeadLetters", dispatchDlq],
    ] as const) {
      const alarm = new Alarm(this, `${name}Alarm`, {
        alarmDescription: `Messages in ${name}; inspect and redrive them`,
        metric: queue.metricApproximateNumberOfMessagesVisible({
          period: Duration.minutes(5),
        }),
        threshold: 0,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(notify);
    }
    for (const [name, fn] of [
      ["Api", api],
      ["Recovery", recovery],
    ] as const) {
      const alarm = new Alarm(this, `${name}ErrorsAlarm`, {
        alarmDescription: `${name} function errors`,
        metric: fn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 0,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(notify);
    }

    // Phase 4: the guard's decisions and decoy hits, wherever they're
    // logged. A decoy pages at once.
    const namespace = securityNamespace(props.installationName);
    for (const group of functionLogs) {
      watchGuardLogs(
        this,
        group.node.id.replace(/Logs$/, "Guard"),
        group,
        namespace,
      );
    }
    guardAlarms(this, namespace, this.alarmTopic, {
      enforce: props.egressEnforce ?? false,
    });

    this.apiUrl = props.domainName
      ? `https://${props.domainName}`
      : httpApi.apiEndpoint;
    // An installation that adds a name later still has a worker stack
    // importing the execute-api endpoint, and CloudFormation refuses to drop
    // an export in use. Keep it; it costs nothing.
    // (httpApi.apiEndpoint throws once the endpoint is disabled; the attribute is still there.)
    if (props.domainName) {
      this.exportValue((httpApi.node.defaultChild as CfnApi).attrApiEndpoint);
    }
    new CfnOutput(this, "ApiUrl", { value: this.apiUrl });
    new CfnOutput(this, "AlarmTopicArn", { value: this.alarmTopic.topicArn });
    new CfnOutput(this, "AdminSecretArn", { value: adminSecret.secretArn });
    new CfnOutput(this, "GitHubSecretArn", { value: gitHubSecret.secretArn });
    new CfnOutput(this, "GitHubAccountSecretArn", {
      value: gitHubAccountSecret.secretArn,
    });
    new CfnOutput(this, "SlackSecretArn", { value: slackSecret.secretArn });
    new CfnOutput(this, "ModelKeysSecretArn", {
      value: modelKeysSecret.secretArn,
    });
    new CfnOutput(this, "SlackInstallsSecretArn", {
      value: slackInstallsSecret.secretArn,
    });
    new CfnOutput(this, "FigmaSecretArn", { value: figmaSecret.secretArn });
    new CfnOutput(this, "ContextNestSecretArn", {
      value: contextNestSecret.secretArn,
    });
    new CfnOutput(this, "ScreenshotsDomain", {
      value: props.screenshotsDomain,
    });
  }

  /** A certificate, custom domain and alias records in the name's own zone. */
  private apiDomain(domainName: string): DomainName {
    const zone = HostedZone.fromLookup(this, "ApiZone", { domainName });
    const certificate = new Certificate(this, "ApiCertificate", {
      domainName,
      validation: CertificateValidation.fromDns(zone),
    });
    const domain = new DomainName(this, "ApiDomain", {
      domainName,
      certificate,
      securityPolicy: SecurityPolicy.TLS_1_2,
    });
    const target = RecordTarget.fromAlias(
      new ApiGatewayv2DomainProperties(
        domain.regionalDomainName,
        domain.regionalHostedZoneId,
      ),
    );
    new ARecord(this, "ApiAlias", { zone, target });
    new AaaaRecord(this, "ApiAliasV6", { zone, target });
    return domain;
  }
}
