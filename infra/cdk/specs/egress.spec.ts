import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  DEFAULT_EGRESS,
  parseEgressSettings,
  refreshWeek,
} from "../src/egress";
import { buildInstallation } from "../src/kado";

const withWorker = (egress?: Record<string, unknown>) => {
  const app = new App({
    context: {
      "kado:cloudWorker": "fargate",
      "kado:cloudWorkerBedrock": "true",
      ...(egress ? { "kado:egress": egress } : {}),
    },
  });
  const { worker } = buildInstallation(app, {
    account: "111111111111",
    region: "us-east-1",
  });
  return Template.fromStack(worker!);
};

type Resource = { Type: string; Properties: Record<string, unknown> };

const resources = (template: Template, type: string) =>
  Object.entries(template.findResources(type)) as Array<[string, Resource]>;

const logicalId = (template: Template, type: string, prefix: string) =>
  resources(template, type).find(([id]) => id.startsWith(prefix))![0];

/** Every egress rule of the workers' security group, inline or separate. */
const workerEgress = (template: Template) => {
  const sg = logicalId(template, "AWS::EC2::SecurityGroup", "NoInbound");
  const inline = (
    (template.findResources("AWS::EC2::SecurityGroup")[sg].Properties
      .SecurityGroupEgress ?? []) as Array<Record<string, unknown>>
  ).map((r) => ({ ...r }));
  const separate = resources(template, "AWS::EC2::SecurityGroupEgress")
    .filter(([, r]) => JSON.stringify(r.Properties.GroupId).includes(sg))
    .map(([, r]) => r.Properties);
  return [...inline, ...separate];
};

/** Which security group (by logical id prefix) a rule points at. */
const peerOf = (rule: Record<string, unknown>) =>
  JSON.stringify(
    rule.DestinationSecurityGroupId ??
      rule.DestinationPrefixListId ??
      rule.CidrIp ??
      "",
  );

const provisionerEnv = (template: Template) =>
  resources(template, "AWS::Lambda::Function").find(
    ([, f]) =>
      (f.Properties.Environment as { Variables?: Record<string, unknown> })
        ?.Variables?.KADO_POOL_PREFIX,
  )![1].Properties.Environment as { Variables: Record<string, unknown> };

const provisionerPolicy = (template: Template) =>
  JSON.stringify(
    resources(template, "AWS::IAM::Policy").filter(([id]) =>
      id.startsWith("ProvisionerServiceRole"),
    ),
  );

