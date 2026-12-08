/* eslint-disable import/no-unresolved -- the lint resolver misses the MCP SDK's subpath exports; tsc and bun resolve them */
import { createHash, randomUUID } from "node:crypto";
import {
  fenceUntrusted,
  NestUrl,
  type AddNoteRequest,
  type Connection,
  type OrgNote,
} from "@kado/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Coordinator } from "./coordinator";
import type {
  Compaction,
  MemberCheck,
  MemoryView,
  Proposal,
  Published,
} from "./memory";
import { MEMORY_BYTES } from "./memory";
import {
  MemoryUnavailable,
  MemoryUnsupported,
  type LearnedFact,
  type MemoryProviderRegistration,
  type MemorySource,
  type OrgMemoryProvider,
  type RenderedMemory,
} from "./memory-provider";
import type { StatementResources } from "./ohir";

/**
 * A ContextNest nest as a read-only memory provider. A nest is an MCP
 * endpoint over HTTP (`https://<server>/nests/<id>/mcp`) with a key that can
 * be limited to it. Kado talks to it with the MCP TypeScript SDK (MIT) and
 * nothing else of ContextNest's; the coordinator makes every call, and the
 * key never leaves it. No host is assumed: the URL is whatever the
 * organization's admin connected.
 */

/** The provider's name in an organization's `memoryProvider` setting. */
export const CONTEXTNEST_PROVIDER = "contextnest";

/** The selector read when an organization sets none: what's published. */
export const DEFAULT_SELECTOR = "status:published";

/** How long one call to a nest may take before it counts as unreachable. */
const CALL_TIMEOUT_MS = 10_000;

/**
 * How long a whole read (connect, a retry with a rotated key, every
 * selector) may take; a request through the API gateway is cut at 29s.
 */
const READ_DEADLINE_MS = 20_000;

/** The largest reply from one call that Kado will parse. */
const MAX_REPLY_BYTES = 512_000;

/** Documents and body length kept from one reply; the prompt bound is far smaller. */
const MAX_NODES = 100;
const MAX_NODE_CHARS = 20_000;

/** What `context_resolve` answers when nothing matches. */
const NO_MATCH = /^no nodes resolved\b[^\n]{0,200}$/i;

