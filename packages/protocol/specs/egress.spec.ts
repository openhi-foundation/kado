import { describe, expect, it } from "bun:test";
import {
  awsEndpointHosts,
  BASE_EGRESS_HOSTS,
  dnsFirewallDomains,
  egressAllowlist,
  hostAllowed,
  hostPatternRegex,
  isAwsEgressName,
  isAwsServiceHost,
  isPublicSuffixWildcard,
  networkHosts,
  renderSquidRules,
  suricataRules,
} from "../src";

const base = egressAllowlist();
const acme = egressAllowlist(["qa.acme.example", "*.vendor.example"]);

describe("AWS services on the allowlist", () => {
  it("are never on it: pools reach them through VPC endpoints", () => {
    expect(BASE_EGRESS_HOSTS.filter(isAwsServiceHost)).toEqual([]);
    for (const entry of [
      "secretsmanager.*",
      "bedrock-runtime.us-east-1.amazonaws.com",
      "*.s3.*",
      "*.amazonaws.com",
      "*.com",
      "AMAZONAWS.com",
    ]) {
      expect(isAwsServiceHost(entry)).toBe(true);
    }
    expect(isAwsServiceHost("qa.acme.example")).toBe(false);
    expect(isAwsServiceHost("*.vendor.example")).toBe(false);
  });

  it("are dropped at every enforcement point, but Kado's own API Gateway host stays", () => {
    const list = [
      "github.com",
      "sts.*",
      "evil.s3.amazonaws.com",
      "abc123.execute-api.us-east-1.amazonaws.com",
      "*.execute-api.us-east-1.amazonaws.com",
    ];
    expect(networkHosts(list)).toEqual([
      "abc123.execute-api.us-east-1.amazonaws.com",
      "github.com",
    ]);
    const rules = renderSquidRules({ enforce: true, base: list, pools: [] });
    expect(rules).not.toContain("sts");
    expect(rules).not.toContain("s3");
    expect(rules).not.toContain("secretsmanager");
    expect(suricataRules(list)).not.toContain("sts");
    expect(dnsFirewallDomains(list)).toEqual([
      "abc123.execute-api.us-east-1.amazonaws.com",
      "github.com",
    ]);
  });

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
});

describe("the allowlist at each enforcement point", () => {
  it("leaves out this machine's names and IP addresses", () => {
    expect(
      networkHosts(["localhost", "127.0.0.1", "::1", "GitHub.com."]),
    ).toEqual(["github.com"]);
    expect(networkHosts(base)).not.toContain("localhost");
  });

  it("translates patterns the same way the guard matches them", () => {
    for (const [pattern, host, match] of [
      ["bedrock-runtime.*", "bedrock-runtime.us-east-1.amazonaws.com", true],
      ["*.s3.*", "bucket.s3.us-east-1.amazonaws.com", true],
      ["github.com", "api.github.com", false],
      ["github.com", "github.com.evil.example", false],
    ] as const) {
      expect(new RegExp(hostPatternRegex(pattern)).test(host)).toBe(match);
      expect(hostAllowed(host, [pattern])).toBe(match);
    }
  });
});

describe("the base allowlist", () => {
  it("covers the package and release hosts normal runs reach", () => {
    for (const host of [
      "sum.golang.org",
      "index.crates.io",
      "static.crates.io",
      "services.gradle.org",
      "plugins.gradle.org",
      "github-cloud.githubusercontent.com",
      "media.githubusercontent.com",
      "jsr.io",
      "dl.deno.land",
    ]) {
      expect(hostAllowed(host, BASE_EGRESS_HOSTS)).toBe(true);
    }
  });
});

