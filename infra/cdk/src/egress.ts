import { join } from "node:path";
import {
  dnsFirewallDomains,
  EGRESS_MODES,
  EGRESS_PROXY_PORT,
  egressAllowlist,
  type EgressMode,
} from "@kado/protocol";
import { awsEndpointHosts, suricataRules } from "@kado/coordinator";
import { z } from "zod";
import { Duration, Fn, RemovalPolicy, Stack, Token } from "aws-cdk-lib";
import {
  CfnEIP,
  CfnNatGateway,
  CfnRoute,
  GatewayVpcEndpointAwsService,
  InterfaceVpcEndpointAwsService,
  Peer,
  Port,
  PrivateSubnet,
  RouterType,
  SecurityGroup,
  type ISubnet,
  type Vpc,
} from "aws-cdk-lib/aws-ec2";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import {
  ContainerImage,
  CpuArchitecture,
  FargateService,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
  type ICluster,
} from "aws-cdk-lib/aws-ecs";
import {
  NetworkLoadBalancer,
  Protocol,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import {
  AnyPrincipal,
  type IGrantable,
  PolicyStatement,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import {
  LogGroup,
  ResourcePolicy,
  type RetentionDays,
} from "aws-cdk-lib/aws-logs";
import {
  CfnFirewall,
  CfnFirewallPolicy,
  CfnLoggingConfiguration,
  CfnRuleGroup,
} from "aws-cdk-lib/aws-networkfirewall";
import {
  CfnFirewallDomainList,
  CfnFirewallRuleGroup,
  CfnFirewallRuleGroupAssociation,
  CfnResolverQueryLoggingConfig,
  CfnResolverQueryLoggingConfigAssociation,
} from "aws-cdk-lib/aws-route53resolver";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
} from "aws-cdk-lib/aws-s3";
import {
  DnsRecordType,
  PrivateDnsNamespace,
} from "aws-cdk-lib/aws-servicediscovery";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";

/**
 * `kado:egress`: how an installation's worker pools reach the internet.
 * `proxy` sends them through Squid, `firewall` through AWS Network
 * Firewall, and `open` keeps the network as it was before Phase 3.
 * `enforce` false logs what would be refused and refuses nothing.
 */
export interface EgressSettings {
  readonly mode: EgressMode;
  readonly enforce: boolean;
  /** Proxy mode: Squid tasks; 2 puts them behind an internal NLB. */
  readonly replicas: 1 | 2;
  /** Firewall mode: AZs with a firewall endpoint and NAT gateway. */
  readonly azs: 1 | 2;
  /** Firewall mode: a subnet and rule group per Kado org. Not built yet. */
  readonly perOrg: boolean;
}

/** New installations get the proxy, logging only, until someone enforces. */
export const DEFAULT_EGRESS: EgressSettings = {
  mode: "proxy",
  enforce: false,
  replicas: 1,
  azs: 1,
  perOrg: false,
};

/** `kado:egress` as given: each setting is checked below, by name. */
const EgressContext = z.record(z.string(), z.unknown());

export const parseEgressSettings = (value: unknown): EgressSettings => {
  if (value === undefined) return DEFAULT_EGRESS;
  const parsed =
    typeof value === "string"
      ? EgressContext.safeParse(JSON.parse(value))
      : EgressContext.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      'kado:egress must be an object such as { "mode": "proxy" }',
    );
  }
  const raw = parsed.data;
  const known = new Set(["mode", "enforce", "replicas", "azs", "perOrg"]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`kado:egress has no setting "${key}"`);
  }
  const mode = (raw.mode ?? DEFAULT_EGRESS.mode) as EgressMode;
  if (!EGRESS_MODES.includes(mode)) {
    throw new Error(
      `kado:egress mode must be ${EGRESS_MODES.join(", ")}, not "${String(raw.mode)}"`,
    );
  }
  const oneOrTwo = (key: "replicas" | "azs"): 1 | 2 => {
    const v = raw[key] ?? DEFAULT_EGRESS[key];
    if (v !== 1 && v !== 2) {
      throw new Error(`kado:egress ${key} must be 1 or 2`);
    }
    return v;
  };
  const flag = (key: "enforce" | "perOrg"): boolean => {
    const v = raw[key] ?? DEFAULT_EGRESS[key];
    if (typeof v !== "boolean") {
      throw new Error(`kado:egress ${key} must be true or false`);
    }
    return v;
  };
  const settings: EgressSettings = {
    mode,
    enforce: flag("enforce"),
    replicas: oneOrTwo("replicas"),
    azs: oneOrTwo("azs"),
    perOrg: flag("perOrg"),
  };
  if (settings.perOrg && mode === "firewall") {
    throw new Error(
      "kado:egress perOrg isn't built yet: firewall mode uses one list for every Kado org. Leave it out.",
    );
  }
  return settings;
};

