import { hostPatternRegex, isAwsServiceHost } from "./guard";

/**
 * Phase 3's enforcement points, rendered from the one egress allowlist
 * (`egressAllowlist()`): the Squid proxy's access rules, the Route 53
 * Resolver DNS Firewall's domain list, and AWS Network Firewall's rules.
 * Every renderer here is pure, so the CDK app and the coordinator's sync
 * produce the same text from the same list.
 */

/** How an installation enforces the allowlist. */
export const EGRESS_MODES = ["proxy", "firewall", "open"] as const;
export type EgressMode = (typeof EGRESS_MODES)[number];

/** The port the egress proxy listens on, in the cloud and on laptops. */
export const EGRESS_PROXY_PORT = 3128;

/** Debian's mirrors: the only hosts reached over plain HTTP, for apt. */
export const DEBIAN_HOSTS: ReadonlyArray<string> = [
  "deb.debian.org",
  "security.debian.org",
];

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

/**
 * Suffixes under which anyone can get a name: country and generic
 * second levels, and the hosting platforms that hand out subdomains. A
 * wildcard on one of these, or on any single label (`*.io`), opens DNS and
 * the proxy to every tenant under it. A short list, not the whole Public
 * Suffix List: it covers the common ones, and a single label is always
 * refused.
 */
const PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Country second levels
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "ltd.uk",
  "plc.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "co.nz",
  "org.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "co.in",
  "co.za",
  "com.br",
  "com.cn",
  "net.cn",
  "org.cn",
  "com.mx",
  "com.ar",
  "com.tr",
  "com.sg",
  "com.hk",
  "com.tw",
  "co.il",
  "com.de",
  "co.id",
  // Hosting platforms with a subdomain per customer
  "github.io",
  "githubusercontent.com",
  "gitlab.io",
  "bitbucket.io",
  "vercel.app",
  "now.sh",
  "netlify.app",
  "netlify.com",
  "pages.dev",
  "workers.dev",
  "herokuapp.com",
  "herokudns.com",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "firebaseapp.com",
  "web.app",
  "appspot.com",
  "cloudfunctions.net",
  "run.app",
  "azurewebsites.net",
  "azurestaticapps.net",
  "azureedge.net",
  "blob.core.windows.net",
  "cloudapp.net",
  "trafficmanager.net",
  "cloudfront.net",
  "elasticbeanstalk.com",
  "amplifyapp.com",
  "ngrok.io",
  "ngrok-free.app",
  "ngrok.app",
  "loca.lt",
  "repl.co",
  "glitch.me",
  "surge.sh",
  "deno.dev",
  "supabase.co",
  "blogspot.com",
  "wordpress.com",
  "s3.amazonaws.com",
  "duckdns.org",
  "no-ip.org",
  "ddns.net",
]);

/**
 * Whether an entry is a wildcard over a public suffix (`*.io`, `*.co.uk`,
 * `*.vercel.app`), which no Kado org may add: the DNS Firewall list is
 * shared by every pool, so it would open the door for everyone.
 */
export const isPublicSuffixWildcard = (entry: string): boolean => {
  const e = entry.trim().toLowerCase().replace(/\.$/, "");
  if (!e.startsWith("*.")) return false;
  const rest = e.slice(2);
  return !rest.includes(".") || PUBLIC_SUFFIXES.has(rest);
};

