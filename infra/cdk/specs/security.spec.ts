import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "bun:test";
import { buildInstallation } from "../src/kado";

const env = { account: "111111111111", region: "us-east-1" };

const zoneContext = {
  "hosted-zone:account=111111111111:domainName=api.example.com:region=us-east-1":
    { Id: "/hostedzone/Z0EXAMPLE", Name: "api.example.com." },
};

const synth = (context: Record<string, unknown> = {}) => {
  const { data, application, worker } = buildInstallation(
    new App({ context }),
    env,
  );
  return [data, application, ...(worker ? [worker] : [])].map((stack) =>
    Template.fromStack(stack),
  );
};

const [data, application] = synth();

/** Every shape of installation that adds log groups or buckets. */
const variants: Record<string, Array<Template>> = {
  default: [data, application],
  domain: synth({ ...zoneContext, "kado:domainName": "api.example.com" }),
  "worker, egress open": synth({ "kado:cloudWorker": "fargate" }),
  "worker, egress proxy": synth({
    "kado:cloudWorker": "fargate",
    "kado:egress": { mode: "proxy", enforce: true },
  }),
  "worker, egress firewall": synth({
    "kado:cloudWorker": "fargate",
    "kado:egress": { mode: "firewall", enforce: true, azs: 2 },
  }),
};

describe("CloudFront TLS", () => {
  it("does not pair a protocol version with the default certificate (CloudFront rejects it)", () => {
    data.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        ViewerCertificate: Match.absent(),
      }),
    });
  });
});

describe("API Gateway endpoints", () => {
  const withDomain = variants.domain.find(
    (t) => Object.keys(t.findResources("AWS::ApiGatewayV2::Api")).length > 0,
  )!;

  it("pins the custom domain to TLS 1.2", () => {
    withDomain.hasResourceProperties("AWS::ApiGatewayV2::DomainName", {
      DomainNameConfigurations: [
        Match.objectLike({ SecurityPolicy: "TLS_1_2" }),
      ],
    });
  });

  it("disables the default execute-api endpoint when a domain is configured", () => {
    withDomain.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      DisableExecuteApiEndpoint: true,
    });
  });

  it("still exports the execute-api endpoint older worker stacks import", () => {
    const exports = Object.values(withDomain.toJSON().Outputs ?? {}).filter(
      (o: any) => o.Export && JSON.stringify(o.Value).includes("ApiEndpoint"),
    ) as Array<any>;
    expect(exports).toHaveLength(1);
    expect(exports[0].Value["Fn::GetAtt"][1]).toBe("ApiEndpoint");
  });

  it("hands workers the custom domain, not the execute-api endpoint", () => {
    const urls = JSON.stringify(
      variants.domain.map((t) => t.findResources("AWS::ECS::TaskDefinition")),
    );
    expect(urls).not.toContain("execute-api");
  });

  it("keeps the default endpoint without a domain", () => {
    const [api] = Object.values(
      application.findResources("AWS::ApiGatewayV2::Api"),
    );
    expect(api.Properties.DisableExecuteApiEndpoint).toBeUndefined();
  });
});

describe("log retention", () => {
  for (const [name, templates] of Object.entries(variants)) {
    it(`gives every log group an explicit retention (${name})`, () => {
      for (const template of templates) {
        for (const [id, group] of Object.entries(
          template.findResources("AWS::Logs::LogGroup"),
        )) {
          expect(
            group.Properties.RetentionInDays,
            `${id} has no RetentionInDays`,
          ).toBeNumber();
        }
      }
    });
  }
});

describe("Lambda log groups", () => {
  it("gives every function an explicit log group, so none is created at runtime", () => {
    for (const templates of Object.values(variants)) {
      for (const template of templates) {
        for (const [id, fn] of Object.entries(
          template.findResources("AWS::Lambda::Function"),
        )) {
          expect(
            fn.Properties.LoggingConfig?.LogGroup,
            `${id} has no explicit log group`,
          ).toBeDefined();
        }
      }
    }
  });
});

describe("S3 versioning", () => {
  // Stateful buckets: Artifacts and Screenshots (data stack) and the egress
  // proxy's Squid rules bucket. No other bucket is created.
  for (const [name, templates] of Object.entries(variants)) {
    it(`versions every bucket (${name})`, () => {
      for (const template of templates) {
        for (const [id, bucket] of Object.entries(
          template.findResources("AWS::S3::Bucket"),
        )) {
          expect(
            bucket.Properties.VersioningConfiguration,
            `${id} is not versioned`,
          ).toEqual({ Status: "Enabled" });
        }
      }
    });
  }

  it("expires noncurrent versions of artifacts and screenshots", () => {
    for (const bucket of Object.values(data.findResources("AWS::S3::Bucket"))) {
      const rules: Array<any> = bucket.Properties.LifecycleConfiguration.Rules;
      expect(
        rules.some(
          (r) =>
            r.NoncurrentVersionExpiration?.NoncurrentDays > 0 &&
            r.ExpiredObjectDeleteMarker === true,
        ),
      ).toBe(true);
    }
  });

  it("expires noncurrent versions of Squid rules", () => {
    const proxy = variants["worker, egress proxy"].at(-1)!;
    proxy.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          }),
        ]),
      },
    });
  });

  it("covers the artifact, screenshot and Squid rules buckets", () => {
    expect(Object.keys(data.findResources("AWS::S3::Bucket"))).toHaveLength(2);
    const proxy = variants["worker, egress proxy"].at(-1)!;
    expect(Object.keys(proxy.findResources("AWS::S3::Bucket"))).toHaveLength(1);
  });
});
