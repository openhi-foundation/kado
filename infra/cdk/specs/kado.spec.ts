import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { buildInstallation } from "../src/kado";

const synth = (context: Record<string, unknown> = {}) => {
  const app = new App({ context });
  const { data, application } = buildInstallation(app, {
    account: "111111111111",
    region: "us-east-1",
  });
  return {
    data: Template.fromStack(data),
    app: Template.fromStack(application),
    names: [data.stackName, application.stackName],
  };
};

const { data, app, names } = synth();

describe("data stack", () => {
  it("retains the table with recovery, a stream, and the coordinator keys", () => {
    data.hasResource("AWS::DynamoDB::Table", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: Match.objectLike({
        BillingMode: "PAY_PER_REQUEST",
        DeletionProtectionEnabled: true,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        StreamSpecification: { StreamViewType: "NEW_IMAGE" },
        TimeToLiveSpecification: {
          AttributeName: "expiresAtEpoch",
          Enabled: true,
        },
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        GlobalSecondaryIndexes: [
          Match.objectLike({ IndexName: "gsi1" }),
          Match.objectLike({
            IndexName: "byType",
            KeySchema: [
              { AttributeName: "type", KeyType: "HASH" },
              { AttributeName: "pk", KeyType: "RANGE" },
            ],
          }),
        ],
      }),
    });
  });

  it("retains a private, TLS-only artifact bucket with expiry", () => {
    data.hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({ ExpirationInDays: 90, Status: "Enabled" }),
          ]),
        },
      }),
    });
    data.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });
});

describe("QA screenshots", () => {
  it("are kept 90 days in a private bucket that only CloudFront reads", () => {
    data.hasResource("AWS::S3::Bucket", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: Match.objectLike({
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        }),
        BucketEncryption: Match.anyValue(),
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Id: "expire-screenshots",
              ExpirationInDays: 90,
              Status: "Enabled",
            }),
          ]),
        },
      }),
    });
    data.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
    data.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: "qa/*",
            ViewerProtocolPolicy: "redirect-to-https",
          }),
        ],
        // Anything outside qa/ is turned away before the bucket.
        DefaultCacheBehavior: Match.objectLike({
          FunctionAssociations: [
            Match.objectLike({ EventType: "viewer-request" }),
          ],
        }),
      }),
    });
    // CloudFront reads objects; nothing may list the bucket.
    const policies = JSON.stringify(
      data.findResources("AWS::S3::BucketPolicy"),
    );
    expect(policies).toContain("cloudfront.amazonaws.com");
    expect(policies).not.toContain("s3:ListBucket");
  });

  it("are written by delivery only, under qa/, and the coordinator learns the domain", () => {
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    const dispatch = JSON.stringify(
      policies.find(([id]) => id.startsWith("Dispatcher"))?.[1],
    );
    expect(dispatch).toContain("/qa/*");
    const ingress = JSON.stringify(
      policies.find(([id]) => id.startsWith("IngressProcessor"))?.[1],
    );
    expect(ingress).not.toContain("/qa/*");
    const fn = Object.values(app.findResources("AWS::Lambda::Function"))[0] as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    };
    const vars = fn.Properties.Environment.Variables;
    expect(vars.KADO_SECRET_PREFIX).toBe("kado/secrets");
    expect(vars.KADO_DEFAULT_MONTHLY_CAP_USD).toBe("100");
    expect(vars.KADO_SCREENSHOTS_DOMAIN).toBeDefined();
    expect(vars.KADO_SCREENSHOTS_BUCKET).toBeDefined();
  });
});

