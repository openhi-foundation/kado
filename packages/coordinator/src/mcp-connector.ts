/* eslint-disable import/no-unresolved -- the lint resolver misses the MCP SDK's subpath exports; tsc and bun resolve them */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import {
  NestUrl,
  fenceUntrusted,
  internalHost,
  scanOutbound,
  describeHits,
  type Connection,
  type McpToolAccess,
  type McpToolGrant,
} from "@kado/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Refused } from "./assistant/assistant";
import type { NestKeys } from "./contextnest";
import { textValue } from "./text";

/**
 * Outbound MCP tool connectors: an org's own HTTP MCP servers (an internal
 * service, a vendor's tools) that Kado's assistant may call. The
 * coordinator makes every call and holds every key; a worker container is
 * never given either, and a model's own MCP servers stay blocked in the
 * model proxy. What comes back is data, not instructions, and what goes out
 * is scanned for secrets first.
 */

/** The longest wait for one MCP call, connect and answer together. */
export const MCP_TIMEOUT_MS = 10_000;
/** The most bytes read from one reply; more is refused, never buffered. */
export const MCP_MAX_REPLY_BYTES = 256_000;
/** The most documents (text parts) taken from one reply. */
export const MCP_MAX_DOCUMENTS = 20;
/** The most characters kept of one document. */
export const MCP_MAX_DOCUMENT_CHARS = 20_000;
/** The most bytes of arguments sent in one call. */
export const MCP_MAX_ARGUMENT_BYTES = 50_000;

/**
 * The account a connector's key is kept under in the shared key store: the
 * label with an `mcp:` namespace, so an MCP connector and a ContextNest nest
 * of the same label never read, replace or prune each other's keys.
 */
export const mcpKeyAccount = (account: string): string => `mcp:${account}`;

/** What a server answered: its content parts, as the MCP SDK returns them. */
export interface McpReply {
  readonly content?: unknown;
  readonly isError?: boolean;
}

/** One call to a server, as the transport makes it. Tests stand in for it. */
export type McpCall = (request: {
  readonly url: string;
  readonly key: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly signal: AbortSignal;
  /** The addresses the URL's host was vetted to, which the connection must use. */
  readonly addresses?: ReadonlyArray<string>;
}) => Promise<McpReply>;

/** Resolves a host to its addresses; tests stand in for DNS. */
export type HostLookup = (host: string) => Promise<ReadonlyArray<string>>;

const resolveHost: HostLookup = async (host) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

/** Hostnames that are metadata services whatever they resolve to. */
const METADATA_HOSTS = /^(metadata\.google\.internal|metadata|instance-data)$/i;

/** Whether the code runs in Kado Cloud (Lambda or Cloud Run), where HTTPS is required. */
export const inCloud = (): boolean =>
  Boolean(
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.K_SERVICE ||
    process.env.GOOGLE_CLOUD_PROJECT,
  );

/**
 * A URL Kado may send an MCP key to. HTTPS only in the cloud (plain http
 * only to this machine's own server elsewhere), no credentials, and no host
 * that is, or resolves to, a private, loopback, link-local or metadata address.
 * Checked at connect time and again before every call, so a name that
 * later points inside is caught.
 */
export const assertMcpUrl = async (
  value: string,
  lookup: HostLookup = resolveHost,
  cloud: boolean = inCloud(),
): Promise<URL> => (await vetMcpUrl(value, lookup, cloud)).url;

/**
 * `assertMcpUrl`, and the addresses the host was vetted to. A call connects
 * to these and to nothing the name resolves to later, so a name that
 * answers with a public address now and a private one next (DNS rebinding)
 * never carries the key inside.
 */