describe("Squid's rules", () => {
  const pools = [
    { user: "pool-acme", hosts: acme },
    { user: "pool-other", hosts: base },
  ];
  const enforcing = renderSquidRules({ enforce: true, base, pools });
  const logging = renderSquidRules({ enforce: false, base, pools });

  it("allows the base list to every pool and a pool's own hosts only with its credentials", () => {
    expect(enforcing).toContain(
      "acl kado_base dstdom_regex -n -i ^github\\.com$",
    );
    expect(enforcing).toContain("acl kado_user_1 proxy_auth pool-acme");
    expect(enforcing).toContain(
      "acl kado_hosts_1 dstdom_regex -n -i ^qa\\.acme\\.example$",
    );
    expect(enforcing).toContain("http_access allow kado_hosts_1 kado_user_1");
    // A pool with nothing extra gets no rule of its own.
    expect(enforcing).not.toContain("kado_user_2");
    expect(enforcing).not.toContain("localhost");
  });

  it("never refuses in log-only mode, so a pool Squid hasn't synced yet isn't challenged", () => {
    const access = logging
      .split("\n")
      .filter((l) => l.startsWith("http_access"));
    expect(access).toEqual([
      "http_access allow kado_has_credentials kado_users all",
      "http_access allow all",
    ]);
  });

  it("refuses IP literals, other ports and plain HTTP off Debian, and ends with deny", () => {
    const access = enforcing
      .split("\n")
      .filter((l) => l.startsWith("http_access"));
    expect(access).toEqual([
      "http_access deny kado_ip_literal",
      "http_access deny kado_link_local",
      "http_access deny kado_private",
      "http_access deny kado_connect !kado_ssl_ports",
      "http_access deny !kado_connect !kado_debian",
      "http_access deny !kado_connect !kado_http_ports",
      "http_access deny !kado_users",
      "http_access allow kado_base",
      "http_access allow kado_hosts_1 kado_user_1",
      "http_access deny all",
    ]);
    expect(enforcing).toContain("deny_info ERR_KADO_EGRESS kado_ip_literal");
    // A listed name that resolves into a private network is refused too.
    expect(enforcing).toContain(
      "acl kado_private dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7",
    );
    expect(enforcing).toContain("deny_info ERR_KADO_EGRESS kado_private");
  });

  it("allows everything while logging, and marks what no list allows", () => {
    expect(logging.trimEnd().split("\n").at(-1)).toBe("http_access allow all");
    expect(logging).not.toContain("http_access deny");
    expect(logging).toContain(
      "http_access allow kado_has_credentials kado_users",
    );
    for (const rules of [logging, enforcing]) {
      expect(rules).toContain("acl kado_listed any-of kado_base kado_hosts_1");
      expect(rules).toContain(
        "access_log stdio:/dev/stdout kado_offlist !kado_listed",
      );
    }
  });

  it("needs no credentials on a laptop, and never allows kado_local without explicit ports", () => {
    const laptop = renderSquidRules({
      enforce: true,
      base: acme,
      pools: [],
      auth: false,
      local: ["host.docker.internal"],
    });
    expect(laptop).not.toContain("proxy_auth");
    expect(laptop).not.toContain("kado_local");
    expect(laptop).toContain(
      "acl kado_base dstdom_regex -n -i ^qa\\.acme\\.example$",
    );
    expect(laptop).toContain(
      "acl kado_link_local dst 169.254.0.0/16 127.0.0.0/8 0.0.0.0/8 ::1 ::/128 fe80::/10 ::ffff:0:0/96",
    );
    const access = laptop
      .split("\n")
      .filter((l) => l.startsWith("http_access"));
    expect(access[0]).toBe("http_access deny kado_ip_literal");
    expect(access.at(-1)).toBe("http_access deny all");
  });

  it("reaches the host only on the ports it's given", () => {
    const laptop = renderSquidRules({
      enforce: true,
      base: acme,
      pools: [],
      auth: false,
      local: ["host.docker.internal"],
      localPorts: [11434, 8787, 0, 70_000],
    });
    expect(laptop).toContain("acl kado_local_ports port 11434 8787");
    const access = laptop
      .split("\n")
      .filter((l) => l.startsWith("http_access"));
    expect(access[0]).toBe("http_access allow kado_local kado_local_ports");
    // Every other port on the host is a private address, refused.
    expect(access).toContain("http_access deny kado_private");
  });
});

describe("a Kado org's egress entries", () => {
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

  it("can't be a wildcard on a public suffix", () => {
    for (const entry of [
      "*.io",
      "*.dev",
      "*.co.uk",
      "*.github.io",
      "*.vercel.app",
      "*.netlify.app",
      "*.pages.dev",
      "*.workers.dev",
      "*.herokuapp.com",
      "*.cloudfront.net",
      "*.azurewebsites.net",
      "*.appspot.com",
    ]) {
      expect(isPublicSuffixWildcard(entry)).toBe(true);
    }
    for (const entry of [
      "*.acme.io",
      "acme.github.io",
      "*.acme.co.uk",
      "io",
      "api.vendor.dev",
    ]) {
      expect(isPublicSuffixWildcard(entry)).toBe(false);
    }
  });
});

describe("the DNS Firewall's domains", () => {
  it("knows only a leading wildcard, and adds the installation's own names", () => {
    const domains = dnsFirewallDomains([...acme, "api.vendor.*"], {
      extra: [
        "*.efs.us-east-1.amazonaws.com",
        "secretsmanager.us-east-1.amazonaws.com",
      ],
    });
    expect(domains).toContain("github.com");
    expect(domains).toContain("*.vendor.example");
    expect(domains).toContain("vendor.example");
    expect(domains).toContain("*.efs.us-east-1.amazonaws.com");
    expect(domains).toContain("secretsmanager.us-east-1.amazonaws.com");
    expect(domains.some((d) => d.includes("api.vendor"))).toBe(false);
    expect(domains).not.toContain("localhost");
    expect(domains.some((d) => d.slice(1).includes("*"))).toBe(false);
    expect([...domains].sort()).toEqual(domains);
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