describe("QA logins", () => {
  it("are reachable by the coordinator only under its own secrets prefix", () => {
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    const api = JSON.stringify(
      policies.find(([id]) => id.startsWith("Api"))?.[1],
    );
    expect(api).toContain(":secret:kado/secrets/*");
    expect(api).toContain("secretsmanager:CreateSecret");
    const dispatch = JSON.stringify(
      policies.find(([id]) => id.startsWith("Dispatcher"))?.[1],
    );
    // Delivery only reads them, to take values out of what it posts.
    expect(dispatch).toContain(
      '{"Action":"secretsmanager:GetSecretValue","Effect":"Allow","Resource":{"Fn::Join":["",["arn:",{"Ref":"AWS::Partition"},":secretsmanager:us-east-1:111111111111:secret:kado/secrets/*"]]}}',
    );
    // Never the pools' secrets, which sit beside them. Per-org connection
    // secrets are the one other path the coordinator reads.
    // No other role (dispatch, QA) reaches any kado secret but its logins.
    for (const [id, policy] of policies) {
      if (id.startsWith("Api") || id.startsWith("IngressProcessor")) continue;
      for (const path of JSON.stringify(policy).match(/:secret:kado\/[^"]*/g) ??
        []) {
        expect(path).toBe(":secret:kado/secrets/*");
      }
    }
    // Only the ingress and API roles read per-org connection secrets.
    const withConnections = policies
      .filter(([, p]) => JSON.stringify(p).includes("kado/connections/*"))
      .map(([id]) => id);
    expect(withConnections.length).toBeGreaterThan(0);
    for (const id of withConnections) {
      expect(id.startsWith("Api") || id.startsWith("IngressProcessor")).toBe(
        true,
      );
    }
  });
});

describe("application stack", () => {
  it("runs four arm64 Node 24 functions outside any VPC", () => {
    app.resourceCountIs("AWS::Lambda::Function", 4);
    const functions = app.findResources("AWS::Lambda::Function");
    for (const fn of Object.values(functions)) {
      expect(fn.Properties.Runtime).toBe("nodejs24.x");
      expect(fn.Properties.Architectures).toEqual(["arm64"]);
      expect(fn.Properties.VpcConfig).toBeUndefined();
    }
    app.resourceCountIs("AWS::EC2::VPC", 0);
    app.resourceCountIs("AWS::EC2::NatGateway", 0);
  });

  it("reports partial batch failures from the queue and the stream", () => {
    app.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: Match.objectLike({
        "Fn::GetAtt": Match.arrayWith([Match.stringLikeRegexp("Ingress")]),
      }),
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
    app.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      StartingPosition: "LATEST",
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      FilterCriteria: {
        Filters: [
          {
            Pattern: JSON.stringify({
              eventName: ["INSERT"],
              dynamodb: { NewImage: { type: { S: ["outbox"] } } },
            }),
          },
        ],
      },
    });
  });

  it("sends failed ingress to a dead-letter queue with an alarm", () => {
    app.hasResourceProperties("AWS::SQS::Queue", {
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 5 }),
    });
    // Two dead-letter queues, two functions' errors, and the guard's three.
    app.resourceCountIs("AWS::CloudWatch::Alarm", 7);
  });

  it("lets the dispatcher read change sets to publish them", () => {
    const policies = JSON.stringify(app.findResources("AWS::IAM::Policy"));
    expect(policies).toContain("s3:GetObject*");
  });

  it("lets ingress save images under attachments/ only", () => {
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    const ingress = policies.find(([id]) => id.startsWith("IngressProcessor"));
    const text = JSON.stringify(ingress?.[1]);
    expect(text).toContain("s3:PutObject");
    expect(text).toContain("/attachments/*");
    expect(text).not.toContain('"/*"]');
  });

  it("generates the operator token instead of taking one", () => {
    app.hasResourceProperties("AWS::SecretsManager::Secret", {
      GenerateSecretString: Match.objectLike({ PasswordLength: 48 }),
    });
  });

  it("gives the coordinator the decoy key's secret, never its value", () => {
    const text = JSON.stringify(app.toJSON());
    expect(text).toContain("KADO_DECOY_KEY_SECRET_ARN");
    expect(text).not.toContain('"KADO_DECOY_KEY"');
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    for (const name of ["Api", "IngressProcessor", "Dispatcher", "Recovery"]) {
      const policy = policies.find(([id]) => id.startsWith(name));
      expect(JSON.stringify(policy?.[1])).toContain("DecoyKey");
    }
  });

  it("throttles the API and runs recovery every minute", () => {
    app.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      DefaultRouteSettings: {
        ThrottlingRateLimit: 20,
        ThrottlingBurstLimit: 40,
      },
    });
    app.hasResourceProperties("AWS::Events::Rule", {
      ScheduleExpression: "rate(1 minute)",
    });
  });

  it("never retries a failed recovery run: the next minute's run is the retry", () => {
    app.resourceCountIs("AWS::Lambda::EventInvokeConfig", 1);
    app.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      MaximumRetryAttempts: 0,
      FunctionName: { Ref: Match.stringLikeRegexp("^Recovery") },
    });
  });

  it("grants Dispatcher and Recovery scoped Bedrock InvokeModel access for Lead", () => {
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    for (const name of ["Dispatcher", "Recovery"]) {
      const policy = policies.find(([id]) => id.startsWith(name));
      const text = JSON.stringify(policy?.[1]);
      expect(text).toContain("bedrock:InvokeModel");
      expect(text).toContain("foundation-model/anthropic.*");
      expect(text).toContain("inference-profile/*");
    }
  });

  it("grants Api, IngressProcessor, Dispatcher, and Recovery read-only access to ModelKeys", () => {
    const [modelKeysId] = Object.entries(
      app.findResources("AWS::SecretsManager::Secret"),
    )
      .filter(([id]) => id.startsWith("ModelKeys"))
      .map(([id]) => id);
    expect(modelKeysId).toBeDefined();
    const policies = Object.entries(app.findResources("AWS::IAM::Policy"));
    const asArray = <T>(value: T | Array<T> | undefined): Array<T> =>
      value === undefined ? [] : Array.isArray(value) ? value : [value];
    const refsModelKeys = (resource: unknown): boolean =>
      typeof resource === "object" &&
      resource !== null &&
      "Ref" in resource &&
      (resource as { Ref?: unknown }).Ref === modelKeysId;

    for (const name of ["Api", "IngressProcessor", "Dispatcher", "Recovery"]) {
      const policy = policies.find(([id]) => id.startsWith(name));
      const statements: Array<{
        Effect?: string;
        Action?: string | Array<string>;
        Resource?: unknown;
      }> = policy?.[1]?.Properties?.PolicyDocument?.Statement ?? [];
      const matching = statements.filter(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Resource).some((r) => refsModelKeys(r)),
      );
      expect(
        matching.some((s) =>
          asArray(s.Action).includes("secretsmanager:GetSecretValue"),
        ),
      ).toBe(true);
      expect(
        matching.some((s) =>
          asArray(s.Action).some((a) =>
            [
              "secretsmanager:PutSecretValue",
              "secretsmanager:UpdateSecret",
              "secretsmanager:DeleteSecret",
            ].includes(a),
          ),
        ),
      ).toBe(false);
    }
  });

  it("bounds log retention", () => {
    const groups = app.findResources("AWS::Logs::LogGroup");
    expect(Object.keys(groups)).toHaveLength(4);
    for (const group of Object.values(groups)) {
      expect(group.Properties.RetentionInDays).toBe(30);
    }
  });

  it("sends every alarm to one topic, emailed only when an address is given", () => {
    const [topic] = Object.keys(app.findResources("AWS::SNS::Topic"));
    app.resourceCountIs("AWS::SNS::Topic", 1);
    const alarms = Object.entries(app.findResources("AWS::CloudWatch::Alarm"));
    expect(alarms.length).toBeGreaterThan(0);
    for (const [id, alarm] of alarms) {
      // LogOnly alarms are counted for review and page nobody.
      expect(alarm.Properties.AlarmActions).toEqual(
        id.includes("LogOnly") ? undefined : [{ Ref: topic }],
      );
    }
    app.resourceCountIs("AWS::SNS::Subscription", 0);
    app.hasOutput("AlarmTopicArn", {});
    synth({ "kado:alarmEmail": "ops@example.com" }).app.hasResourceProperties(
      "AWS::SNS::Subscription",
      { Protocol: "email", Endpoint: "ops@example.com" },
    );
  });

  it("takes the alarm email from the deploy's environment when context has none", () => {
    process.env.KADO_ALARM_EMAIL = "ci@example.com";
    try {
      synth().app.hasResourceProperties("AWS::SNS::Subscription", {
        Protocol: "email",
        Endpoint: "ci@example.com",
      });
    } finally {
      delete process.env.KADO_ALARM_EMAIL;
    }
  });

  it("exports what the CLI needs", () => {
    app.hasOutput("ApiUrl", {});
    app.hasOutput("AdminSecretArn", {});
    app.hasOutput("GitHubSecretArn", {});
  });
});