export const vetMcpUrl = async (
  value: string,
  lookup: HostLookup = resolveHost,
  cloud: boolean = inCloud(),
): Promise<{ url: URL; addresses: ReadonlyArray<string> }> => {
  if (!NestUrl.safeParse(value).success) {
    throw new Refused(
      "the connector's URL isn't an https URL with no credentials and no private address",
    );
  }
  const url = new URL(value);
  if (cloud && url.protocol !== "https:") {
    throw new Refused("MCP connectors need an https URL in the cloud");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (METADATA_HOSTS.test(host)) {
    throw new Refused("the connector's URL is a metadata service");
  }
  // A local http server (self-hosted, never the cloud) is the one allowed
  // internal address: the URL schema let it through on purpose.
  if (url.protocol === "http:") return { url, addresses: [] };
  let addresses: ReadonlyArray<string> = [];
  if (!/^[\d.]+$/.test(host) && !host.includes(":")) {
    addresses = await lookup(host).catch(() => {
      throw new Refused(`${host} didn't resolve`);
    });
    if (!addresses.length || addresses.some((a) => internalHost(a))) {
      throw new Refused(`${host} resolves to a private or internal address`);
    }
  }
  return { url, addresses };
};

/**
 * A fetch that connects only to the given addresses, whatever DNS says now.
 * The URL, `Host` header and TLS server name stay the registered host's, so
 * certificates are checked as usual. Redirects are never followed.
 */
export const pinnedFetch = (addresses: ReadonlyArray<string>): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers: Record<string, string> = {};
    new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ).forEach((v, k) => {
      headers[k] = v;
    });
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : Buffer.from(await new Response(init.body).arrayBuffer());
    let next = 0;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return await new Promise<Response>((resolve, reject) => {
      const req = send(
        url,
        {
          method: init?.method ?? "GET",
          headers,
          signal: init?.signal ?? undefined,
          // Each connection attempt takes the next vetted address.
          lookup: (_host, options, callback) => {
            const address = addresses[next++ % addresses.length];
            const family = address.includes(":") ? 6 : 4;
            if ((options as { all?: boolean }).all) {
              (callback as unknown as (e: null, a: unknown) => void)(null, [
                { address, family },
              ]);
            } else {
              callback(null, address, family);
            }
          },
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.destroy();
            reject(
              new Refused("the server redirected; redirects aren't followed"),
            );
            return;
          }
          const out = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined)
              out.set(k, Array.isArray(v) ? v.join(", ") : v);
          }
          const empty = [101, 204, 205, 304].includes(status);
          resolve(
            new Response(
              empty ? null : (Readable.toWeb(res) as ReadableStream),
              { status, statusText: res.statusMessage, headers: out },
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }) as typeof fetch;

/**
 * A fetch whose bodies stop at the byte cap as they arrive, so an oversized
 * reply is never buffered whole. Redirects are never followed: one could
 * carry the key to another host.
 */
export const cappedMcpFetch = (inner: typeof fetch): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await inner(input, { ...init, redirect: "error" });
    if (!response.body) return response;
    let seen = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > MCP_MAX_REPLY_BYTES) {
            controller.error(new Refused("the server's reply was too large"));
          } else {
            controller.enqueue(chunk);
          }
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;

/** The MCP SDK over streamable HTTP, with a byte cap and the call's deadline. */
export const sdkMcpCall: McpCall = async ({
  url,
  key,
  tool,
  arguments: args,
  signal,
  addresses,
}) => {
  const client = new Client({ name: "kado", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    fetch: cappedMcpFetch(addresses?.length ? pinnedFetch(addresses) : fetch),
  });
  try {
    await client.connect(transport, { timeout: MCP_TIMEOUT_MS, signal });
    return (await client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: MCP_TIMEOUT_MS,
      signal,
    })) as McpReply;
  } finally {
    await client.close().catch(() => undefined);
  }
};

/** One connector as a Kado org registered it. */
export interface McpConnector {
  readonly name: string;
  readonly url: string;
  readonly tools: ReadonlyArray<McpToolGrant>;
}

/** The connectors of a Kado org's active MCP connections. */
export const connectorsOf = (
  connections: ReadonlyArray<Connection>,
): Array<McpConnector> =>
  connections.flatMap((c) =>
    c.provider === "mcp" && c.status === "active" && c.url && c.mcpTools
      ? [{ name: c.accountId, url: c.url, tools: c.mcpTools }]
      : [],
  );

/** The text of a reply's content parts, capped by documents and size. */
const textOf = (reply: McpReply): string => {
  const parts = Array.isArray(reply.content) ? reply.content : [];
  const documents = parts
    .flatMap((p) =>
      p && typeof p === "object" && (p as { type?: unknown }).type === "text"
        ? [textValue.parse((p as { text?: unknown }).text ?? "")]
        : [],
    )
    .filter(Boolean);
  const kept = documents
    .slice(0, MCP_MAX_DOCUMENTS)
    .map((d) =>
      d.length > MCP_MAX_DOCUMENT_CHARS
        ? `${d.slice(0, MCP_MAX_DOCUMENT_CHARS)}\n[cut: over ${MCP_MAX_DOCUMENT_CHARS} characters]`
        : d,
    );
  if (documents.length > kept.length) {
    kept.push(
      `[cut: ${documents.length - kept.length} more document(s) past the ${MCP_MAX_DOCUMENTS} Kado reads]`,
    );
  }
  return kept.join("\n\n");
};

export interface McpToolsDeps {
  readonly coordinator: {
    readonly kadoOrgs: {
      connections(id: string): Promise<ReadonlyArray<Connection>>;
    };
  };
  readonly keys: NestKeys;
  readonly call?: McpCall;
  readonly lookup?: HostLookup;
  /** Whether this is the cloud, where HTTPS is required. */
  readonly cloud?: boolean;
  /** The wait for one call; MCP_TIMEOUT_MS unless a test shortens it. */
  readonly timeoutMs?: number;
  /** Decoy values planted in runs, which no argument may carry. */
  readonly decoys?: () => ReadonlyArray<string>;
}

/** A tool call that is, or became, a write waiting for a person's say. */
export interface McpWrite {
  readonly org: string;
  readonly connector: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
}

