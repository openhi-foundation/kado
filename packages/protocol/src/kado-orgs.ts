import { z } from "zod";
import { FigmaWriteScope } from "./figma";

/**
 * A Kado org: the team Kado works for. It has one Slack workspace and any
 * number of GitHub organizations, and its spend, cap, hours, roles, models,
 * QA logins and Figma token apply across all of them. Each account it uses
 * is a Connection, one record per connected account.
 *
 * A GitHub organization that no Kado org claims behaves as a Kado org of
 * one, whose id is its login.
 */

/** A Kado org's id: lowercase letters, digits and dashes, such as mercury. */
export const KadoOrgId = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,38})$/,
    "lowercase letters, digits and dashes, up to 39, such as mercury",
  );
export type KadoOrgId = z.infer<typeof KadoOrgId>;

/** What a Kado org connects to. More providers can join the list. */
export const CONNECTION_PROVIDERS = [
  "github",
  "slack",
  "figma",
  "contextnest",
  "mcp",
  "openhi",
] as const;
export const ConnectionProvider = z.enum(CONNECTION_PROVIDERS);
export type ConnectionProvider = z.infer<typeof ConnectionProvider>;

export const ConnectionStatus = z.enum([
  "pending",
  "active",
  "failed",
  "revoked",
]);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

/**
 * The provider's id for the account: a GitHub organization login, a Slack
 * team id, or a label an admin chose for a Figma team or a ContextNest nest.
 */
export const ConnectionAccount = z
  .string()
  .regex(/^[\w.-]{1,100}$/, "letters, digits, dots, dashes and underscores");

/** Whether an IPv4 address is private, loopback, link-local or otherwise not public. */
const privateIpv4 = (a: number, b: number, c = 0): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  a >= 224 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF, TEST-NET-1
  (a === 198 && (b === 18 || b === 19)) || // benchmarking
  (a === 198 && b === 51 && c === 100) || // TEST-NET-2
  (a === 203 && b === 0 && c === 113); // TEST-NET-3

/** The eight 16-bit groups of an IPv6 address as the URL parser prints it. */
const groupsOf = (address: string): Array<number> | undefined => {
  const [head, tail, extra] = address.split("::");
  if (extra !== undefined) return undefined;
  const half = (text: string | undefined) =>
    text ? text.split(":").map((g) => Number.parseInt(g, 16)) : [];
  const front = half(head);
  const back = tail === undefined ? [] : half(tail);
  const fill = 8 - front.length - back.length;
  if (tail === undefined ? fill !== 0 : fill < 0) return undefined;
  const all = [...front, ...Array<number>(Math.max(fill, 0)).fill(0), ...back];
  return all.length === 8 && all.every((g) => g >= 0 && g <= 0xffff)
    ? all
    : undefined;
};

/**
 * Whether a host is a private, loopback, link-local or otherwise internal
 * address. Names that merely resolve to one aren't caught here.
 */
export const internalHost = (host: string): boolean => {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare.includes(":")) {
    const g = groupsOf(bare);
    if (!g) return true;
    // An IPv4 address carried in the last two groups.
    const embedded = (hi: number, lo: number) =>
      privateIpv4(Math.floor(hi / 256), hi % 256, Math.floor(lo / 256));
    // ::, ::1, IPv4-compatible and mapped (::ffff:a.b.c.d), translated
    // (::ffff:0:a.b.c.d), NAT64 (64:ff9b::/96).
    if (g.slice(0, 4).every((x) => x === 0)) {
      if (g[4] === 0 && g[5] === 0xffff) return embedded(g[6], g[7]);
      if (g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]);
      return true;
    }
    if (g[0] === 0x64 && g[1] === 0xff9b) {
      // Local-use NAT64 (64:ff9b:1::/48) translates only to private networks.
      return g[2] === 1 || embedded(g[6], g[7]);
    }
    // 6to4 (2002::/16) carries its IPv4 address in the second and third groups.
    if (g[0] === 0x2002) return embedded(g[1], g[2]);
    return (
      (g[0] === 0x2001 && g[1] === 0) || // Teredo, 2001::/32
      (g[0] === 0x2001 && g[1] === 0xdb8) || // documentation
      (g[0] >= 0xfc00 && g[0] <= 0xfdff) || // fc00::/7
      (g[0] >= 0xfe80 && g[0] <= 0xfeff) || // fe80::/10, site-local fec0::/10
      g[0] >= 0xff00 // multicast
    );
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(bare);
  return v4 ? privateIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3])) : false;
};

