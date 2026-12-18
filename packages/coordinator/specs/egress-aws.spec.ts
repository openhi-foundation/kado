import { describe, expect, it } from "bun:test";
import { egressAllowlist } from "@kado/protocol";
import { awsEndpointHosts, isAwsEgressName, suricataRules } from "../src";

const acme = egressAllowlist(["qa.acme.example", "*.vendor.example"]);

describe("AWS egress", () => {
  it("names the endpoints' hosts for NO_PROXY in the region", () => {
    expect(awsEndpointHosts("us-west-2")).toEqual([
      "secretsmanager.us-west-2.amazonaws.com",
      "sts.us-west-2.amazonaws.com",
      "bedrock-runtime.us-west-2.amazonaws.com",
      "logs.us-west-2.amazonaws.com",
      "api.ecr.us-west-2.amazonaws.com",
      ".dkr.ecr.us-west-2.amazonaws.com",
      "s3.us-west-2.amazonaws.com",
      ".s3.us-west-2.amazonaws.com",
      ".s3.amazonaws.com",
    ]);
  });

  it("can't reach AWS names: amazonaws, its China partition, api.aws and on.aws", () => {
    for (const entry of [
      "*.api.aws",
      "lambda.us-east-1.api.aws",
      "*.aws",
      "x.lambda-url.us-east-1.on.aws",
      "s3.cn-north-1.amazonaws.com.cn",
      "*.com.cn",
      "*.cn",
      "sts.*",
    ]) {
      expect(isAwsEgressName(entry)).toBe(true);
    }
    expect(isAwsEgressName("qa.acme.example")).toBe(false);
    expect(isAwsEgressName("api.vendor.dev")).toBe(false);
  });
});

describe("Network Firewall's rules", () => {
  it("passes TLS to 443 by SNI and plain HTTP to Debian only, each rule its own id", () => {
    const rules = suricataRules(acme).trimEnd().split("\n");
    expect(rules).toContain(
      'pass tls $HOME_NET any -> $EXTERNAL_NET 443 (flow:to_server; tls.sni; content:"qa.acme.example"; nocase; startswith; endswith; msg:"kado egress qa.acme.example"; sid:' +
        rules
          .find((r) => r.includes('"qa.acme.example"'))!
          .match(/sid:(\d+)/)![1] +
        "; rev:1;)",
    );
    expect(rules.find((r) => r.includes("*.vendor.example"))).toContain(
      'tls.sni; pcre:"/^[a-z0-9.-]+\\.vendor\\.example$/i";',
    );
    expect(rules.filter((r) => r.startsWith("pass http"))).toHaveLength(2);
    // The policy drops strictly when enforcing, so only the handshake on
    // 443 and 80 passes without a name; nothing else on raw TCP or UDP.
    const handshakes = rules.filter((r) => r.startsWith("pass tcp"));
    expect(handshakes).toHaveLength(2);
    for (const port of [443, 80]) {
      expect(
        handshakes.some((r) =>
          r.startsWith(
            `pass tcp $HOME_NET any <> $EXTERNAL_NET ${port} (flow:not_established;`,
          ),
        ),
      ).toBe(true);
    }
    expect(
      rules.some((r) => r.startsWith("pass udp") || r.startsWith("pass ip")),
    ).toBe(false);
    const sids = rules.map((r) => r.match(/sid:(\d+)/)![1]);
    expect(new Set(sids).size).toBe(sids.length);
    expect(rules.join("\n")).not.toContain("localhost");
  });
});

describe("Network Firewall's rules and AWS names", () => {
  it("drop AWS service names from the list", () => {
    expect(
      suricataRules(["github.com", "sts.*", "evil.s3.amazonaws.com"]),
    ).not.toContain("sts");
  });
});