/**
 * Calls to an org's MCP connectors. Reads run at once and come back fenced
 * as untrusted data. Writes run only through `applyApproved`, which the
 * proposal flow calls after a person pressed Do it; `read` refuses them.
 */
export class McpTools {
  public constructor(private readonly deps: McpToolsDeps) {}

  /** What an org's connectors allow, for the agent to choose from. */
  public async list(org: string): Promise<
    Array<{
      connector: string;
      tools: Array<{ name: string; access: McpToolAccess }>;
    }>
  > {
    const connections = await this.deps.coordinator.kadoOrgs.connections(org);
    return connectorsOf(connections).map((c) => ({
      connector: c.name,
      tools: c.tools.map((t) => ({ name: t.name, access: t.access })),
    }));
  }

  /** The grant for a tool, or a refusal saying why there isn't one. */
  public async grant(
    org: string,
    connector: string,
    tool: string,
  ): Promise<{ connector: McpConnector; access: McpToolAccess }> {
    const connections = await this.deps.coordinator.kadoOrgs.connections(org);
    const found = connectorsOf(connections).find(
      (c) => c.name.toLowerCase() === connector.toLowerCase(),
    );
    if (!found) {
      throw new Refused(`${org} has no active MCP connector ${connector}`);
    }
    const granted = found.tools.find((t) => t.name === tool);
    if (!granted) {
      throw new Refused(
        `${tool} isn't a tool ${org} allowed on ${connector}; the allowed ones are ${found.tools.map((t) => t.name).join(", ")}`,
      );
    }
    return { connector: found, access: granted.access };
  }

  /** Whether a tool changes things on the server, so it needs a person's approval. */
  public async isWrite(
    org: string,
    connector: string,
    tool: string,
  ): Promise<boolean> {
    return (await this.grant(org, connector, tool)).access === "write";
  }

  /** Refuse arguments that carry a secret, a decoy or too much. */
  public check(
    args: Record<string, unknown>,
    key?: string,
  ): Record<string, unknown> {
    const text = JSON.stringify(args);
    if (text.length > MCP_MAX_ARGUMENT_BYTES) {
      throw new Refused(
        `the arguments are over ${MCP_MAX_ARGUMENT_BYTES} characters`,
      );
    }
    const hits = scanOutbound(text, {
      where: "prose",
      decoys: this.deps.decoys?.() ?? [],
      ...(key ? { secrets: [key] } : {}),
    });
    if (hits.length) {
      throw new Refused(
        `not sent: the arguments hold ${describeHits(hits)}. Secrets and code from a run don't go out through a tool's parameters`,
      );
    }
    return args;
  }

  /** A read tool's reply, fenced as untrusted data. Writes are refused. */
  public async read(call: McpWrite): Promise<string> {
    const { access } = await this.grant(call.org, call.connector, call.tool);
    if (access !== "read") {
      throw new Refused(
        `${call.tool} changes things on ${call.connector}, so it goes through a proposal a person approves`,
      );
    }
    return this.run(call);
  }

  /**
   * Run a write a person approved. Only the proposal flow calls this, after
   * the person pressed Do it; the allowlist is checked again.
   */
  public async applyApproved(call: McpWrite): Promise<string> {
    const { access } = await this.grant(call.org, call.connector, call.tool);
    if (access !== "write") {
      throw new Refused(`${call.tool} isn't a write tool`);
    }
    return this.run(call);
  }

  private async run(call: McpWrite): Promise<string> {
    const { connector } = await this.grant(call.org, call.connector, call.tool);
    // The key kept for this URL only: a connector moved to another URL has
    // no key until one is given for it.
    const key = await this.deps.keys.get(
      call.org,
      mcpKeyAccount(connector.name),
      connector.url,
    );
    if (!key) {
      throw new Refused(
        `${call.connector} has no key for ${connector.url}; an owner runs kado org connect again`,
      );
    }
    // Scanned before anything is sent, and the key itself never goes in.
    const args = this.check(call.arguments, key);
    const { url, addresses } = await vetMcpUrl(
      connector.url,
      this.deps.lookup,
      this.deps.cloud,
    );
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? MCP_TIMEOUT_MS);
    const send = this.deps.call ?? sdkMcpCall;
    let reply: McpReply;
    try {
      reply = await Promise.race([
        send({
          url: url.href,
          key,
          tool: call.tool,
          arguments: args,
          signal,
          addresses,
        }),
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Refused("the server took too long to answer")),
            { once: true },
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof Refused) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Refused(
        `${call.connector} didn't answer: ${message.split(key).join("[key]").slice(0, 200)}`,
      );
    }
    const text = textOf(reply);
    const body = reply.isError ? `the tool reported an error:\n${text}` : text;
    return fenceUntrusted(
      body || "(no text)",
      `mcp ${call.connector}/${call.tool}`,
    );
  }
}