/**
 * A ContextNest nest's MCP endpoint, such as
 * https://context.example.com/nests/team/mcp. HTTPS only, with no
 * credentials in the URL (the nest key is kept in the secret store) and no
 * private, loopback or link-local address. Plain HTTP is allowed only to
 * this machine's own server; the coordinator refuses it in the cloud, where
 * 127.0.0.1 is the runtime API. A name that resolves to a private address
 * isn't caught here.
 */
export const NestUrl = z
  .string()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      if (url.username || url.password) return false;
      const host = url.hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, "")
        .toLowerCase();
      const local = host === "localhost" || host.endsWith(".localhost");
      const loopback =
        local || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
      if (url.protocol === "http:") return loopback;
      return url.protocol === "https:" && !local && !internalHost(host);
    } catch {
      return false;
    }
  }, "an https URL with no credentials, such as https://<server>/nests/<id>/mcp, not a private address");
export type NestUrl = z.infer<typeof NestUrl>;

/**
 * One tool an outbound MCP connector may call, with what it does. `read`
 * tools run in the coordinator and their replies come back fenced as
 * untrusted data; `write` tools only ever run as a proposal a person approves.
 */
export const McpToolAccess = z.enum(["read", "write"]);
export type McpToolAccess = z.infer<typeof McpToolAccess>;

export const McpToolGrant = z.object({
  name: z
    .string()
    .regex(/^[\w.-]{1,64}$/, "letters, digits, dots, dashes and underscores"),
  access: McpToolAccess,
});
export type McpToolGrant = z.infer<typeof McpToolGrant>;

/** The tools an org allowed on an MCP connector; at most 50, by unique name. */
export const McpToolGrants = z
  .array(McpToolGrant)
  .min(1)
  .max(50)
  .refine(
    (tools) => new Set(tools.map((t) => t.name)).size === tools.length,
    "each tool is listed once",
  );

/**
 * One connected account. Secrets a connection needs, such as a Figma
 * token, are kept in the installation's secret store and never shown back;
 * the record only says whether one is set.
 */
export const Connection = z.object({
  provider: ConnectionProvider,
  accountId: ConnectionAccount,
  status: ConnectionStatus,
  /** What Kado uses it for, such as "work", "chat" or "designs". */
  capabilities: z.array(z.string().min(1).max(40)).default([]),
  /** Who connected it: a GitHub login, a Slack user, or "admin". */
  connectedBy: z.string().min(1),
  connectedAt: z.string(),
  lastUsedAt: z.string().optional(),
  lastError: z.string().max(500).optional(),
  /** Whether a secret is kept for it. Never the secret itself. */
  hasSecret: z.boolean().optional(),
  /** A ContextNest connection's nest, as its MCP endpoint. */
  url: NestUrl.optional(),
  /** An MCP connection's allowlist: only these tools are ever called. */
  mcpTools: McpToolGrants.optional(),
  /** Figma only: where the Designer may write. Absent, it only reads. */
  figmaWrite: FigmaWriteScope.optional(),
  /** Figma only: "fileKey:nodeId" of frames Kado made; edits are limited to these. */
  figmaFrames: z.array(z.string().max(120)).max(2000).optional(),
});
export type Connection = z.infer<typeof Connection>;

/** What each provider's connection is used for, unless an admin says else. */
export const DEFAULT_CAPABILITIES: Record<
  ConnectionProvider,
  ReadonlyArray<string>
> = {
  github: ["work"],
  slack: ["chat"],
  figma: ["designs"],
  contextnest: ["memory"],
  mcp: ["tools"],
  openhi: ["sync"],
};