/** The proxy user name for a pool's basic-auth credentials. */
export const poolProxyUser = (poolId: string): string => `pool-${poolId}`;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Kado's own API without a custom domain: one API Gateway name, exactly. */
const EXECUTE_API = /^[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/;

/**
 * The entries a network enforcement point sees: the list without this
 * machine's own names, which never leave it, never an IP address, and no
 * AWS service name (those go through the VPC endpoints) except Kado's own
 * API Gateway host.
 */
export const networkHosts = (list: ReadonlyArray<string>): Array<string> =>
  [
    ...new Set(
      list
        .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
        .filter(
          (h) =>
            h &&
            h !== "localhost" &&
            !IPV4.test(h) &&
            !h.includes(":") &&
            /^[a-z0-9*.-]+$/.test(h) &&
            (!isAwsServiceHost(h) || EXECUTE_API.test(h)),
        ),
    ),
  ].sort();

/** One pool's credentials and its list, for the proxy's rules. */
export interface SquidPool {
  readonly user: string;
  /** The pool's whole list: the base hosts and its Kado org's extra ones. */
  readonly hosts: ReadonlyArray<string>;
}

const squidRegexes = (name: string, hosts: ReadonlyArray<string>) =>
  networkHosts(hosts).map(
    (h) => `acl ${name} dstdom_regex -n -i ${hostPatternRegex(h)}`,
  );

/**
 * Squid's access rules, the file the coordinator writes for the proxy to
 * include. Enforcing: CONNECT only to 443, plain HTTP only to Debian's
 * mirrors, IP literals and link-local or loopback addresses refused, the
 * base list for every pool and each pool's own extra hosts only with its
 * own credentials. Logging only: everything is allowed, credentials are
 * checked when sent so the log names the pool. In both, requests no list
 * allows are logged a second time as OFFLIST (the `kado_offlist` log
 * format the image's own config defines).
 *
 * Enforcing, private addresses (RFC 1918, carrier-grade NAT, IPv6 unique
 * local) are refused too, whatever name led there: nothing a run needs
 * through the proxy is inside a private network, and a listed wildcard
 * that resolves to one mustn't open it.
 *
 * Without `auth` (a laptop's sidecar, which serves one worker) the first
 * pool's list applies to every request. `local` hosts may be reached over
 * plain HTTP only on `localPorts` when `localPorts` is non-empty.
 */
export const renderSquidRules = (args: {
  readonly enforce: boolean;
  readonly base: ReadonlyArray<string>;
  readonly pools: ReadonlyArray<SquidPool>;
  readonly auth?: boolean;
  readonly local?: ReadonlyArray<string>;
  /** The ports `local` hosts may be reached on; omitted or empty allows none. */
  readonly localPorts?: ReadonlyArray<number>;
}): string => {
  const auth = args.auth ?? true;
  const base = networkHosts(args.base);
  const baseSet = new Set(base);
  const lines: Array<string> = [
    "# Kado's egress rules, rendered from the allowlist by the coordinator.",
    "# Rewritten whenever a Kado org's egress list changes; edits are lost.",
    "acl kado_ssl_ports port 443",
    "acl kado_http_ports port 80",
    "acl kado_connect method CONNECT",
    "acl kado_ip_literal dstdom_regex -n ^[0-9.]+$",
    "acl kado_ip_literal dstdom_regex -n -i ^\\[?[0-9a-f]*:[0-9a-f:.]*\\]?$",
    "acl kado_link_local dst 169.254.0.0/16 127.0.0.0/8 0.0.0.0/8 ::1 ::/128 fe80::/10 ::ffff:0:0/96",
    "acl kado_private dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7",
    ...squidRegexes("kado_debian", DEBIAN_HOSTS),
    ...(base.length ? squidRegexes("kado_base", base) : []),
  ];
  const local = networkHosts(args.local ?? []);
  const localPorts = [...new Set(args.localPorts ?? [])].filter(
    (p) => Number.isInteger(p) && p > 0 && p < 65_536,
  );
  const allowLocal = local.length > 0 && localPorts.length > 0;
  if (allowLocal) {
    lines.push(...squidRegexes("kado_local", local));
    lines.push(`acl kado_local_ports port ${localPorts.join(" ")}`);
  }
  const pools = args.pools.map((pool, i) => ({
    ...pool,
    index: i + 1,
    extra: networkHosts(pool.hosts).filter((h) => !baseSet.has(h)),
  }));
  for (const pool of pools) {
    if (!pool.extra.length) continue;
    if (auth) lines.push(`acl kado_user_${pool.index} proxy_auth ${pool.user}`);
    lines.push(...squidRegexes(`kado_hosts_${pool.index}`, pool.extra));
  }
  const listed = [
    ...(base.length ? ["kado_base"] : []),
    ...pools.filter((p) => p.extra.length).map((p) => `kado_hosts_${p.index}`),
  ];
  if (auth) {
    lines.push(
      "acl kado_users proxy_auth REQUIRED",
      "acl kado_has_credentials req_header Proxy-Authorization .",
    );
  }
  // Every request no list allows is logged a second time, marked, in
  // either mode: the review before enforcing, and the blocked-host alarm.
  lines.push(
    `acl kado_listed any-of ${listed.length ? listed.join(" ") : "kado_debian"}`,
    "access_log stdio:/dev/stdout kado_offlist !kado_listed",
  );
  if (allowLocal) {
    lines.push("http_access allow kado_local kado_local_ports");
  }
  if (!args.enforce) {
    lines.push(
      // `all` last: a proxy_auth ACL at the end of a line makes Squid answer
      // 407 on bad credentials instead of falling through, and log-only
      // mode never refuses.
      ...(auth
        ? ["http_access allow kado_has_credentials kado_users all"]
        : []),
      "http_access allow all",
    );
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    // Every refusal shows Kado's page, which says how to add a host.
    ...[
      "kado_ip_literal",
      "kado_link_local",
      "kado_private",
      "kado_ssl_ports",
      "kado_debian",
      "kado_http_ports",
    ].map((acl) => `deny_info ERR_KADO_EGRESS ${acl}`),
    "http_access deny kado_ip_literal",
    "http_access deny kado_link_local",
    "http_access deny kado_private",
    "http_access deny kado_connect !kado_ssl_ports",
    "http_access deny !kado_connect !kado_debian",
    "http_access deny !kado_connect !kado_http_ports",
  );
  if (auth) lines.push("http_access deny !kado_users");
  if (base.length) lines.push("http_access allow kado_base");
  for (const pool of pools) {
    if (!pool.extra.length) continue;
    lines.push(
      auth
        ? `http_access allow kado_hosts_${pool.index} kado_user_${pool.index}`
        : `http_access allow kado_hosts_${pool.index}`,
    );
  }
  lines.push("http_access deny all");
  return `${lines.join("\n")}\n`;
};

/**
 * The Route 53 Resolver DNS Firewall's allowed domains: the list in the
 * firewall's own syntax, which only knows a leading `*.`. Entries with a
 * wildcard anywhere else can't be expressed and are left out, so those
 * hosts don't resolve. `extra` adds names the installation itself needs,
 * such as the VPC endpoints, the EFS mount targets and the proxy's name.
 */
export const dnsFirewallDomains = (
  list: ReadonlyArray<string>,
  args: { readonly extra?: ReadonlyArray<string> } = {},
): Array<string> => {
  const out = new Set<string>();
  for (const host of [...networkHosts(list), ...(args.extra ?? [])]) {
    const name = host.replace(/\.$/, "");
    if (name.startsWith("*.")) {
      const rest = name.slice(2);
      if (rest.includes("*")) continue;
      out.add(`*.${rest}`);
      out.add(rest);
      continue;
    }
    if (!name.includes("*")) out.add(name);
  }
  return [...out].sort();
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