/** A node id Kado keeps: one line, no markup, short enough for its records. */
const NODE_ID = /^[^\r\n\t<>"'`\\]{1,200}$/;

/** A version or checksum Kado keeps. */
const NODE_STAMP = /^[\w.:+/=-]{1,128}$/;

/**
 * The only tools Kado calls. A nest key can do far more (share the nest,
 * grant access, delete), and nothing here, nor the agent, is given those.
 */
const NEST_TOOLS = new Set(["context_init", "context_resolve"]);

/** Why a call to a nest failed. */
export type NestFailure = "unreachable" | "rejected" | "missing" | "bad_reply";

export class NestError extends Error {
  public constructor(
    public readonly failure: NestFailure,
    message: string,
  ) {
    super(message);
    this.name = "NestError";
  }
}

/** One document a nest answered with, as far as it said. */
export interface NestNode {
  readonly id: string;
  readonly title?: string;
  readonly version?: number | string;
  readonly checksum?: string;
  readonly content: string;
}

/** An open connection to one nest. */
export interface NestSession {
  /** Open the nest (`context_init`); throws if it can't. */
  init(): Promise<void>;
  /** The documents a selector picks. */
  resolve(selector: string): Promise<Array<NestNode>>;
  close(): Promise<void>;
}

/** What a session is told about the read it serves. */
export interface NestCall {
  /** Cuts every call of the session short when it fires. */
  readonly signal?: AbortSignal;
  /** Sent as `client.session_id`, so the nest's access traces show the read. */
  readonly sessionId?: string;
}

/** Opens a session with a nest's URL and key. Replaced in specs. */
export type NestConnector = (
  url: string,
  key: string,
  call?: NestCall,
) => Promise<NestSession>;

/** Where nest keys are kept: the installation's secret store. */
export interface NestKeys {
  /**
   * The key stored for this nest URL. `fresh` skips any cache, for testing
   * a connection just made.
   */
  get(
    kadoOrg: string,
    account: string,
    url: string,
    fresh?: boolean,
  ): Promise<string | undefined>;
}

/** Every key id of one nest label starts with this. */
export const nestKeyPrefix = (kadoOrg: string, account: string): string =>
  `${kadoOrg.toLowerCase()}/${account.toLowerCase()}#`;

/**
 * Where a nest's key is kept in the secret: its Kado org, label and URL. A
 * key is only ever sent to the URL it was stored for, so a connection
 * pointed at a new URL never carries the old one's key there.
 */
export const nestKeyId = (
  kadoOrg: string,
  account: string,
  url: string,
): string =>
  `${nestKeyPrefix(kadoOrg, account)}${createHash("sha256").update(url).digest("hex").slice(0, 16)}`;

/** Keys from a map, as `kado org connect contextnest` stores them. */
export const nestKeysFrom = (
  read: (fresh: boolean) => Promise<Record<string, string>>,
): NestKeys => ({
  get: async (kadoOrg, account, url, fresh = false) => {
    const id = nestKeyId(kadoOrg, account, url);
    // A key missing from a cached map may have been stored since.
    return (
      (await read(fresh))[id] ?? (fresh ? undefined : (await read(true))[id])
    );
  },
});

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const asText = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** A tool's answer: its text, or an error saying what the nest said. */
const textOf = (result: { content?: unknown; isError?: boolean }): string => {
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .map((p) =>
      p && typeof p === "object" && (p as { type?: string }).type === "text"
        ? String((p as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n");
  if (result.isError) {
    throw new NestError("bad_reply", text.slice(0, 300) || "the nest refused");
  }
  if (text.length > MAX_REPLY_BYTES) {
    throw new NestError("bad_reply", "the nest's reply was too large");
  }
  return text;
};

/** Documents from a resolve answer: JSON with a list of them, or plain text. */
export const parseNodes = (
  result: { content?: unknown; structuredContent?: unknown; isError?: boolean },
  selector: string,
): Array<NestNode> => {
  const text = textOf(result);
  // An empty match is a reply, not a document.
  if (NO_MATCH.test(text.trim())) return [];
  let data: unknown = result.structuredContent;
  if (
    data !== undefined &&
    (JSON.stringify(data)?.length ?? 0) > MAX_REPLY_BYTES
  ) {
    throw new NestError("bad_reply", "the nest's reply was too large");
  }
  if (data === undefined) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? ["documents", "nodes", "items", "results"]
          .map((k) => (data as Record<string, unknown>)[k])
          .find(Array.isArray)
      : undefined;
  if (!list) {
    // Plain text: one body, traced by its checksum.
    return text.trim()
      ? [
          {
            id: selector.slice(0, 200),
            checksum: sha256(text),
            content: text.trim().slice(0, MAX_NODE_CHARS),
          },
        ]
      : [];
  }
  const nodes: Array<NestNode> = [];
  for (const item of (list as Array<Record<string, unknown>>).slice(
    0,
    MAX_NODES,
  )) {
    if (!item || typeof item !== "object") continue;
    const id = asText(item.id) ?? asText(item.path) ?? asText(item.uri);
    const content =
      asText(item.content) ?? asText(item.body) ?? asText(item.text);
    // Ids are kept in run records and shown outside the fence: no markup.
    if (!id || !NODE_ID.test(id) || !content) continue;
    const version = item.version ?? item.current_version;
    const checksum = asText(item.checksum) ?? asText(item.content_hash);
    const title = (asText(item.title) ?? asText(item.name))
      ?.replace(/[<>]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    nodes.push({
      id,
      ...(title ? { title } : {}),
      ...((typeof version === "number" && Number.isFinite(version)) ||
      (typeof version === "string" && NODE_STAMP.test(version))
        ? { version }
        : {}),
      checksum:
        checksum && NODE_STAMP.test(checksum) ? checksum : sha256(content),
      content: content.slice(0, MAX_NODE_CHARS),
    });
  }
  return nodes;
};

/** What went wrong in a call, as a nest failure with no key in it. */
const failureOf = (error: unknown, key: string): NestError => {
  if (error instanceof NestError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const message = (key ? raw.split(key).join("***") : raw).slice(0, 300);
  if (error instanceof Error && error.name === "AbortError") {
    return new NestError("unreachable", "the nest took too long to answer");
  }
  const status = error instanceof StreamableHTTPError ? error.code : undefined;
  if (status === 401 || status === 403) {
    return new NestError("rejected", `the nest refused the key (${status})`);
  }
  if (status === 404 || status === 410) {
    return new NestError("missing", `the nest wasn't found (${status})`);
  }
  if (status !== undefined && status >= 400) {
    return new NestError("unreachable", `the server answered ${status}`);
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(message)) {
    return new NestError("rejected", "the nest refused the key");
  }
  if (/\b(404|410)\b|not found/i.test(message)) {
    return new NestError("missing", "the nest wasn't found");
  }
  return new NestError("unreachable", message || "no answer");
};

/**
 * fetch whose response bodies stop at MAX_REPLY_BYTES as they arrive, so an
 * oversized reply is never buffered whole.
 */
export const cappedFetch = async (
  input: string | URL,
  init?: RequestInit,
): Promise<Response> => {
  const response = await fetch(input, init);
  if (!response.body) return response;
  let seen = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > MAX_REPLY_BYTES) {
          controller.error(
            new NestError("bad_reply", "the nest's reply was too large"),
          );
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
};

/** The MCP SDK over streamable HTTP, with the key as a bearer token. */
export const mcpConnector: NestConnector = async (url, key, options = {}) => {
  const { signal, sessionId } = options;
  const client = new Client({ name: "kado", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    fetch: cappedFetch,
  });
  try {
    await client.connect(transport, {
      timeout: CALL_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw failureOf(error, key);
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    if (!NEST_TOOLS.has(name)) throw new Error(`Kado doesn't call ${name}`);
    try {
      return (await client.callTool(
        {
          name,
          // The nest records the client on its access traces and history.
          arguments: {
            ...args,
            client: {
              agent: "kado",
              ...(sessionId ? { session_id: sessionId } : {}),
            },
          },
        },
        undefined,
        { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      )) as {
        content?: unknown;
        structuredContent?: unknown;
        isError?: boolean;
      };
    } catch (error) {
      throw failureOf(error, key);
    }
  };
  return {
    // The nest's instructions and replies are data; nothing here acts on them.
    init: async () => {
      textOf(await call("context_init", {}));
    },
    resolve: async (selector) =>
      parseNodes(
        await call("context_resolve", {
          selector,
          max_tokens: Math.ceil(MEMORY_BYTES / 4),
          hops: 0,
        }),
        selector,
      ),
    close: () => client.close().catch(() => undefined),
  };
};

/** A promise cut short when the read's deadline fires. */
const withinDeadline = <T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  if (!signal) return work;
  if (signal.aborted) {
    return Promise.reject(
      new NestError("unreachable", "the nest took too long to answer"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () =>
      reject(new NestError("unreachable", "the nest took too long to answer"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });
};

/** A nest connection that can be read, with its Kado org. */
export interface NestTarget {
  readonly kadoOrg: string;
  readonly connection: Connection;
}

/** What the nest provider needs to know about organizations. */
export interface NestDirectory {
  /** The memory connection of the Kado org an owner belongs to, if any. */
  target(owner: string): Promise<NestTarget | undefined>;
  /**
   * The same, for the Kado org an admin names (its id, or a GitHub login of
   * one of its organizations). For admin routes only; a run reads by the
   * GitHub owner through `target`.
   */
  targetById?(id: string): Promise<NestTarget | undefined>;
  /** The org's selector, and the repository's, when set. */
  selectors(
    owner: string,
    repository: string,
  ): Promise<{ org?: string; repository?: string }>;
  /** What a use found, to show on the connection. */
  mark(
    target: NestTarget,
    result: { error?: string; failed?: boolean },
  ): Promise<void>;
}

/** The documents a run read and where each came from. */
export interface NestRead {
  readonly nodes: ReadonlyArray<NestNode>;
}

export class ContextNest {
  public constructor(
    private readonly directory: NestDirectory,
    private readonly keys: NestKeys,
    private readonly connector: NestConnector = mcpConnector,
  ) {}

  private async open(
    target: NestTarget,
    fresh: boolean,
    call?: NestCall,
  ): Promise<{ session: NestSession; key: string }> {
    const { connection } = target;
    const url = connection.url;
    if (!url) throw new NestError("missing", "no nest URL is set");
    // Checked again on use: a record from before a rule was added.
    if (!NestUrl.safeParse(url).success) {
      throw new NestError("missing", "the nest URL isn't one Kado reads");
    }
    const key = await withinDeadline(
      this.keys.get(target.kadoOrg, connection.accountId, url, fresh),
      call?.signal,
    );
    if (!key) throw new NestError("rejected", "no nest key is stored");
    try {
      return { session: await this.connector(url, key, call), key };
    } catch (error) {
      const failure = failureOf(error, key);
      // A rejected key may be a rotated one this instance hasn't seen yet.
      if (failure.failure === "rejected" && !fresh) {
        const latest = await withinDeadline(
          this.keys.get(target.kadoOrg, connection.accountId, url, true),
          call?.signal,
        );
        if (latest && latest !== key) {
          try {
            return {
              session: await this.connector(url, latest, call),
              key: latest,
            };
          } catch (retry) {
            throw failureOf(retry, latest);
          }
        }
      }
      throw failure;
    }
  }

  /**
   * Test a connection just made: open the nest with `context_init`. The
   * connection is marked `failed` with the reason, or active.
   */
  public async verify(target: NestTarget): Promise<NestError | undefined> {
    let key = "";
    try {
      const call = {
        signal: AbortSignal.timeout(READ_DEADLINE_MS),
        sessionId: `kado-connect-${randomUUID()}`,
      };
      const opened = await this.open(target, true, call);
      key = opened.key;
      try {
        await opened.session.init();
      } finally {
        await opened.session.close();
      }
    } catch (error) {
      const failure = failureOf(error, key);
      await this.directory.mark(target, {
        error: failure.message,
        failed: true,
      });
      return failure;
    }
    await this.directory.mark(target, {});
    return undefined;
  }

  /**
   * Whether the Kado org an admin names (its id or a GitHub login of one of
   * its organizations) has a nest connected for memory.
   */
  public async connected(ref: string): Promise<boolean> {
    return Boolean(await this.directory.targetById?.(ref));
  }

  /**
   * The org's documents, then the repository's, each once. `owner` is the
   * GitHub owner a run belongs to, never a bare Kado org id: an unclaimed
   * owner whose login matches another org's id reads nothing of it.
   */
  public async read(owner: string, repository: string): Promise<NestRead> {
    const target = await this.directory.target(owner);
    if (!target) {
      throw new MemoryUnavailable(
        CONTEXTNEST_PROVIDER,
        "no ContextNest nest is connected for this organization",
      );
    }
    const chosen = await this.directory.selectors(owner, repository);
    const selectors = [chosen.org ?? DEFAULT_SELECTOR, chosen.repository]
      .filter((s): s is string => Boolean(s))
      .filter((s, i, all) => all.indexOf(s) === i);
    const nodes = new Map<string, NestNode>();
    try {
      // One deadline for the whole read, whatever it retries.
      const call = {
        signal: AbortSignal.timeout(READ_DEADLINE_MS),
        sessionId: `kado-read-${randomUUID()}`,
      };
      const { session } = await this.open(target, false, call);
      try {
        for (const selector of selectors) {
          for (const node of await session.resolve(selector)) {
            if (!nodes.has(node.id)) nodes.set(node.id, node);
          }
        }
      } finally {
        await session.close();
      }
    } catch (error) {
      const failure = failureOf(error, "");
      await this.directory
        .mark(target, { error: failure.message })
        .catch(() => undefined);
      throw new MemoryUnavailable(CONTEXTNEST_PROVIDER, failure.message);
    }
    if (target.connection.lastError || target.connection.status !== "active") {
      await this.directory.mark(target, {}).catch(() => undefined);
    }
    return { nodes: [...nodes.values()] };
  }
}

const unsupported = async (operation: string): Promise<never> => {
  throw new MemoryUnsupported(CONTEXTNEST_PROVIDER, operation);
};

/** Nest text as data, for anything that reaches an agent. */
const fenced = (owner: string, text: string): string =>
  fenceUntrusted(text, `${owner}'s ContextNest nest`);

/**
 * A document as a note, for the CLI's list and the agent's lookup. Its text
 * is nest text, so it's fenced as data like a run's notes are.
 */
const asNote = (owner: string, node: NestNode): OrgNote => ({
  id: node.id.slice(0, 64),
  owner,
  kind: "area",
  subject: (node.title ?? node.id)
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 200),
  text: fenced(owner, node.content.slice(0, 3000)),
  source: "operator",
  status: "active",
  count: 1,
  createdAt: new Date(0).toISOString(),
  lastSeenAt: new Date(0).toISOString(),
});

/**
 * An organization's notes read from its nest. Read only: adding, proposing,
 * accepting, learning, forgetting and digests are unsupported, because
 * ContextNest has its own review and forget. Kado's learned notes don't
 * exist for such an organization.
 */
export class ContextNestMemory implements OrgMemoryProvider {
  public constructor(private readonly nest: ContextNest) {}

  public async list(owner: string): Promise<Array<OrgNote>> {
    return (await this.nest.read(owner, "")).nodes.map((n) => asNote(owner, n));
  }

  public async get(owner: string, id: string): Promise<OrgNote | undefined> {
    return (await this.list(owner)).find((n) => n.id === id.slice(0, 64));
  }

  public async view(owner: string, repository: string): Promise<MemoryView> {
    const { nodes } = await this.nest.read(owner, repository);
    return {
      curated: nodes.map((n) => asNote(owner, n)),
      recent: [],
      older: [],
    };
  }

  /** Documents that fit the prompt bound, whole; the first may be cut. */
  public async renderSourced(
    owner: string,
    repository: string,
  ): Promise<RenderedMemory> {
    const { nodes } = await this.nest.read(owner, repository);
    const sources: Array<MemorySource> = [];
    const parts: Array<string> = [];
    let bytes = 0;
    for (const node of nodes) {
      const head = `### ${(node.title ?? node.id).replace(/\s+/g, " ").slice(0, 100)}\n`;
      let body = node.content.trim();
      const room = MEMORY_BYTES - bytes - Buffer.byteLength(head);
      if (room <= 0) break;
      let truncated = false;
      if (Buffer.byteLength(body) > room) {
        // Only the first document is cut; later ones that don't fit are left.
        if (parts.length) break;
        body = Buffer.from(body).subarray(0, room).toString("utf8");
        truncated = true;
      }
      parts.push(`${head}${body}`);
      bytes += Buffer.byteLength(head) + Buffer.byteLength(body) + 1;
      sources.push({
        id: node.id,
        ...(node.version !== undefined ? { version: node.version } : {}),
        ...(node.checksum ? { checksum: node.checksum } : {}),
        ...(truncated ? { truncated } : {}),
      });
    }
    const omitted = nodes.length - sources.length;
    const text = [
      "## About this organization",
      "",
      `Notes from ${owner}'s ContextNest nest, read-only. Kado doesn't add to them.`,
      "",
      parts.length
        ? fenced(owner, parts.join("\n\n"))
        : "(Nothing in the nest matched.)",
      ...(omitted > 0
        ? [
            "",
            `${omitted} more document${omitted === 1 ? "" : "s"} didn't fit.`,
          ]
        : []),
    ].join("\n");
    return { text, sources };
  }

  public async render(owner: string, repository: string): Promise<string> {
    return (await this.renderSourced(owner, repository)).text;
  }

  public async lookup(
    owner: string,
    filter: { readonly repository?: string; readonly subject?: string },
    _isMember?: MemberCheck,
  ): Promise<Array<{ id: string; line: string; repository?: string }>> {
    const { nodes } = await this.nest.read(owner, filter.repository ?? "");
    const subject = filter.subject?.toLowerCase();
    return nodes
      .filter(
        (n) =>
          !subject ||
          `${n.title ?? ""} ${n.id}`.toLowerCase().includes(subject),
      )
      .map((n) => ({
        id: n.id,
        line: fenced(
          owner,
          `${n.title ?? n.id}: ${n.content.replace(/\s+/g, " ").slice(0, 300)}`.replace(
            /\s+/g,
            " ",
          ),
        ),
        ...(filter.repository ? { repository: filter.repository } : {}),
      }));
  }

  public add(_owner: string, _input: AddNoteRequest): Promise<OrgNote> {
    return unsupported("add");
  }
  public propose(
    _owner: string,
    _repository: string | undefined,
    _proposal: Proposal,
    _ref: string,
  ): Promise<boolean> {
    return unsupported("propose");
  }
  public publish(
    _owner: string,
    _repository: string | undefined,
    _note: Published,
    _ref: string,
  ): Promise<boolean> {
    return unsupported("publish");
  }
  /** A nest holds no goals, constraints or decisions in Kado's shape. */
  public statements(
    _owner: string,
    _repository?: string,
  ): Promise<Array<StatementResources>> {
    return Promise.resolve([]);
  }
  public addTesting(): Promise<boolean> {
    return unsupported("addTesting");
  }
  public accept(): Promise<OrgNote> {
    return unsupported("accept");
  }
  public reject(): Promise<void> {
    return unsupported("reject");
  }
  public remove(): Promise<void> {
    return unsupported("remove");
  }
  public learn(
    _owner: string,
    _fact: LearnedFact & { readonly ref: string; readonly link?: string },
  ): Promise<boolean> {
    return unsupported("learn");
  }
  public unlearn(): Promise<void> {
    return unsupported("unlearn");
  }
  public forget(): Promise<number> {
    return unsupported("forget");
  }
  public compactions(): Promise<Array<Compaction>> {
    return unsupported("compactions");
  }
  public putDigest(): Promise<OrgNote> {
    return unsupported("putDigest");
  }
  public revertDigest(): Promise<OrgNote | undefined> {
    return unsupported("revertDigest");
  }
}

const nestOf = async (
  coordinator: Pick<Coordinator, "kadoOrgs">,
  scope: { id: string; seeded: boolean },
): Promise<NestTarget | undefined> => {
  // An unclaimed GitHub org is an org of one named by its login; it must not
  // pick up a real Kado org that happens to share the id.
  if (!scope.seeded) return undefined;
  const nests = (await coordinator.kadoOrgs.connections(scope.id)).filter(
    (c) =>
      c.provider === "contextnest" &&
      c.status !== "revoked" &&
      c.capabilities.includes("memory"),
  );
  // A working nest wins over a failed or pending one on another label.
  const connection = nests.find((c) => c.status === "active") ?? nests[0];
  return connection ? { kadoOrg: scope.id, connection } : undefined;
};

/** The directory over a coordinator's Kado orgs, settings and repositories. */
export const coordinatorNestDirectory = (
  coordinator: Pick<
    Coordinator,
    "kadoOrgFor" | "kadoOrgs" | "getOrgSettings" | "getRepository"
  >,
): NestDirectory => ({
  target: async (owner) =>
    nestOf(coordinator, await coordinator.kadoOrgFor({ githubOwner: owner })),
  targetById: async (id) =>
    nestOf(coordinator, await coordinator.kadoOrgFor({ id })),
  selectors: async (owner, repository) => {
    // Settings of the Kado org the GitHub owner belongs to, and none for an
    // unclaimed owner, whose login may be another org's id.
    const scope = await coordinator.kadoOrgFor({ githubOwner: owner });
    if (!scope.seeded) return {};
    const org = (await coordinator.getOrgSettings(owner, scope)).memorySelector;
    const repo = repository
      ? (await coordinator.getRepository(`${owner}/${repository}`))?.settings
          .memorySelector
      : undefined;
    return { ...(org ? { org } : {}), ...(repo ? { repository: repo } : {}) };
  },
  mark: (target, result) =>
    coordinator.kadoOrgs.markConnection(
      target.kadoOrg,
      "contextnest",
      target.connection.accountId,
      result,
    ),
});

/** The nest provider as a deployment registers it: reads only. */
export const contextNestRegistration = (
  nest: ContextNest,
): MemoryProviderRegistration => ({
  name: CONTEXTNEST_PROVIDER,
  capabilities: { retrieve: true, write: false, delete: false },
  provider: new ContextNestMemory(nest),
});

/**
 * Which provider a GitHub owner's notes come from: the setting of the Kado
 * org the owner belongs to. An unclaimed owner is on DynamoDB; its login is
 * never looked up as a Kado org id, so it can't take another org's setting.
 */
export const memoryProviderOf =
  (coordinator: Pick<Coordinator, "kadoOrgFor" | "getOrgSettings">) =>
  async (owner: string): Promise<string | undefined> => {
    const scope = await coordinator.kadoOrgFor({ githubOwner: owner });
    if (!scope.seeded) return undefined;
    return (await coordinator.getOrgSettings(owner, scope)).memoryProvider;
  };