/** Where the coordinator writes the proxy's files in the rules bucket. */
export const EGRESS_PREFIX = "egress/";

const PRIVATE_CIDRS = ["10.0.16.0/20", "10.0.32.0/20"];
const FIREWALL_CIDRS = ["10.0.2.0/28", "10.0.2.16/28"];

/** The ISO year and week of a date, such as 2026-W47. */
export const refreshWeek = (now: Date = new Date()): string => {
  const d = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  // The Thursday of this week decides its year.
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - start) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};

export interface WorkerEgressProps {
  readonly vpc: Vpc;
  readonly cluster: ICluster;
  /** The workers' security group. */
  readonly workers: SecurityGroup;
  readonly settings: EgressSettings;
  readonly installationName: string;
  readonly coordinatorUrl: string;
  readonly logRetention: RetentionDays;
  /** A published proxy image to run instead of building infra/egress. */
  readonly proxyImage?: string;
}

/**
 * Phase 3's egress allowlist for worker pools, in the mode the stage picks.
 * Both modes get the DNS Firewall, so lookups can't carry data out, and
 * VPC endpoints for what Fargate itself needs (image pulls and logs),
 * which never goes through a proxy. The list itself is the coordinator's:
 * these resources start with the base list and the provisioner keeps them
 * in step with every Kado org's egress setting.
 */
export class WorkerEgress extends Construct {
  /** Subnets worker tasks run in. */
  public readonly workerSubnets: ReadonlyArray<ISubnet>;
  public readonly assignPublicIp: boolean;
  /** Where Squid, the firewall and DNS Firewall log, for the alarms. */
  public readonly logGroups: {
    proxy?: LogGroup;
    firewall?: LogGroup;
    dns?: LogGroup;
  } = {};
  /** The provisioner's environment for the egress sync and pool tasks. */
  public readonly environment: Record<string, string> = {};
  private readonly statements: Array<PolicyStatement> = [];
  private readonly region: string;
  private readonly logRetention: RetentionDays;
  private resourceLogs?: LogGroup;