describe("kado:egress settings", () => {
  it("defaults to the proxy, logging only", () => {
    expect(parseEgressSettings(undefined)).toEqual(DEFAULT_EGRESS);
    expect(DEFAULT_EGRESS).toMatchObject({ mode: "proxy", enforce: false });
  });

  it("refuses what it doesn't know, and per-org firewall lists until they're built", () => {
    expect(() => parseEgressSettings({ mode: "nat" })).toThrow(/mode must be/);
    expect(() => parseEgressSettings({ mode: "proxy", replicas: 3 })).toThrow(
      /replicas must be 1 or 2/,
    );
    expect(() => parseEgressSettings({ mode: "proxy", azz: 1 })).toThrow(
      /no setting "azz"/,
    );
    expect(() =>
      parseEgressSettings({ mode: "firewall", perOrg: true }),
    ).toThrow(/perOrg isn't built yet/);
  });

  // The stage files are hosted-only; a copy without them skips this.
  it.skipIf(!existsSync(join(__dirname, "..", "stages")))(
    "puts dev and prod on the proxy, logging only",
    () => {
      for (const name of ["dev", "prod"]) {
        const stage = z
          .record(z.string(), z.unknown())
          .parse(
            JSON.parse(
              readFileSync(
                join(__dirname, "..", "stages", `${name}.json`),
                "utf8",
              ),
            ),
          );
        expect(parseEgressSettings(stage["kado:egress"])).toMatchObject({
          mode: "proxy",
          enforce: false,
        });
      }
    },
  );
});

describe("the Squid image's weekly refresh", () => {
  it("names the ISO week, so each week is a new image", () => {
    expect(refreshWeek(new Date("2026-11-17T12:00:00Z"))).toBe("2026-W47");
    expect(refreshWeek(new Date("2027-01-01T00:00:00Z"))).toBe("2026-W53");
    expect(refreshWeek(new Date("2025-12-29T00:00:00Z"))).toBe("2026-W01");
  });
});

describe("egress open", () => {
  const template = withWorker({ mode: "open" });

  it("keeps the network as it was: no proxy, endpoints or DNS firewall", () => {
    template.resourceCountIs("AWS::ECS::Service", 0);
    template.resourceCountIs("AWS::EC2::VPCEndpoint", 0);
    template.resourceCountIs("AWS::Route53Resolver::FirewallRuleGroup", 0);
    template.resourceCountIs("AWS::NetworkFirewall::Firewall", 0);
    expect(workerEgress(template)).toEqual([
      {
        CidrIp: "0.0.0.0/0",
        Description: "Allow all outbound traffic by default",
        IpProtocol: "-1",
      },
    ]);
    const env = provisionerEnv(template).Variables;
    expect(env.KADO_EGRESS_MODE).toBeUndefined();
    expect(env.KADO_POOL_EGRESS_PROXY).toBeUndefined();
    expect(env.KADO_POOL_ASSIGN_PUBLIC_IP).toBeUndefined();
  });
});

describe("egress proxy, logging only", () => {
  const template = withWorker();

  it("runs one Squid task with a public IP, under a private name", () => {
    template.hasResourceProperties("AWS::ECS::Service", {
      DesiredCount: 1,
      LaunchType: "FARGATE",
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: "ENABLED" }),
      },
      ServiceRegistries: Match.anyValue(),
    });
    template.hasResourceProperties(
      "AWS::ServiceDiscovery::PrivateDnsNamespace",
      {
        Name: "kado-egress.internal",
      },
    );
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      RuntimePlatform: {
        CpuArchitecture: "ARM64",
        OperatingSystemFamily: "LINUX",
      },
      ContainerDefinitions: [
        Match.objectLike({
          Name: "Squid",
          PortMappings: [Match.objectLike({ ContainerPort: 3128 })],
          Environment: Match.arrayWith([
            { Name: "KADO_EGRESS_PREFIX", Value: "egress/" },
            { Name: "KADO_EGRESS_ENFORCE", Value: "0" },
          ]),
          LogConfiguration: Match.objectLike({ LogDriver: "awslogs" }),
        }),
      ],
    });
  });

  it("keeps the workers' outbound open but points them at the proxy", () => {
    expect(workerEgress(template).map(peerOf)).toEqual(['"0.0.0.0/0"']);
    const env = provisionerEnv(template).Variables;
    expect(env.KADO_EGRESS_MODE).toBe("proxy");
    expect(env.KADO_EGRESS_ENFORCE).toBe("0");
    expect(env.KADO_POOL_EGRESS_PROXY).toBe(
      "http://proxy.kado-egress.internal:3128",
    );
    const noProxy = String(env.KADO_POOL_NO_PROXY).split(",");
    for (const host of [
      "localhost",
      "127.0.0.1",
      "169.254.170.2",
      ".efs.us-east-1.amazonaws.com",
      "api.ecr.us-east-1.amazonaws.com",
      ".dkr.ecr.us-east-1.amazonaws.com",
      "logs.us-east-1.amazonaws.com",
      // AWS services go to their endpoints, never through Squid.
      "secretsmanager.us-east-1.amazonaws.com",
      "sts.us-east-1.amazonaws.com",
      "bedrock-runtime.us-east-1.amazonaws.com",
      ".s3.us-east-1.amazonaws.com",
    ]) {
      expect(noProxy).toContain(host);
    }
    expect(env.KADO_POOL_ASSIGN_PUBLIC_IP).toBeUndefined();
  });

  it("lets only the workers reach Squid, on 3128", () => {
    const proxySg = logicalId(
      template,
      "AWS::EC2::SecurityGroup",
      "EgressProxySecurityGroup",
    );
    const ingress = resources(
      template,
      "AWS::EC2::SecurityGroupIngress",
    ).filter(([, r]) => JSON.stringify(r.Properties.GroupId).includes(proxySg));
    expect(ingress).toHaveLength(1);
    expect(ingress[0][1].Properties).toMatchObject({
      FromPort: 3128,
      ToPort: 3128,
      IpProtocol: "tcp",
    });
    expect(
      JSON.stringify(ingress[0][1].Properties.SourceSecurityGroupId),
    ).toContain("NoInbound");
  });

  it("lets the workers and Squid reach the VPC endpoints, since private DNS is VPC-wide", () => {
    const endpointSg = logicalId(
      template,
      "AWS::EC2::SecurityGroup",
      "EgressEndpointSecurityGroup",
    );
    const sources = resources(template, "AWS::EC2::SecurityGroupIngress")
      .filter(([, r]) =>
        JSON.stringify(r.Properties.GroupId).includes(endpointSg),
      )
      .map(([, r]) => {
        expect(r.Properties).toMatchObject({
          FromPort: 443,
          ToPort: 443,
          IpProtocol: "tcp",
        });
        return JSON.stringify(r.Properties.SourceSecurityGroupId);
      });
    expect(sources).toHaveLength(2);
    expect(sources.some((s) => s.includes("NoInbound"))).toBe(true);
    expect(sources.some((s) => s.includes("EgressProxySecurityGroup"))).toBe(
      true,
    );
  });

  it("reaches every AWS service through endpoints that take only this account", () => {
    template.resourceCountIs("AWS::EC2::VPCEndpoint", 7);
    const policy = (service: string) =>
      resources(template, "AWS::EC2::VPCEndpoint").find(
        ([, r]) =>
          r.Properties.ServiceName === `com.amazonaws.us-east-1.${service}`,
      )![1].Properties;
    for (const [service, ownResources] of [
      ["secretsmanager", true],
      ["sts", false],
      ["bedrock-runtime", false],
      ["ecr.api", true],
      ["ecr.dkr", true],
      ["logs", true],
    ] as const) {
      const endpoint = policy(service);
      expect(endpoint).toMatchObject({
        VpcEndpointType: "Interface",
        PrivateDnsEnabled: true,
      });
      // One AZ, like the proxy.
      expect(endpoint.SubnetIds).toHaveLength(1);
      const statements = (
        endpoint.PolicyDocument as { Statement: Array<Record<string, unknown>> }
      ).Statement;
      expect(statements).toHaveLength(1);
      expect(statements[0].Condition).toEqual({
        StringEquals: { "aws:PrincipalAccount": "111111111111" },
        ...(ownResources
          ? {
              StringEqualsIfExists: {
                "aws:ResourceAccount": "111111111111",
              },
            }
          : {}),
      });
    }
    const gateway = resources(template, "AWS::EC2::VPCEndpoint").find(
      ([, r]) => r.Properties.VpcEndpointType === "Gateway",
    )![1].Properties;
    const s3 = (
      gateway.PolicyDocument as { Statement: Array<Record<string, unknown>> }
    ).Statement;
    expect(s3[0].Condition).toEqual({
      StringEquals: {
        "aws:PrincipalAccount": "111111111111",
        "aws:ResourceAccount": "111111111111",
      },
    });
    expect(s3[1].Action).toBe("s3:GetObject");
    expect(JSON.stringify(s3[1].Resource)).toContain("starport-layer-bucket/*");
  });

  it("alerts on lookups off the list instead of blocking them", () => {
    template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroup", {
      FirewallRules: [
        Match.objectLike({
          Priority: 100,
          Action: "ALLOW",
          // A CNAME from an allowed name to a CDN's isn't checked again.
          FirewallDomainRedirectionAction: "TRUST_REDIRECTION_DOMAIN",
        }),
        Match.objectLike({ Priority: 200, Action: "ALERT" }),
      ],
    });
    template.resourceCountIs(
      "AWS::Route53Resolver::FirewallRuleGroupAssociation",
      1,
    );
    template.resourceCountIs(
      "AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation",
      1,
    );
    const lists = resources(
      template,
      "AWS::Route53Resolver::FirewallDomainList",
    );
    const allowed = lists.find(([id]) => id.includes("DnsAllowed"))![1]
      .Properties.Domains as Array<unknown>;
    // The endpoints' private names still resolve.
    for (const domain of [
      "github.com",
      "secretsmanager.us-east-1.amazonaws.com",
      "sts.us-east-1.amazonaws.com",
      "bedrock-runtime.us-east-1.amazonaws.com",
      "logs.us-east-1.amazonaws.com",
      "api.ecr.us-east-1.amazonaws.com",
      "*.dkr.ecr.us-east-1.amazonaws.com",
      "*.s3.us-east-1.amazonaws.com",
      "*.efs.us-east-1.amazonaws.com",
      "*.kado-egress.internal",
    ]) {
      expect(allowed).toContain(domain);
    }
    const everything = lists.find(([id]) => id.includes("DnsEverything"))![1];
    expect(everything.Properties.Domains).toEqual(["*"]);
  });

  it("lets the provisioner write the proxy's files and the DNS list, nothing wider", () => {
    const policy = provisionerPolicy(template);
    expect(policy).toContain("route53resolver:UpdateFirewallDomains");
    expect(policy).toContain("/egress/*");
    expect(policy).not.toContain("network-firewall:");
    const statements = resources(template, "AWS::IAM::Policy")
      .filter(([id]) => id.startsWith("ProvisionerServiceRole"))
      .flatMap(
        ([, p]) =>
          (
            p.Properties.PolicyDocument as {
              Statement: Array<Record<string, unknown>>;
            }
          ).Statement,
      );
    const dns = statements.find((s) =>
      JSON.stringify(s.Action).includes("route53resolver:"),
    )!;
    expect(JSON.stringify(dns.Resource)).toContain("DnsAllowed");
    const s3 = statements.find((s) =>
      JSON.stringify(s.Action).includes("s3:PutObject"),
    )!;
    expect(JSON.stringify(s3.Resource)).toContain("/egress/*");
    // ListBucket on the bucket, only for the egress prefix: without it a
    // first deploy's HeadObject is a 403 and nothing is ever written.
    const list = statements.find((s) =>
      JSON.stringify(s.Action).includes("s3:ListBucket"),
    )!;
    expect(list.Action).toBe("s3:ListBucket");
    expect(JSON.stringify(list.Resource)).not.toContain("/egress");
    expect(list.Condition).toEqual({
      StringLike: { "s3:prefix": ["egress/*"] },
    });
  });

  it("keeps EFS's mount targets in the public subnets with the workers", () => {
    const targets = resources(template, "AWS::EFS::MountTarget");
    expect(targets).toHaveLength(2);
    for (const [, r] of targets) {
      expect(JSON.stringify(r.Properties.SubnetId)).toContain(
        "NetworkpublicSubnet",
      );
    }
  });

  it("syncs the allowlist when a Kado org or an owner record changes", () => {
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FilterCriteria: {
        Filters: Match.arrayWith([
          { Pattern: Match.stringLikeRegexp('"kado_org","owner"') },
        ]),
      },
    });
  });
});