describe("installation", () => {
  it("names stacks after the installation", () => {
    expect(names).toEqual(["kado-data", "kado-app"]);
  });

  it("rejects names that would make invalid resource names", () => {
    expect(() => synth({ "kado:installationName": "Bad Name" })).toThrow(
      /lowercase/,
    );
  });
});

describe("worker pools", () => {
  const withWorker = (extra: Record<string, unknown> = {}) => {
    const cdkApp = new App({
      context: { "kado:cloudWorker": "fargate", ...extra },
    });
    const { worker } = buildInstallation(cdkApp, {
      account: "111111111111",
      region: "us-east-1",
    });
    return Template.fromStack(worker!);
  };
  const policies = (template: Template) =>
    Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (p) =>
        p.Properties.PolicyDocument.Statement as Array<Record<string, unknown>>,
    );

  it("lets the workers' execution role read the decoy key, and tells the provisioner where it is", () => {
    const template = withWorker();
    const text = JSON.stringify(template.toJSON());
    expect(text).toContain("KADO_DECOY_KEY_SECRET_ARN");
    expect(JSON.stringify(policies(template))).toContain("DecoyKey");
  });

  it("builds its images locally unless published ones are named", () => {
    const text = JSON.stringify(withWorker().toJSON());
    expect(text).toContain("cdk-hnb659fds-container-assets");
    expect(text).not.toContain("ghcr.io");
  });

  it("runs published images from GHCR instead of building them", () => {
    const published = withWorker({
      "kado:workerImage": "ghcr.io/openhi-foundation/kado-worker:1.2.3",
      "kado:egressImage": "ghcr.io/openhi-foundation/kado-egress:1.2.3",
    });
    const text = JSON.stringify(published.toJSON());
    expect(text).toContain("ghcr.io/openhi-foundation/kado-worker:1.2.3");
    expect(text).toContain("ghcr.io/openhi-foundation/kado-egress:1.2.3");
    expect(text).not.toContain("container-assets");
  });

  it("refuses published images under enforced egress", () => {
    expect(() =>
      withWorker({
        "kado:workerImage": "ghcr.io/openhi-foundation/kado-worker:1.2.3",
        "kado:egress": { mode: "proxy", enforce: true },
      }),
    ).toThrow(/enforced egress/);
  });

  it("is not created unless asked for", () => {
    const cdkApp = new App();
    expect(
      buildInstallation(cdkApp, {
        account: "111111111111",
        region: "us-east-1",
      }).worker,
    ).toBeUndefined();
  });

  it("runs no worker containers itself: pools are coordinator records", () => {
    // With egress open, the network is as it was before the allowlist.
    const template = withWorker({ "kado:egress": { mode: "open" } });
    template.resourceCountIs("AWS::ECS::Service", 0);
    template.resourceCountIs("AWS::ECS::TaskDefinition", 0);
    template.resourceCountIs("AWS::EFS::AccessPoint", 0);
    template.resourceCountIs("AWS::EC2::NatGateway", 0);
    const groups = template.findResources("AWS::EC2::SecurityGroup");
    for (const group of Object.values(groups)) {
      expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    }
    template.hasOutput("AgentCredentialsSecretArn", {});
  });

  it("keeps state on encrypted, retained EFS reachable only over NFS from workers", () => {
    const template = withWorker({ "kado:egress": { mode: "open" } });
    template.hasResource("AWS::EFS::FileSystem", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({ Encrypted: true }),
    });
    const ingress = template.findResources("AWS::EC2::SecurityGroupIngress");
    expect(Object.values(ingress).map((r) => r.Properties.FromPort)).toEqual([
      2049,
    ]);
  });

  it("caps every pool role with a boundary, and allows Bedrock only when enabled", () => {
    const boundary = (template: Template) =>
      JSON.stringify(template.findResources("AWS::IAM::ManagedPolicy"));
    const plain = boundary(withWorker());
    expect(plain).toContain("elasticfilesystem:ClientMount");
    expect(plain).toContain("secretsmanager:GetSecretValue");
    expect(plain).not.toContain("bedrock:InvokeModel");
    expect(plain).not.toContain("iam:");
    expect(
      boundary(withWorker({ "kado:cloudWorkerBedrock": "true" })),
    ).toContain("bedrock:InvokeModel");
  });

  it("lets the provisioner create roles only under the pool path and with the boundary", () => {
    const statements = policies(withWorker());
    const create = statements.find((s) =>
      JSON.stringify(s.Action).includes("iam:CreateRole"),
    )!;
    expect(JSON.stringify(create.Resource)).toContain(
      ":role/kado/pools/kado-pool-*",
    );
    expect(JSON.stringify(create.Condition)).toContain(
      "iam:PermissionsBoundary",
    );
    const pass = statements.find((s) =>
      JSON.stringify(s.Action).includes("iam:PassRole"),
    )!;
    expect(pass.Condition).toEqual({
      StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" },
    });
    const run = statements.find((s) => s.Action === "ecs:RunTask")!;
    expect(JSON.stringify(run.Resource)).toContain(
      "task-definition/kado-pool-*",
    );
    expect(JSON.stringify(run.Condition)).toContain("ecs:cluster");
    // Nothing else in IAM.
    const iam = statements
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
      .filter((a) => String(a).startsWith("iam:"));
    expect(new Set(iam)).toEqual(
      new Set([
        "iam:CreateRole",
        "iam:PutRolePolicy",
        "iam:GetRole",
        "iam:TagRole",
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:PassRole",
      ]),
    );
  });

  it("runs the provisioner on queued pool work and every minute", () => {
    const template = withWorker();
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FilterCriteria: {
        Filters: Match.arrayWith([
          {
            Pattern: Match.stringLikeRegexp('"poolId"'),
          },
        ]),
      },
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      ScheduleExpression: "rate(1 minute)",
    });
  });

  it("alarms when the workers' model burns more tokens in an hour than the limit", () => {
    // The egress alarms are there either way; the spend alarm only with
    // Bedrock.
    const spend = (t: ReturnType<typeof withWorker>) =>
      Object.fromEntries(
        Object.entries(t.findResources("AWS::CloudWatch::Alarm")).filter(
          ([id]) => id.startsWith("BedrockTokensPerHour"),
        ),
      );
    expect(spend(withWorker())).toEqual({});
    expect(
      Object.keys(spend(withWorker({ "kado:cloudWorkerBedrock": "true" }))),
    ).toHaveLength(1);
    const template = withWorker({
      "kado:cloudWorkerBedrock": "true",
      "kado:spendAlarmTokensPerHour": 1000,
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Threshold: 1000,
      EvaluationPeriods: 1,
      ComparisonOperator: "GreaterThanThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: Match.anyValue(),
    });
    const alarm = JSON.stringify(spend(template));
    for (const metric of [
      "InputTokenCount",
      "OutputTokenCount",
      "CacheReadInputTokenCount",
      "CacheWriteInputTokenCount",
    ]) {
      expect(alarm).toContain(metric);
    }
    expect(alarm).toContain("us.anthropic.claude-sonnet-5-5");
  });

  it("rejects an unknown worker kind", () => {
    expect(() => withWorker({ "kado:cloudWorker": "ec3" })).toThrow(/fargate/);
  });
});