  public constructor(scope: Construct, id: string, props: WorkerEgressProps) {
    super(scope, id);
    const { vpc, settings } = props;
    const stack = Stack.of(this);
    this.region = stack.region;
    this.logRetention = props.logRetention;
    const firewall = settings.mode === "firewall";

    const logs = (name: string) =>
      new LogGroup(this, name, {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      });

    // Firewall mode moves workers into private subnets behind the firewall;
    // proxy mode keeps them where they are.
    // Groups AWS delivers logs to itself: firewall alerts, DNS queries.
    const vended: Array<LogGroup> = [];
    let firewallParts: FirewallParts | undefined;
    if (firewall) {
      const alerts = logs("FirewallAlerts");
      vended.push(alerts);
      this.logGroups.firewall = alerts;
      firewallParts = this.firewall(props, alerts);
      this.workerSubnets = firewallParts.workerSubnets;
      this.assignPublicIp = false;
    } else {
      this.workerSubnets = vpc.publicSubnets;
      this.assignPublicIp = true;
    }

    // Interface endpoints sit in as many AZs as the rest of egress uses.
    const endpointAzs = firewall ? settings.azs : settings.replicas;
    const endpointSubnets = this.workerSubnets.slice(0, endpointAzs);
    const endpoints = new SecurityGroup(this, "EndpointSecurityGroup", {
      vpc,
      description:
        "Kado worker VPC endpoints: HTTPS from workers and the proxy",
      allowAllOutbound: false,
    });
    endpoints.addIngressRule(
      props.workers,
      Port.tcp(443),
      "HTTPS from Kado workers",
    );
    // Private DNS is VPC-wide: once these endpoints exist, every task in the
    // VPC resolves ECR, logs and the rest to them, Squid included. Its image
    // pulls and its awslogs driver come through here (S3 goes through the
    // gateway, which no security group filters).
    // Every AWS service the pools use is reached here, never through the
    // proxy or the firewall: hostnames can't tell accounts apart, and these
    // policies can. Only this account's principals, and where the service
    // names the resource's account, only this account's resources. Bedrock
    // and STS can't take the resource condition: foundation models and
    // AWS's inference profiles aren't this account's, and most STS calls
    // name no resource.
    for (const [name, service, ownResources] of [
      ["SecretsManager", InterfaceVpcEndpointAwsService.SECRETS_MANAGER, true],
      ["Sts", InterfaceVpcEndpointAwsService.STS, false],
      ["BedrockRuntime", InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME, false],
      ["EcrApi", InterfaceVpcEndpointAwsService.ECR, true],
      ["EcrDocker", InterfaceVpcEndpointAwsService.ECR_DOCKER, true],
      ["Logs", InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS, true],
    ] as const) {
      const endpoint = vpc.addInterfaceEndpoint(name, {
        service,
        subnets: { subnets: [...endpointSubnets] },
        securityGroups: [endpoints],
        privateDnsEnabled: true,
        open: false,
      });
      endpoint.addToPolicy(
        new PolicyStatement({
          principals: [new AnyPrincipal()],
          actions: ["*"],
          resources: ["*"],
          conditions: {
            StringEquals: { "aws:PrincipalAccount": stack.account },
            // Calls that name no resource, such as ECR's
            // GetAuthorizationToken, have no resource account.
            ...(ownResources
              ? {
                  StringEqualsIfExists: {
                    "aws:ResourceAccount": stack.account,
                  },
                }
              : {}),
          },
        }),
      );
    }
    const s3 = vpc.addGatewayEndpoint("S3", {
      service: GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnets: [...this.workerSubnets] }],
    });
    // This account's principals on this account's buckets, and ECR's own
    // layer bucket for image pulls, which AWS owns.
    s3.addToPolicy(
      new PolicyStatement({
        principals: [new AnyPrincipal()],
        actions: ["s3:*"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "aws:PrincipalAccount": stack.account,
            "aws:ResourceAccount": stack.account,
          },
        },
      }),
    );
    s3.addToPolicy(
      new PolicyStatement({
        principals: [new AnyPrincipal()],
        actions: ["s3:GetObject"],
        resources: [
          `arn:${stack.partition}:s3:::prod-${stack.region}-starport-layer-bucket/*`,
        ],
      }),
    );

    const enforcedProxy = settings.mode === "proxy" && settings.enforce;
    if (enforcedProxy) {
      props.workers.addEgressRule(
        endpoints,
        Port.tcp(443),
        "VPC endpoints: AWS services, image pulls and logs",
      );
      props.workers.addEgressRule(
        Peer.prefixList(this.s3PrefixList()),
        Port.tcp(443),
        "S3 through its gateway endpoint: image layers and artifacts",
      );
    }

    const region = stack.region;
    // The endpoints' private names must still resolve under the DNS
    // Firewall, and are reached around the proxy.
    const endpointHosts = awsEndpointHosts(region);
    const internalNames = [
      `*.efs.${region}.amazonaws.com`,
      ...endpointHosts.map((h) => (h.startsWith(".") ? `*${h}` : h)),
      `*.${region}.compute.internal`,
      "*.ec2.internal",
    ];
    const noProxy = [
      "localhost",
      "127.0.0.1",
      "169.254.169.254",
      "169.254.170.2",
      `.efs.${region}.amazonaws.com`,
      ...endpointHosts,
    ];

    if (settings.mode === "proxy") {
      this.logGroups.proxy = logs("ProxyLogs");
      const proxy = this.proxy(props, this.logGroups.proxy);
      endpoints.addIngressRule(
        proxy.securityGroup,
        Port.tcp(443),
        "HTTPS from the egress proxy: its image pulls and logs",
      );
      internalNames.push(proxy.dnsName);
      Object.assign(this.environment, {
        KADO_EGRESS_BUCKET: proxy.bucket.bucketName,
        KADO_EGRESS_PREFIX: EGRESS_PREFIX,
        KADO_POOL_EGRESS_PROXY: `http://${proxy.host}:${EGRESS_PROXY_PORT}`,
        KADO_POOL_NO_PROXY: noProxy.join(","),
      });
      this.statements.push(
        new PolicyStatement({
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: [proxy.bucket.arnForObjects(`${EGRESS_PREFIX}*`)],
        }),
        // Without ListBucket, HeadObject on a missing key is a 403, not a
        // 404, and the sync can't tell a first deploy from a refusal.
        new PolicyStatement({
          actions: ["s3:ListBucket"],
          resources: [proxy.bucket.bucketArn],
          conditions: {
            StringLike: { "s3:prefix": [`${EGRESS_PREFIX}*`] },
          },
        }),
      );
    }
    if (firewallParts) {
      Object.assign(this.environment, {
        KADO_EGRESS_RULE_GROUP_ARN: firewallParts.ruleGroup.attrRuleGroupArn,
      });
      this.statements.push(
        new PolicyStatement({
          actions: [
            "network-firewall:DescribeRuleGroup",
            "network-firewall:UpdateRuleGroup",
          ],
          resources: [firewallParts.ruleGroup.attrRuleGroupArn],
        }),
      );
    }

    const queries = logs("DnsQueries");
    vended.push(queries);
    this.logGroups.dns = queries;
    const dns = this.dnsFirewall(props, internalNames, queries);
    Object.assign(this.environment, {
      KADO_EGRESS_MODE: settings.mode,
      KADO_EGRESS_ENFORCE: settings.enforce ? "1" : "0",
      KADO_EGRESS_DNS_LIST_ID: dns.attrId,
      KADO_EGRESS_DNS_EXTRA: internalNames.join(","),
    });
    this.statements.push(
      new PolicyStatement({
        actions: [
          "route53resolver:ListFirewallDomains",
          "route53resolver:UpdateFirewallDomains",
        ],
        resources: [dns.attrArn],
      }),
    );

    // Vended log delivery (DNS query logs, firewall alerts) writes to these
    // groups for this account only.
    new ResourcePolicy(this, "LogDelivery", {
      policyStatements: [
        new PolicyStatement({
          principals: [new ServicePrincipal("delivery.logs.amazonaws.com")],
          actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
          resources: vended.map((g) => g.logGroupArn),
          conditions: {
            StringEquals: { "aws:SourceAccount": stack.account },
          },
        }),
      ],
    });
  }

  /** What the provisioner needs to keep the allowlist in step. */
  public grantSync(grantee: IGrantable): void {
    for (const statement of this.statements) {
      grantee.grantPrincipal.addToPrincipalPolicy(statement);
    }
  }

  /** The base list as the CDK app knows it, before the first sync. */
  private baseList(coordinatorUrl: string): Array<string> {
    // The API's own host, when the URL is known now; the sync adds it from
    // the resolved URL either way.
    if (Token.isUnresolved(coordinatorUrl)) return egressAllowlist();
    return egressAllowlist([new URL(coordinatorUrl).hostname]);
  }

  /** An explicit log group for a custom resource's Lambda, so it has retention. */
  private customResourceLogs(): LogGroup {
    // AwsCustomResource shares one Lambda per stack, so it needs one group.
    this.resourceLogs ??= new LogGroup(this, "CustomResourceLogs", {
      retention: this.logRetention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    return this.resourceLogs;
  }

  /** The S3 gateway endpoint's prefix list in this region. */
  private s3PrefixList(): string {
    const lookup = new AwsCustomResource(this, "S3PrefixList", {
      onUpdate: {
        service: "EC2",
        action: "describeManagedPrefixLists",
        parameters: {
          Filters: [
            {
              Name: "prefix-list-name",
              Values: [`com.amazonaws.${this.region}.s3`],
            },
          ],
        },
        physicalResourceId: PhysicalResourceId.of(
          `s3-prefix-list-${this.region}`,
        ),
        outputPaths: ["PrefixLists.0.PrefixListId"],
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
      installLatestAwsSdk: false,
      logGroup: this.customResourceLogs(),
    });
    return lookup.getResponseField("PrefixLists.0.PrefixListId");
  }

  /**
   * Squid on Fargate with a public IP, reached only from the workers: one
   * task under a private DNS name, or two behind an internal NLB.
   */
  private proxy(props: WorkerEgressProps, logGroup: LogGroup) {
    const { vpc, settings } = props;
    const bucket = new Bucket(this, "Rules", {
      versioned: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Each sync rewrites the rules; old versions are only needed briefly.
      lifecycleRules: [
        {
          id: "expire-noncurrent-rules",
          noncurrentVersionExpiration: Duration.days(30),
          expiredObjectDeleteMarker: true,
        },
      ],
    });
    const proxySg = new SecurityGroup(this, "ProxySecurityGroup", {
      vpc,
      description: "Kado egress proxy: from workers only, out to the internet",
      allowAllOutbound: true,
    });
    // A published image is pulled as it is, so its Debian updates arrive
    // with the release; built here, each week is a new asset.
    const image = props.proxyImage
      ? ContainerImage.fromRegistry(props.proxyImage)
      : ContainerImage.fromDockerImageAsset(
          new DockerImageAsset(this, "ProxyImage", {
            directory: join(__dirname, "..", "..", "egress"),
            platform: Platform.LINUX_ARM64,
            // A new week is a new asset: the first deploy of each week
            // rebuilds Squid with Debian's latest security updates.
            buildArgs: { KADO_REFRESH: refreshWeek() },
          }),
        );
    const task = new FargateTaskDefinition(this, "ProxyTask", {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    });
    task.addContainer("Squid", {
      image,
      essential: true,
      portMappings: [{ containerPort: EGRESS_PROXY_PORT }],
      environment: {
        KADO_EGRESS_BUCKET: bucket.bucketName,
        KADO_EGRESS_PREFIX: EGRESS_PREFIX,
        KADO_EGRESS_ENFORCE: settings.enforce ? "1" : "0",
        AWS_REGION: Stack.of(this).region,
      },
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "squid" }),
    });
    bucket.grantRead(task.taskRole, `${EGRESS_PREFIX}*`);

    const service = new FargateService(this, "Proxy", {
      cluster: props.cluster,
      taskDefinition: task,
      desiredCount: settings.replicas,
      assignPublicIp: true,
      vpcSubnets: { subnets: [...vpc.publicSubnets] },
      securityGroups: [proxySg],
      // A new task starts before the old one stops.
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      ...(settings.replicas === 1
        ? {
            cloudMapOptions: {
              cloudMapNamespace: new PrivateDnsNamespace(this, "Namespace", {
                name: `${props.installationName}-egress.internal`,
                vpc,
              }),
              name: "proxy",
              dnsRecordType: DnsRecordType.A,
              dnsTtl: Duration.seconds(10),
            },
          }
        : {}),
    });

    if (settings.replicas === 1) {
      proxySg.addIngressRule(
        props.workers,
        Port.tcp(EGRESS_PROXY_PORT),
        "Kado workers",
      );
      if (settings.enforce) {
        props.workers.addEgressRule(
          proxySg,
          Port.tcp(EGRESS_PROXY_PORT),
          "the egress proxy",
        );
      }
      const host = `proxy.${props.installationName}-egress.internal`;
      return {
        bucket,
        service,
        securityGroup: proxySg,
        host,
        dnsName: `*.${props.installationName}-egress.internal`,
      };
    }

    const nlbSg = new SecurityGroup(this, "ProxyBalancerSecurityGroup", {
      vpc,
      description: "Kado egress proxy balancer: from workers only",
      allowAllOutbound: false,
    });
    nlbSg.addIngressRule(
      props.workers,
      Port.tcp(EGRESS_PROXY_PORT),
      "Kado workers",
    );
    nlbSg.addEgressRule(proxySg, Port.tcp(EGRESS_PROXY_PORT), "Squid tasks");
    proxySg.addIngressRule(
      nlbSg,
      Port.tcp(EGRESS_PROXY_PORT),
      "the proxy's balancer",
    );
    if (settings.enforce) {
      props.workers.addEgressRule(
        nlbSg,
        Port.tcp(EGRESS_PROXY_PORT),
        "the egress proxy's balancer",
      );
    }
    const nlb = new NetworkLoadBalancer(this, "ProxyBalancer", {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnets: [...vpc.publicSubnets] },
      securityGroups: [nlbSg],
      crossZoneEnabled: true,
    });
    nlb
      .addListener("Proxy", { port: EGRESS_PROXY_PORT, protocol: Protocol.TCP })
      .addTargets("Squid", {
        port: EGRESS_PROXY_PORT,
        protocol: Protocol.TCP,
        targets: [
          service.loadBalancerTarget({
            containerName: "Squid",
            containerPort: EGRESS_PROXY_PORT,
          }),
        ],
        deregistrationDelay: Duration.seconds(30),
        healthCheck: { protocol: Protocol.TCP, interval: Duration.seconds(10) },
      });
    return {
      bucket,
      service,
      securityGroup: proxySg,
      host: nlb.loadBalancerDnsName,
      dnsName: `*.elb.${Stack.of(this).region}.amazonaws.com`,
    };
  }

  /**
   * Answers lookups only for the allowlist and the names the installation
   * needs itself; every other name gets NXDOMAIN, or only an alert in the
   * log while logging.
   */
  private dnsFirewall(
    props: WorkerEgressProps,
    internalNames: ReadonlyArray<string>,
    queries: LogGroup,
  ): CfnFirewallDomainList {
    const prefix = props.installationName;
    const allowed = new CfnFirewallDomainList(this, "DnsAllowed", {
      name: `${prefix}-egress-allowed`,
      domains: dnsFirewallDomains(this.baseList(props.coordinatorUrl), {
        extra: [
          ...internalNames,
          ...(Token.isUnresolved(props.coordinatorUrl)
            ? [Fn.select(2, Fn.split("/", props.coordinatorUrl))]
            : []),
        ],
      }),
    });
    const everything = new CfnFirewallDomainList(this, "DnsEverything", {
      name: `${prefix}-egress-everything`,
      domains: ["*"],
    });
    const group = new CfnFirewallRuleGroup(this, "DnsRules", {
      name: `${prefix}-egress`,
      firewallRules: [
        {
          firewallDomainListId: allowed.attrId,
          priority: 100,
          action: "ALLOW",
          // Allowed names often answer with a CNAME to a CDN's name
          // (github.com's assets, the registries). By default each name in
          // the chain is checked again and the CDN's isn't on the list.
          // Only the name the client asked for is chosen by the run.
          firewallDomainRedirectionAction: "TRUST_REDIRECTION_DOMAIN",
        },
        props.settings.enforce
          ? {
              firewallDomainListId: everything.attrId,
              priority: 200,
              action: "BLOCK",
              blockResponse: "NXDOMAIN",
            }
          : {
              firewallDomainListId: everything.attrId,
              priority: 200,
              action: "ALERT",
            },
      ],
    });
    new CfnFirewallRuleGroupAssociation(this, "DnsRulesAssociation", {
      firewallRuleGroupId: group.attrId,
      vpcId: props.vpc.vpcId,
      priority: 101,
      name: `${prefix}-egress`,
    });
    const logging = new CfnResolverQueryLoggingConfig(this, "DnsQueryLogging", {
      name: `${prefix}-egress`,
      destinationArn: queries.logGroupArn,
    });
    new CfnResolverQueryLoggingConfigAssociation(this, "DnsQueryLoggingVpc", {
      resolverQueryLogConfigId: logging.attrId,
      resourceId: props.vpc.vpcId,
    });
    return allowed;
  }

  /**
   * Private subnets for the workers, a firewall subnet and a NAT gateway per
   * AZ, and routes from the workers to the firewall endpoint to the NAT
   * gateway to the internet gateway, with the way back through the firewall
   * too.
   */
  private firewall(props: WorkerEgressProps, alerts: LogGroup): FirewallParts {
    const { vpc, settings } = props;
    const prefix = props.installationName;
    const azs = vpc.availabilityZones.slice(0, settings.azs);
    const ruleGroup = new CfnRuleGroup(this, "FirewallRules", {
      ruleGroupName: `${prefix}-egress`,
      type: "STATEFUL",
      // Fixed when created: room for every Kado org's hosts.
      capacity: 2000,
      description: "Kado egress allowlist; the coordinator keeps it in step",
      ruleGroup: {
        rulesSource: {
          rulesString: suricataRules(this.baseList(props.coordinatorUrl)),
        },
        statefulRuleOptions: { ruleOrder: "STRICT_ORDER" },
      },
    });
    const policy = new CfnFirewallPolicy(this, "FirewallPolicy", {
      firewallPolicyName: `${prefix}-egress`,
      firewallPolicy: {
        statelessDefaultActions: ["aws:forward_to_sfe"],
        statelessFragmentDefaultActions: ["aws:forward_to_sfe"],
        statefulEngineOptions: { ruleOrder: "STRICT_ORDER" },
        // drop_strict, not drop_established: the first packet of a flow
        // and UDP to any address are dropped too, unless a rule passes
        // them. The rules pass the TCP handshake on 443 and 80 themselves.
        statefulDefaultActions: settings.enforce
          ? ["aws:drop_strict", "aws:alert_strict"]
          : ["aws:alert_strict"],
        statefulRuleGroupReferences: [
          { resourceArn: ruleGroup.attrRuleGroupArn, priority: 1 },
        ],
      },
    });

    const firewallSubnets = azs.map(
      (az, i) =>
        new PrivateSubnet(this, `FirewallSubnet${i + 1}`, {
          vpcId: vpc.vpcId,
          availabilityZone: az,
          cidrBlock: FIREWALL_CIDRS[i],
          mapPublicIpOnLaunch: false,
        }),
    );
    const firewall = new CfnFirewall(this, "Firewall", {
      firewallName: `${prefix}-egress`,
      firewallPolicyArn: policy.attrFirewallPolicyArn,
      vpcId: vpc.vpcId,
      subnetMappings: firewallSubnets.map((s) => ({ subnetId: s.subnetId })),
    });
    new CfnLoggingConfiguration(this, "FirewallLogging", {
      firewallArn: firewall.attrFirewallArn,
      loggingConfiguration: {
        logDestinationConfigs: [
          {
            logType: "ALERT",
            logDestinationType: "CloudWatchLogs",
            logDestination: { logGroup: alerts.logGroupName },
          },
        ],
      },
    });
    // Which endpoint is in which AZ: the firewall's endpoint list isn't in
    // AZ order, so ask for it by AZ.
    const status = new AwsCustomResource(this, "FirewallEndpoints", {
      onUpdate: {
        service: "NetworkFirewall",
        action: "describeFirewall",
        parameters: { FirewallArn: firewall.attrFirewallArn },
        physicalResourceId: PhysicalResourceId.of(`${prefix}-egress-endpoints`),
        outputPaths: azs.map(
          (az) => `FirewallStatus.SyncStates.${az}.Attachment.EndpointId`,
        ),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: [firewall.attrFirewallArn],
      }),
      installLatestAwsSdk: false,
      logGroup: this.customResourceLogs(),
    });

    const workerSubnets = azs.map((az, i) => {
      const endpointId = status.getResponseField(
        `FirewallStatus.SyncStates.${az}.Attachment.EndpointId`,
      );
      const eip = new CfnEIP(this, `NatAddress${i + 1}`, { domain: "vpc" });
      const nat = new CfnNatGateway(this, `Nat${i + 1}`, {
        subnetId: vpc.publicSubnets[i].subnetId,
        allocationId: eip.attrAllocationId,
      });
      firewallSubnets[i].addRoute("ToNat", {
        routerType: RouterType.NAT_GATEWAY,
        routerId: nat.ref,
        destinationCidrBlock: "0.0.0.0/0",
      });
      const workers = new PrivateSubnet(this, `WorkerSubnet${i + 1}`, {
        vpcId: vpc.vpcId,
        availabilityZone: az,
        cidrBlock: PRIVATE_CIDRS[i],
        mapPublicIpOnLaunch: false,
      });
      workers.addRoute("ToFirewall", {
        routerType: RouterType.VPC_ENDPOINT,
        routerId: endpointId,
        destinationCidrBlock: "0.0.0.0/0",
      });
      // Replies to the workers come back through the firewall too.
      new CfnRoute(this, `ReturnThroughFirewall${i + 1}`, {
        routeTableId: vpc.publicSubnets[i].routeTable.routeTableId,
        destinationCidrBlock: PRIVATE_CIDRS[i],
        vpcEndpointId: endpointId,
      });
      return workers;
    });
    return { ruleGroup, workerSubnets };
  }
}

interface FirewallParts {
  readonly ruleGroup: CfnRuleGroup;
  readonly workerSubnets: ReadonlyArray<ISubnet>;
}