describe("egress proxy, enforcing", () => {
  const template = withWorker({ mode: "proxy", enforce: true });

  it("leaves the workers only the proxy, EFS and the VPC endpoints", () => {
    const rules = workerEgress(template);
    const summary = rules.map((r) => [r.FromPort, peerOf(r)]);
    expect(rules.some((r) => r.CidrIp === "0.0.0.0/0")).toBe(false);
    const has = (port: number, peer: string) =>
      summary.some(([p, to]) => p === port && String(to).includes(peer));
    expect(has(3128, "EgressProxySecurityGroup")).toBe(true);
    expect(has(2049, "StateEfsSecurityGroup")).toBe(true);
    expect(has(443, "EgressEndpointSecurityGroup")).toBe(true);
    expect(has(443, "EgressS3PrefixList")).toBe(true);
    // CDK's placeholder for "nothing else" aside, nothing more.
    expect(
      summary.filter(([, to]) => !String(to).includes("255.255.255.255")),
    ).toHaveLength(4);
  });

  it("blocks lookups off the list and tells Squid to enforce", () => {
    template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroup", {
      FirewallRules: Match.arrayWith([
        Match.objectLike({
          Priority: 200,
          Action: "BLOCK",
          BlockResponse: "NXDOMAIN",
        }),
      ]),
    });
    expect(provisionerEnv(template).Variables.KADO_EGRESS_ENFORCE).toBe("1");
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: [
        Match.objectLike({
          Environment: Match.arrayWith([
            { Name: "KADO_EGRESS_ENFORCE", Value: "1" },
          ]),
        }),
      ],
    });
  });
});