describe("API domain", () => {
  const zoneContext = {
    "hosted-zone:account=111111111111:domainName=api.example.com:region=us-east-1":
      { Id: "/hostedzone/Z0EXAMPLE", Name: "api.example.com." },
  };
  const withDomain = () => {
    const { application, worker } = buildInstallation(
      new App({
        context: {
          ...zoneContext,
          "kado:domainName": "api.example.com",
          "kado:cloudWorker": "fargate",
        },
      }),
      { account: "111111111111", region: "us-east-1" },
    );
    return {
      application,
      app: Template.fromStack(application),
      worker: Template.fromStack(worker!),
    };
  };

  it("serves the API on its own name, validated in its own zone", () => {
    const { app: template } = withDomain();
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "api.example.com",
      ValidationMethod: "DNS",
      DomainValidationOptions: [
        { DomainName: "api.example.com", HostedZoneId: "Z0EXAMPLE" },
      ],
    });
    template.hasResourceProperties("AWS::ApiGatewayV2::DomainName", {
      DomainName: "api.example.com",
    });
    template.resourceCountIs("AWS::ApiGatewayV2::ApiMapping", 1);
    for (const type of ["A", "AAAA"]) {
      template.hasResourceProperties("AWS::Route53::RecordSet", {
        Name: "api.example.com.",
        Type: type,
        HostedZoneId: "Z0EXAMPLE",
      });
    }
    template.hasOutput("ApiUrl", { Value: "https://api.example.com" });
  });

  it("keeps exporting the execute-api endpoint for older worker stacks", () => {
    const exportNames = (stack: Parameters<typeof Template.fromStack>[0]) =>
      Object.values(Template.fromStack(stack).toJSON().Outputs ?? {})
        .map((o) => (o as { Export?: { Name: string } }).Export?.Name)
        .filter((n): n is string => n?.includes("ApiEndpoint") ?? false);
    const before = buildInstallation(
      new App({ context: { "kado:cloudWorker": "fargate" } }),
      { account: "111111111111", region: "us-east-1" },
    );
    const wanted = exportNames(before.application);
    expect(wanted).toHaveLength(1);
    expect(exportNames(withDomain().application)).toEqual(wanted);
  });

  it("points worker pools at the named API", () => {
    const fn = Object.values(
      withDomain().worker.findResources("AWS::Lambda::Function"),
    ).find((f) => f.Properties.Environment?.Variables?.KADO_POOL_PREFIX)!;
    expect(fn.Properties.Environment.Variables.KADO_COORDINATOR_URL).toBe(
      "https://api.example.com",
    );
  });

  it("adds nothing without a name", () => {
    app.resourceCountIs("AWS::CertificateManager::Certificate", 0);
    app.resourceCountIs("AWS::ApiGatewayV2::DomainName", 0);
  });

  it("refuses a name that is not a host name", () => {
    expect(() =>
      buildInstallation(
        new App({
          context: { "kado:domainName": "https://api.example.com" },
        }),
      ),
    ).toThrow(/not a host name/);
  });
});