export const KadoOrg = z.object({
  id: KadoOrgId,
  name: z.string().min(1).max(200),
  /**
   * GitHub logins who may change the Kado org's settings. The owners of
   * its connected GitHub organizations count as admins too.
   */
  admins: z.array(z.string().min(1)).default([]),
  /** The one Slack workspace, by team id, once one is connected. */
  slackTeam: z.string().optional(),
  /**
   * Hosts this Kado org's runs may reach on top of the base allowlist,
   * such as a QA environment or a vendor API tests call. Owners change it.
   */
  egress: z.array(z.string().min(1).max(253)).max(200).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * When `kado org migrate` copied its GitHub organizations' settings in.
   * Until then, reads fall back to what each GitHub organization had.
   */
  migratedAt: z.string().optional(),
});
export type KadoOrg = z.infer<typeof KadoOrg>;

/** `kado org create`. */
export const CreateKadoOrgRequest = z
  .object({
    id: KadoOrgId,
    name: z.string().min(1).max(200),
    admins: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type CreateKadoOrgRequest = z.infer<typeof CreateKadoOrgRequest>;

/** `kado org connect`. */
export const ConnectRequest = z
  .object({
    provider: ConnectionProvider,
    accountId: ConnectionAccount,
    capabilities: z.array(z.string().min(1).max(40)).optional(),
    status: ConnectionStatus.optional(),
    hasSecret: z.boolean().optional(),
    /** ContextNest: the nest's MCP endpoint. OpenHI: the API's base URL. */
    url: NestUrl.optional(),
    /** Figma only: where the Designer may write; null stops writes. */
    figmaWrite: FigmaWriteScope.nullable().optional(),
    /** MCP: the tools the org allows, each read or write. */
    mcpTools: McpToolGrants.optional(),
  })
  .strict()
  .refine(
    (r) =>
      (r.provider !== "contextnest" &&
        r.provider !== "mcp" &&
        r.provider !== "openhi") ||
      r.url,
    "a ContextNest, MCP or OpenHI connection needs the server's url",
  )
  .refine(
    (r) =>
      r.provider === "contextnest" ||
      r.provider === "mcp" ||
      r.provider === "openhi" ||
      !r.url,
    "only a ContextNest, MCP or OpenHI connection has a url",
  )
  .refine(
    (r) => r.provider !== "mcp" || r.mcpTools,
    "an MCP connection needs the tools it allows, each read or write",
  )
  .refine(
    (r) => r.provider === "mcp" || !r.mcpTools,
    "only an MCP connection has tools",
  );
export type ConnectRequest = z.infer<typeof ConnectRequest>;

/** A Kado org with its connections, as `kado org show` prints it. */
export interface KadoOrgView extends KadoOrg {
  readonly connections: ReadonlyArray<Connection>;
  /** Its GitHub organizations, by login. */
  readonly githubOrgs: ReadonlyArray<string>;
  /** False for a GitHub organization no Kado org claims yet. */
  readonly seeded: boolean;
}

/** One thing `kado org migrate` does, or would do. */
export interface MigrationStep {
  readonly kadoOrg: string;
  readonly action:
    | "create_org"
    | "connect"
    | "settings"
    | "role"
    | "skill"
    | "models"
    | "secret"
    | "note"
    | "admins"
    | "mark_migrated";
  readonly detail: string;
  /** The GitHub organization it came from, when it came from one. */
  readonly from?: string;
}

/** Two GitHub organizations set the same thing differently. */
export interface MigrationConflict {
  readonly kadoOrg: string;
  /** What it is, such as "settings.timeZone" or "role designer". */
  readonly item: string;
  /** Where the kept value came from. */
  readonly kept: string;
  /** Where the others came from, and what they were. */
  readonly others: ReadonlyArray<{
    readonly from: string;
    readonly value: string;
  }>;
}

export interface MigrationReport {
  readonly applied: boolean;
  readonly steps: ReadonlyArray<MigrationStep>;
  readonly conflicts: ReadonlyArray<MigrationConflict>;
}