describe("egress proxy with two replicas", () => {
  const template = withWorker({ mode: "proxy", enforce: true, replicas: 2 });

  it("puts two Squid tasks behind an internal NLB the workers reach", () => {
    template.hasResourceProperties("AWS::ECS::Service", { DesiredCount: 2 });
    template.hasResourceProperties(
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
      {
        Scheme: "internal",
        Type: "network",
      },
    );
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
      Port: 3128,
      Protocol: "TCP",
    });
    template.resourceCountIs("AWS::ServiceDiscovery::PrivateDnsNamespace", 0);
    const summary = workerEgress(template).map((r) => [r.FromPort, peerOf(r)]);
    expect(
      summary.some(
        ([p, to]) =>
          p === 3128 && String(to).includes("ProxyBalancerSecurityGroup"),
      ),
    ).toBe(true);
    expect(
      JSON.stringify(provisionerEnv(template).Variables.KADO_POOL_EGRESS_PROXY),
    ).toContain("DNSName");
    // Endpoints in both AZs, like the proxy.
    template.hasResourceProperties("AWS::EC2::VPCEndpoint", {
      ServiceName: "com.amazonaws.us-east-1.logs",
      SubnetIds: [Match.anyValue(), Match.anyValue()],
    });
  });
});

describe("egress firewall", () => {
  const enforcing = withWorker({ mode: "firewall", enforce: true, azs: 2 });
  const logging = withWorker({ mode: "firewall" });

  it("reaches AWS through the same endpoints, never through the firewall's list", () => {
    enforcing.resourceCountIs("AWS::EC2::VPCEndpoint", 7);
    enforcing.hasResourceProperties("AWS::EC2::VPCEndpoint", {
      ServiceName: "com.amazonaws.us-east-1.secretsmanager",
      SubnetIds: [Match.anyValue(), Match.anyValue()],
    });
    const rules = JSON.stringify(
      enforcing.findResources("AWS::NetworkFirewall::RuleGroup"),
    );
    expect(rules).toContain("github.com");
    expect(rules).not.toContain("amazonaws");
  });

  it("filters by TLS SNI and HTTP Host with no proxy", () => {
    enforcing.resourceCountIs("AWS::ECS::Service", 0);
    enforcing.hasResourceProperties("AWS::NetworkFirewall::RuleGroup", {
      Type: "STATEFUL",
      RuleGroup: {
        RulesSource: {
          RulesString: Match.stringLikeRegexp(
            'pass tls \\$HOME_NET any -> \\$EXTERNAL_NET 443 \\(flow:to_server; tls.sni; content:"github.com"',
          ),
        },
        StatefulRuleOptions: { RuleOrder: "STRICT_ORDER" },
      },
    });
    const env = enforcing.toJSON().Resources;
    const rules = JSON.stringify(env);
    expect(rules).toContain('http.host; content:\\"deb.debian.org\\"');
    expect(
      provisionerEnv(enforcing).Variables.KADO_POOL_EGRESS_PROXY,
    ).toBeUndefined();
  });

  it("drops what isn't allowed when enforcing, and only alerts while logging", () => {
    enforcing.hasResourceProperties("AWS::NetworkFirewall::FirewallPolicy", {
      FirewallPolicy: Match.objectLike({
        StatefulDefaultActions: ["aws:drop_strict", "aws:alert_strict"],
        StatefulEngineOptions: { RuleOrder: "STRICT_ORDER" },
      }),
    });
    logging.hasResourceProperties("AWS::NetworkFirewall::FirewallPolicy", {
      FirewallPolicy: Match.objectLike({
        StatefulDefaultActions: ["aws:alert_strict"],
      }),
    });
    enforcing.hasResourceProperties(
      "AWS::NetworkFirewall::LoggingConfiguration",
      {
        LoggingConfiguration: {
          LogDestinationConfigs: [
            Match.objectLike({
              LogType: "ALERT",
              LogDestinationType: "CloudWatchLogs",
            }),
          ],
        },
      },
    );
  });

  it("puts workers in private subnets behind the firewall and NAT, one per AZ", () => {
    enforcing.resourceCountIs("AWS::EC2::NatGateway", 2);
    logging.resourceCountIs("AWS::EC2::NatGateway", 1);
    enforcing.hasResourceProperties("AWS::NetworkFirewall::Firewall", {
      SubnetMappings: [Match.anyValue(), Match.anyValue()],
    });
    const env = provisionerEnv(enforcing).Variables;
    expect(env.KADO_POOL_ASSIGN_PUBLIC_IP).toBe("DISABLED");
    expect(JSON.stringify(env.KADO_POOL_SUBNETS)).toContain(
      "EgressWorkerSubnet1",
    );
    expect(JSON.stringify(env.KADO_POOL_SUBNETS)).toContain(
      "EgressWorkerSubnet2",
    );
    expect(JSON.stringify(env.KADO_POOL_SUBNETS)).not.toContain(
      "NetworkpublicSubnet",
    );
    enforcing.hasResourceProperties("AWS::EC2::Subnet", {
      CidrBlock: "10.0.16.0/20",
      MapPublicIpOnLaunch: false,
    });
    // Workers to the firewall endpoint, the firewall to NAT, and replies
    // back through the firewall.
    const routes = resources(enforcing, "AWS::EC2::Route").map(
      ([, r]) => r.Properties,
    );
    expect(
      routes.filter(
        (r) => r.DestinationCidrBlock === "0.0.0.0/0" && r.VpcEndpointId,
      ),
    ).toHaveLength(2);
    expect(
      routes.filter(
        (r) => r.DestinationCidrBlock === "0.0.0.0/0" && r.NatGatewayId,
      ),
    ).toHaveLength(2);
    expect(
      routes.filter(
        (r) => r.DestinationCidrBlock === "10.0.16.0/20" && r.VpcEndpointId,
      ),
    ).toHaveLength(1);
    // The workers keep their open security group: the firewall filters.
    expect(workerEgress(enforcing).map(peerOf)).toEqual(['"0.0.0.0/0"']);
  });

  it("puts EFS's mount targets beside the workers, off the firewall's return route", () => {
    for (const template of [enforcing, logging]) {
      const targets = resources(template, "AWS::EFS::MountTarget").map(
        ([, r]) => JSON.stringify(r.Properties.SubnetId),
      );
      expect(targets.length).toBeGreaterThan(0);
      // The public subnets route replies to the workers through the
      // firewall; a mount target there would answer NFS asymmetrically.
      for (const subnet of targets) {
        expect(subnet).toContain("EgressWorkerSubnet");
        expect(subnet).not.toContain("NetworkpublicSubnet");
      }
    }
  });

  it("lets the provisioner update that one rule group only", () => {
    const statements = resources(enforcing, "AWS::IAM::Policy")
      .filter(([id]) => id.startsWith("ProvisionerServiceRole"))
      .flatMap(
        ([, p]) =>
          (
            p.Properties.PolicyDocument as {
              Statement: Array<Record<string, unknown>>;
            }
          ).Statement,
      );
    const firewall = statements.find((s) =>
      JSON.stringify(s.Action).includes("network-firewall:UpdateRuleGroup"),
    )!;
    expect(firewall.Resource).toEqual({
      "Fn::GetAtt": [
        logicalId(
          enforcing,
          "AWS::NetworkFirewall::RuleGroup",
          "EgressFirewallRules",
        ),
        "RuleGroupArn",
      ],
    });
    expect(provisionerPolicy(enforcing)).not.toContain("s3:PutObject");
    enforcing.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroup", {
      FirewallRules: Match.arrayWith([Match.objectLike({ Action: "BLOCK" })]),
    });
  });
});