// The stage files are hosted-only; a copy without them skips these.
describe.skipIf(!existsSync(join(__dirname, "..", "stages")))(
  "stage settings",
  () => {
    const stage = (context: Record<string, unknown>) =>
      buildInstallation(new App({ context }), {
        account: "111111111111",
        region: "us-east-1",
      });
    const provisionerEnv = (worker: Parameters<typeof Template.fromStack>[0]) =>
      Object.values(
        Template.fromStack(worker).findResources("AWS::Lambda::Function"),
      ).find((f) => f.Properties.Environment?.Variables?.KADO_POOL_PREFIX)!
        .Properties.Environment.Variables as Record<string, unknown>;

    it("reads a stage file and adds the pool infrastructure it asks for", () => {
      const { worker } = stage({ "kado:stage": "dev" });
      expect(worker).toBeDefined();
      expect(provisionerEnv(worker!).KADO_POOL_BEDROCK_MODEL).toBe(
        "us.anthropic.claude-sonnet-5-5",
      );
    });

    it("lets explicit context override the stage file", () => {
      const { worker } = stage({
        "kado:stage": "prod",
        "kado:cloudWorkerModel": "us.anthropic.claude-opus-5-5",
      });
      expect(provisionerEnv(worker!).KADO_POOL_BEDROCK_MODEL).toBe(
        "us.anthropic.claude-opus-5-5",
      );
    });

    it("names no organizations or pools, beyond the API's own host", () => {
      for (const name of ["dev", "prod"]) {
        const { "kado:domainName": host, ...rest } = z
          .record(z.string(), z.unknown())
          .parse(
            JSON.parse(
              readFileSync(
                join(__dirname, "..", "stages", `${name}.json`),
                "utf8",
              ),
            ),
          );
        expect(host).toMatch(/^api\.[a-z0-9.-]+$/);
        expect(JSON.stringify(rest)).not.toMatch(/pool|repositor/i);
      }
    });

    it("refuses a stage with no file or a bad name", () => {
      expect(() => stage({ "kado:stage": "staging" })).toThrow(/no stage file/);
      expect(() => stage({ "kado:stage": "../dev" })).toThrow(
        /not a stage name/,
      );
    });
  },
);
