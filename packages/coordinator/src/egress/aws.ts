import {
  DEBIAN_HOSTS,
  hostPatternRegex,
  isAwsServiceHost,
  networkHosts,
} from "@kado/protocol";

/**
 * The AWS names pools reach through VPC endpoints in their own region,
 * never through the proxy or the firewall: Secrets Manager, STS, Bedrock,
 * CloudWatch Logs, ECR and S3. The endpoints' policies take only this
 * account's principals, so keys from somewhere else can't write out
 * through them. A leading dot covers subdomains, as NO_PROXY reads it.
 */
export const awsEndpointHosts = (region: string): Array<string> => [
  `secretsmanager.${region}.amazonaws.com`,
  `sts.${region}.amazonaws.com`,
  `bedrock-runtime.${region}.amazonaws.com`,
  `logs.${region}.amazonaws.com`,
  `api.ecr.${region}.amazonaws.com`,
  `.dkr.ecr.${region}.amazonaws.com`,
  `s3.${region}.amazonaws.com`,
  `.s3.${region}.amazonaws.com`,
  ".s3.amazonaws.com",
];

/**
 * AWS's service domains. Newer endpoints live under api.aws and on.aws
 * (Lambda function URLs, dual-stack endpoints), and the China partition
 * under amazonaws.com.cn, which a wildcard like `*.com.cn` could reach.
 */
const AWS_DOMAINS: ReadonlyArray<string> = [
  "amazonaws.com",
  "amazonaws.com.cn",
  "api.aws",
  "on.aws",
];

/** Whether an entry ends in `domain` or a wildcard could reach a name in it. */
const reaches = (entry: string, domain: string): boolean => {
  if (entry === domain || entry.endsWith(`.${domain}`)) return true;
  if (!entry.includes("*")) return false;
  const tail = entry.slice(entry.lastIndexOf("*") + 1);
  return tail === "" || `x.${domain}`.endsWith(tail);
};

/**
 * Whether a Kado org's entry would reach an AWS service name: every
 * `amazonaws` name (the China partition's amazonaws.com.cn too), api.aws
 * and on.aws, and wildcards that could end in any of them.
 */
export const isAwsEgressName = (entry: string): boolean => {
  const e = entry.trim().toLowerCase().replace(/\.$/, "");
  return isAwsServiceHost(e) || AWS_DOMAINS.some((d) => reaches(e, d));
};

/** Network Firewall's rule ids start here; each entry takes one. */
const SID_BASE = 1_000_000;

const suricataMatch = (buffer: string, host: string): string =>
  host.includes("*")
    ? `${buffer}; pcre:"/${hostPatternRegex(host)}/i";`
    : `${buffer}; content:"${host}"; nocase; startswith; endswith;`;

/**
 * AWS Network Firewall's stateful rules (Suricata, strict order). The
 * policy's default is `aws:drop_strict` when enforcing, which drops every
 * packet no rule passes, the first one of a flow included, and UDP to any
 * address. So the TCP handshake on 443 and 80 is passed first (a pass
 * covers one packet until a protocol is known), then a TLS connection to
 * 443 whose SNI is on the list, and plain HTTP to Debian's mirrors by Host.
 * A flow whose SNI or Host isn't on the list stops at its first data
 * packet. While logging, the default only alerts.
 */
export const suricataRules = (list: ReadonlyArray<string>): string => {
  const rules: Array<string> = [];
  let sid = SID_BASE;
  for (const port of [443, 80]) {
    rules.push(
      `pass tcp $HOME_NET any <> $EXTERNAL_NET ${port} (flow:not_established; msg:"kado egress tcp handshake ${port}"; sid:${++sid}; rev:1;)`,
    );
  }
  for (const host of networkHosts(list)) {
    rules.push(
      `pass tls $HOME_NET any -> $EXTERNAL_NET 443 (flow:to_server; ${suricataMatch("tls.sni", host)} msg:"kado egress ${host}"; sid:${++sid}; rev:1;)`,
    );
  }
  for (const host of DEBIAN_HOSTS) {
    rules.push(
      `pass http $HOME_NET any -> $EXTERNAL_NET 80 (flow:to_server; ${suricataMatch("http.host", host)} msg:"kado egress ${host}"; sid:${++sid}; rev:1;)`,
    );
  }
  return `${rules.join("\n")}\n`;
};
