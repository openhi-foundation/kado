/* eslint-disable import/no-unresolved -- the lint resolver misses the MCP SDK's subpath exports; tsc and bun resolve them */
import { createHash, randomUUID } from "node:crypto";
import {
  describeHits,
  fenceUntrusted,
  MAX_NOTE_TEXT,
  NestUrl,
  NoteKind,
  NoteSource,
  scanOutbound,
  type AddNoteRequest,
  type Connection,
  type OrgNote,
} from "@kado/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { Coordinator } from "./coordinator";
import { CoordinatorError } from "./errors";
import { newId, sha256 as hashOf } from "./ids";
import { inCloud, pinnedFetch, vetMcpUrl } from "./mcp-connector";
import type {
  Compaction,
  MemberCheck,
  MemoryView,
  Proposal,
  Published,
} from "./memory";
import {
  MEMORY_BYTES,
  curatedOrder,
  linkSupersedes,
  standing,
  stillHere,
} from "./memory";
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
 * A ContextNest nest as a memory provider: read-only until its connection
 * carries the `memory-write` capability, then also read and write in Kado's
 * own folder. A nest is an MCP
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
const NEST_TOOLS = new Set([
  "context_init",
  "context_resolve",
  "context_write",
  "context_delete",
]);

/**
 * The connection capability that turns writes on. A nest is read-only until
 * an admin connects it with this, and its key can write.
 */
export const WRITE_CAPABILITY = "memory-write";

/**
 * Kado's folder in a nest: every document it writes has an id here, and
 * nothing outside it is ever written or deleted. Documents a person put in it
 * that Kado didn't write are left alone too.
 */
export const KADO_FOLDER = "kado";

/** The tag on every document Kado writes, to read them back by. */
export const KADO_TAG = "kado";

/** The selector that reads Kado's own documents, published or not. */
const KADO_SELECTOR = `#${KADO_TAG}`;

/**
 * A document id inside Kado's folder: one plain segment, never `.` or `..`
 * or anything containing `..`, so no path can climb out of the folder.
 */
const KADO_ID = /^kado\/(?!\.)[\w-][\w.-]{0,119}$/;

const inKadoFolder = (id: string): boolean =>
  KADO_ID.test(id) && !id.includes("..");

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
  /** Create or replace one document in Kado's folder; refuses any other id. */
  write(doc: NestWrite): Promise<void>;
  /** Delete one document in Kado's folder; refuses any other id. */
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

/** A document Kado writes into its folder. */
export interface NestWrite {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  /** Published documents are read by every run; drafts wait for an operator. */
  readonly published: boolean;
}

/**
 * What Kado wrote into a nest's folder, kept in the coordinator's own store:
 * each document id with the checksum of the text Kado wrote. A document in
 * `kado/` is Kado's only when it's recorded here and still reads back the same.
 * A tag or a format in the nest decides nothing: a person can imitate both.
 */
export interface NestLedger {
  /** The recorded document ids of one nest, each with its checksum. */
  list(kadoOrg: string, account: string): Promise<ReadonlyMap<string, string>>;
  /** Record (or replace) what Kado wrote under an id. */
  record(
    kadoOrg: string,
    account: string,
    id: string,
    checksum: string,
  ): Promise<void>;
  /** Forget an id: Kado deleted it. */
  drop(kadoOrg: string, account: string, id: string): Promise<void>;
  /**
   * Forget everything recorded for one nest. Only an explicit purge calls it:
   * disconnecting a nest keeps the record, so its Kado notes are still
   * Kado's when the nest is connected again.
   */
  clear(kadoOrg: string, account: string): Promise<void>;
}

/** A ledger in memory, for specs and installations without a table. */
export class MemoryNestLedger implements NestLedger {
  private readonly entries = new Map<string, Map<string, string>>();

  private of(kadoOrg: string, account: string) {
    const k = `${kadoOrg.toLowerCase()}/${account.toLowerCase()}`;
    let map = this.entries.get(k);
    if (!map) {
      map = new Map<string, string>();
      this.entries.set(k, map);
    }
    return map;
  }
  public async list(kadoOrg: string, account: string) {
    return new Map(this.of(kadoOrg, account));
  }
  public async record(
    kadoOrg: string,
    account: string,
    id: string,
    checksum: string,
  ) {
    this.of(kadoOrg, account).set(id, checksum);
  }
  public async drop(kadoOrg: string, account: string, id: string) {
    this.of(kadoOrg, account).delete(id);
  }
  public async clear(kadoOrg: string, account: string) {
    this.of(kadoOrg, account).clear();
  }
}

/** The checksum of a document's text as Kado records and compares it. */
export const ledgerChecksum = (content: string): string =>
  createHash("sha256").update(content.trim()).digest("hex");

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

/**
 * One path segment of a secret name. Lowercased like the key ids, and every
 * byte outside Secrets Manager's safe set (`a-z 0-9 _ . @ -`) becomes `=XX`,
 * `/` and `=` included, so two accounts never share a name.
 */
const secretSegment = (value: string): string =>
  [...Buffer.from(value.toLowerCase())]
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[a-z0-9_.@-]/.test(c) ? c : `=${b.toString(16).padStart(2, "0")}`;
    })
    .join("");

/**
 * The per-org secret holding one connection's keys:
 * `kado/connections/<org>/<provider>/<account>`. The provider is read from the
 * account's namespace (`openhi:`, `mcp:`, any case); a bare label is a
 * ContextNest nest. The `connections` segment comes first so no org name can
 * land under `kado/secrets/*`, the QA logins' path.
 */
export const connectionSecretName = (
  kadoOrg: string,
  account: string,
): string => {
  const [, provider, label] = /^(openhi|mcp):(.*)$/i.exec(account) ?? [
    "",
    "contextnest",
    account,
  ];
  return `kado/connections/${secretSegment(kadoOrg)}/${provider.toLowerCase()}/${secretSegment(label)}`;
};

/**
 * Keys as `kado org connect contextnest` stores them. A connection's own
 * per-org secret is read first (a JSON map of key ids, or none when it
 * doesn't exist); only when it has no key does the read fall back to the
 * shared map. A lookup only ever reads its own org's secret.
 */
export const nestKeysFrom = (
  read: (fresh: boolean) => Promise<Record<string, string>>,
  readConnection?: (
    secretName: string,
    fresh: boolean,
  ) => Promise<Record<string, string> | undefined>,
): NestKeys => ({
  get: async (kadoOrg, account, url, fresh = false) => {
    const id = nestKeyId(kadoOrg, account, url);
    const own = async (f: boolean) =>
      (await readConnection?.(connectionSecretName(kadoOrg, account), f))?.[id];
    const shared = async (f: boolean) => (await read(f))[id];
    // A key missing from a cached map may have been stored since.
    return (
      (await own(fresh)) ??
      (await shared(fresh)) ??
      (fresh ? undefined : ((await own(true)) ?? (await shared(true))))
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
        ? (asText((p as { text?: unknown }).text) ?? "")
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

/** A nest's answer as JSON: a list of documents, or an object holding one. */
const NestReply = z.json();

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
      data = NestReply.parse(JSON.parse(text));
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
 * oversized reply is never buffered whole. Redirects are refused.
 */
export const cappedFetch = async (
  input: string | URL,
  init?: RequestInit,
  inner: typeof fetch = fetch,
): Promise<Response> => {
  // Never followed: a redirect could carry the key to another host.
  const response = await inner(input, { ...init, redirect: "error" });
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

/** The fetch a nest connection uses: pinned to the vetted addresses (when there are any), capped, redirects refused. */
export const nestFetch = (addresses: ReadonlyArray<string>): typeof fetch =>
  ((input, init) =>
    cappedFetch(
      input as string | URL,
      init,
      addresses.length ? pinnedFetch(addresses) : fetch,
    )) as typeof fetch;

/** The MCP SDK over streamable HTTP, with the key as a bearer token. */
export const mcpConnector: NestConnector = async (url, key, options = {}) => {
  const { signal, sessionId } = options;
  // Vetted now, and the connection goes only to the addresses it resolved
  // to, so a name that later points inside (DNS rebinding) is never reached.
  const vetted = await vetMcpUrl(url).catch((error: unknown) => {
    throw new NestError(
      "unreachable",
      error instanceof Error ? error.message : "that URL isn't allowed",
    );
  });
  // vetMcpUrl returns no addresses only for an IP-literal host (nothing to
  // rebind) or a plain-http local URL, which it refuses in the cloud. A name
  // always comes back with the addresses to pin.
  const client = new Client({ name: "kado", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(vetted.url, {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    fetch: nestFetch(vetted.addresses),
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
    write: async (doc) => {
      if (!inKadoFolder(doc.id)) {
        throw new Error(
          `Kado doesn't write ${doc.id}: it isn't in ${KADO_FOLDER}/`,
        );
      }
      textOf(
        await call("context_write", {
          id: doc.id,
          title: doc.title,
          content: doc.content,
          tags: [KADO_TAG],
          status: doc.published ? "published" : "draft",
        }),
      );
    },
    remove: async (id) => {
      if (!inKadoFolder(id)) {
        throw new Error(
          `Kado doesn't delete ${id}: it isn't in ${KADO_FOLDER}/`,
        );
      }
      textOf(await call("context_delete", { id }));
    },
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
  /** Ids of documents Kado wrote and that still read back as it wrote them. */
  readonly ours: ReadonlySet<string>;
}

export class ContextNest {
  public constructor(
    private readonly directory: NestDirectory,
    private readonly keys: NestKeys,
    private readonly connector: NestConnector = mcpConnector,
    private readonly ledger: NestLedger = new MemoryNestLedger(),
  ) {}

  /** The ids in these nodes that Kado's ledger vouches for. */
  private async vouched(
    target: NestTarget,
    nodes: ReadonlyArray<NestNode>,
  ): Promise<Set<string>> {
    const recorded = await this.ledger.list(
      target.kadoOrg,
      target.connection.accountId,
    );
    return new Set(
      nodes
        .filter(
          (n) =>
            inKadoFolder(n.id) &&
            recorded.get(n.id) === ledgerChecksum(n.content),
        )
        .map((n) => n.id),
    );
  }

  private async open(
    target: NestTarget,
    fresh: boolean,
    call?: NestCall,
  ): Promise<{ session: NestSession; key: string }> {
    const { connection } = target;
    const url = connection.url;
    if (!url) throw new NestError("missing", "no nest URL is set");
    // Checked again on use: a record from before a rule was added.
    if (
      !NestUrl.safeParse(url).success ||
      (inCloud() && !/^https:/i.test(url))
    ) {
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
   * Run work on one open session of the target's nest, under one deadline.
   * A failure marks the connection and is thrown as `MemoryUnavailable`; a
   * success clears an earlier error.
   */
  private async within<T>(
    target: NestTarget,
    kind: "read" | "write",
    work: (session: NestSession) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      // One deadline for the whole call, whatever it retries.
      const call = {
        signal: AbortSignal.timeout(READ_DEADLINE_MS),
        sessionId: `kado-${kind}-${randomUUID()}`,
      };
      const { session } = await this.open(target, false, call);
      try {
        result = await work(session);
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
    return result;
  }

  private async targetOf(owner: string): Promise<NestTarget> {
    const target = await this.directory.target(owner);
    if (!target) {
      throw new MemoryUnavailable(
        CONTEXTNEST_PROVIDER,
        "no ContextNest nest is connected for this organization",
      );
    }
    return target;
  }

  /** Whether the owner's nest is connected to take Kado's writes. */
  public async writable(owner: string): Promise<boolean> {
    const target = await this.directory.target(owner);
    return Boolean(target?.connection.capabilities.includes(WRITE_CAPABILITY));
  }

  /**
   * The org's documents, then the repository's, each once. `owner` is the
   * GitHub owner a run belongs to, never a bare Kado org id: an unclaimed
   * owner whose login matches another org's id reads nothing of it. A nest
   * connected for writes also reads Kado's own folder, drafts included.
   */
  public async read(owner: string, repository: string): Promise<NestRead> {
    const target = await this.targetOf(owner);
    const chosen = await this.directory.selectors(owner, repository);
    const selectors = [
      chosen.org ?? DEFAULT_SELECTOR,
      chosen.repository,
      target.connection.capabilities.includes(WRITE_CAPABILITY)
        ? KADO_SELECTOR
        : undefined,
    ]
      .filter((s): s is string => Boolean(s))
      .filter((s, i, all) => all.indexOf(s) === i);
    const nodes = await this.within(target, "read", async (session) => {
      const found = new Map<string, NestNode>();
      for (const selector of selectors) {
        for (const node of await session.resolve(selector)) {
          if (!found.has(node.id)) found.set(node.id, node);
        }
      }
      return found;
    });
    const list = [...nodes.values()];
    return { nodes: list, ours: await this.vouched(target, list) };
  }

  /**
   * Every document in Kado's folder, whatever its status or tags: those the
   * ledger vouches for as Kado's, and the ids of the rest.
   */
  public async readKado(
    owner: string,
  ): Promise<{ nodes: Array<NestNode>; ours: ReadonlySet<string> }> {
    const target = await this.targetOf(owner);
    const nodes = await this.within(target, "read", async (session) =>
      (await session.resolve(KADO_SELECTOR)).filter((n) => inKadoFolder(n.id)),
    );
    return { nodes, ours: await this.vouched(target, nodes) };
  }

  /**
   * Write one document into Kado's folder. Everything written is scanned for
   * secrets and decoys first, and nothing is sent to the nest if it carries
   * one. The nest key stays here, in the coordinator.
   */
  public async write(owner: string, doc: NestWrite): Promise<void> {
    if (!inKadoFolder(doc.id)) {
      throw new CoordinatorError(
        "bad_request",
        `Kado writes only in ${KADO_FOLDER}/ of a nest, not ${doc.id}`,
      );
    }
    const hits = scanOutbound(`${doc.id}\n${doc.title}\n${doc.content}`, {
      where: "prose",
    });
    if (hits.length) {
      throw new CoordinatorError(
        "bad_request",
        `not written to the nest: the note contains ${describeHits(hits)}`,
      );
    }
    const target = await this.targetOf(owner);
    if (!target.connection.capabilities.includes(WRITE_CAPABILITY)) {
      throw new MemoryUnsupported(CONTEXTNEST_PROVIDER, "write");
    }
    const { kadoOrg } = target;
    const account = target.connection.accountId;
    const before = (await this.ledger.list(kadoOrg, account)).get(doc.id);
    if (before === undefined) {
      // A first write must not land on a document a person already put at
      // this id, tagged or not. If the probe fails, nothing is written.
      const taken = await this.within(target, "read", async (session) => {
        if (
          (await session.resolve(`contextnest://${doc.id}`)).some(
            (n) => n.id === doc.id,
          )
        ) {
          return true;
        }
        // An empty answer proves nothing if the nest doesn't understand the
        // selector, so check the listings too, and that the selector finds a
        // document known to exist. Otherwise the id isn't trusted as free.
        const known = [
          ...(await session.resolve("status:published")),
          ...(await session.resolve(KADO_SELECTOR)),
        ];
        if (known.some((n) => n.id === doc.id)) return true;
        const sample = known[0];
        if (
          sample &&
          !(await session.resolve(`contextnest://${sample.id}`)).some(
            (n) => n.id === sample.id,
          )
        ) {
          throw new CoordinatorError(
            "conflict",
            `the nest doesn't answer an id lookup, so Kado can't tell that ${doc.id} is free and doesn't write it`,
          );
        }
        return false;
      });
      if (taken) {
        throw new CoordinatorError(
          "conflict",
          `${doc.id} already exists in the nest and Kado didn't write it, so it isn't overwritten`,
        );
      }
    }
    // Recorded first, so a write that reached the nest is never left unowned.
    await this.ledger.record(
      kadoOrg,
      account,
      doc.id,
      ledgerChecksum(doc.content),
    );
    try {
      await this.within(target, "write", (session) => session.write(doc));
    } catch (error) {
      if (before === undefined) {
        await this.ledger.drop(kadoOrg, account, doc.id).catch(() => undefined);
      } else {
        await this.ledger
          .record(kadoOrg, account, doc.id, before)
          .catch(() => undefined);
      }
      throw error;
    }
  }

  /** Delete one document of Kado's folder. */
  public async delete(owner: string, id: string): Promise<void> {
    if (!inKadoFolder(id)) {
      throw new CoordinatorError(
        "bad_request",
        `Kado deletes only in ${KADO_FOLDER}/ of a nest, not ${id}`,
      );
    }
    const target = await this.targetOf(owner);
    if (!target.connection.capabilities.includes(WRITE_CAPABILITY)) {
      throw new MemoryUnsupported(CONTEXTNEST_PROVIDER, "delete");
    }
    const account = target.connection.accountId;
    // Only a document Kado recorded writing is ever deleted.
    if (!(await this.ledger.list(target.kadoOrg, account)).has(id)) {
      throw new CoordinatorError(
        "bad_request",
        `Kado didn't write ${id}, so it doesn't delete it`,
      );
    }
    await this.within(target, "write", (session) => session.remove(id));
    await this.ledger.drop(target.kadoOrg, account, id);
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

/* ------------------------------------------------------------------------ */
/* Kado's own notes in the nest                                              */
/* ------------------------------------------------------------------------ */

const shortHash = (value: string) => hashOf(value.toLowerCase()).slice(0, 20);

const sameText = (a?: string, b?: string) =>
  (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

const idOf = (note: Pick<OrgNote, "id">) => `${KADO_FOLDER}/${note.id}`;

const NOTE_FIELDS = [
  "id",
  "kind",
  "subject",
  "repository",
  "source",
  "status",
  "by",
  "said",
  "supersedes",
  "run",
  "link",
  "createdAt",
  "lastSeenAt",
] as const;

/** A note as the document Kado writes: one JSON value per line, then the text. */
export const kadoDocument = (note: OrgNote): string =>
  [
    "---",
    "kado: 1",
    ...NOTE_FIELDS.flatMap((f) =>
      note[f] === undefined ? [] : [`${f}: ${JSON.stringify(note[f])}`],
    ),
    "---",
    note.text,
  ].join("\n");

/**
 * Kado's note in a document of its folder, or undefined when Kado didn't
 * write it (a person's document there is theirs, and left alone).
 */
export const parseKadoNote = (
  owner: string,
  node: NestNode,
): OrgNote | undefined => {
  if (!inKadoFolder(node.id)) return undefined;
  const m = /^---\r?\nkado: 1\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(
    node.content,
  );
  if (!m) return undefined;
  const fields: Record<string, unknown> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const at = line.indexOf(": ");
    if (at < 1) return undefined;
    try {
      fields[line.slice(0, at)] = JSON.parse(line.slice(at + 2));
    } catch {
      return undefined;
    }
  }
  const kind = NoteKind.safeParse(fields.kind);
  const source = NoteSource.safeParse(fields.source);
  const status = fields.status;
  if (
    !kind.success ||
    !source.success ||
    (status !== "active" && status !== "proposed") ||
    typeof fields.id !== "string" ||
    idOf({ id: fields.id }) !== node.id ||
    typeof fields.subject !== "string" ||
    typeof fields.createdAt !== "string"
  ) {
    return undefined;
  }
  const text = (key: string) =>
    typeof fields[key] === "string" ? (fields[key] as string) : undefined;
  const optional = (
    key: "repository" | "by" | "said" | "supersedes" | "run" | "link",
  ) => (text(key) === undefined ? {} : { [key]: text(key) });
  return {
    id: fields.id,
    owner,
    kind: kind.data,
    subject: fields.subject,
    ...optional("repository"),
    text: m[2],
    source: source.data,
    status,
    ...optional("by"),
    ...optional("said"),
    ...optional("supersedes"),
    ...optional("run"),
    count: 1,
    ...optional("link"),
    createdAt: fields.createdAt,
    lastSeenAt: text("lastSeenAt") ?? fields.createdAt,
  };
};

/** One of Kado's notes with the document it came from. */
interface KadoEntry {
  readonly note: OrgNote;
  readonly node: NestNode;
}

/** What a read of the nest found, split by who wrote it. */
interface Loaded {
  /** Documents people wrote: never modified, and they come first. */
  readonly human: ReadonlyArray<NestNode>;
  readonly kado: ReadonlyArray<KadoEntry>;
  /** Documents in Kado's folder that Kado didn't write. */
  readonly foreign: ReadonlySet<string>;
}

const GITHUB_MENTION = (login: string) =>
  new RegExp(
    `(^|[^\\w-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
    "i",
  );

/**
 * An organization's notes in its nest. Documents people wrote are read and
 * never changed. When the connection carries the `memory-write` capability,
 * Kado also writes its own notes in the nest's `kado/` folder: published
 * statements from the Lead or PM and operator notes become active documents,
 * and worker proposals are drafts until an operator accepts them. Learned
 * notes and digests don't exist for such an organization, and a person's
 * note outranks Kado's on the same subject.
 */
export class ContextNestMemory implements OrgMemoryProvider {
  public constructor(
    private readonly nest: ContextNest,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Kado's notes and everyone else's, from one read. */
  private async load(owner: string, repository: string): Promise<Loaded> {
    const { nodes, ours } = await this.nest.read(owner, repository);
    const human: Array<NestNode> = [];
    const kado: Array<KadoEntry> = [];
    const foreign = new Set<string>();
    for (const node of nodes) {
      if (!ours.has(node.id)) {
        // Not vouched for by the ledger: a person's, whatever its tags or look.
        if (inKadoFolder(node.id)) foreign.add(node.id);
        human.push(node);
        continue;
      }
      const note = parseKadoNote(owner, node);
      if (note) {
        kado.push({ note, node });
      } else {
        foreign.add(node.id);
        human.push(node);
      }
    }
    return { human, kado, foreign };
  }

  /** Kado's notes only, whatever their status, for the writes. */
  private async loadKado(owner: string): Promise<Loaded> {
    const { nodes, ours } = await this.nest.readKado(owner);
    const kado: Array<KadoEntry> = [];
    const foreign = new Set<string>();
    for (const node of nodes) {
      const note = ours.has(node.id) ? parseKadoNote(owner, node) : undefined;
      if (note) kado.push({ note, node });
      else foreign.add(node.id);
    }
    return { human: [], kado, foreign };
  }

  private async requireWrite(owner: string, operation: string): Promise<void> {
    if (!(await this.nest.writable(owner))) {
      throw new MemoryUnsupported(CONTEXTNEST_PROVIDER, operation);
    }
  }

  /**
   * Notes that stand: Kado's active ones, minus decisions a newer one
   * replaced, minus anything a person's document of the same title covers,
   * minus people who left.
   */
  private async standingKado(
    owner: string,
    loaded: Loaded,
    repository: string | undefined,
    isMember?: MemberCheck,
  ): Promise<Array<KadoEntry>> {
    const titles = new Set(
      loaded.human.map((n) => (n.title ?? n.id).toLowerCase().trim()),
    );
    const byId = new Map(loaded.kado.map((e) => [e.note.id, e]));
    const seen = new Map<string, Promise<boolean>>();
    const member = (login: string) => {
      if (!isMember) return Promise.resolve(true);
      const k = login.toLowerCase();
      if (!seen.has(k)) {
        seen.set(
          k,
          isMember(owner, login).catch(() => false),
        );
      }
      return seen.get(k)!;
    };
    const kept: Array<OrgNote> = [];
    for (const note of standing(loaded.kado.map((e) => e.note))) {
      if (repository !== undefined && note.repository !== undefined) {
        if (!sameText(note.repository, repository)) continue;
      }
      if (titles.has(note.subject.toLowerCase().trim())) continue;
      if (!(await stillHere(note, member))) continue;
      kept.push(note);
    }
    return curatedOrder(kept).map((n) => byId.get(n.id)!);
  }

  private shown(owner: string, entry: KadoEntry): OrgNote {
    return { ...entry.note, text: fenced(owner, entry.note.text) };
  }

  public async list(owner: string): Promise<Array<OrgNote>> {
    const { human, kado } = await this.load(owner, "");
    return [
      ...human.map((n) => asNote(owner, n)),
      ...kado.map((e) => this.shown(owner, e)),
    ];
  }

  public async get(owner: string, id: string): Promise<OrgNote | undefined> {
    return (await this.list(owner)).find((n) => n.id === id.slice(0, 64));
  }

  public async view(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<MemoryView> {
    const loaded = await this.load(owner, repository);
    const own = await this.standingKado(owner, loaded, repository, isMember);
    return {
      // People's documents first: they outrank Kado's.
      curated: [
        ...loaded.human.map((n) => asNote(owner, n)),
        ...own.map((e) => this.shown(owner, e)),
      ],
      recent: [],
      older: [],
    };
  }

  /** Documents that fit the prompt bound, whole; the first may be cut. */
  public async renderSourced(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<RenderedMemory> {
    const loaded = await this.load(owner, repository);
    const own = await this.standingKado(owner, loaded, repository, isMember);
    const nodes: Array<NestNode> = [
      ...loaded.human,
      ...own.map((e): NestNode => ({
        ...e.node,
        title: e.note.subject,
        content: e.note.text,
      })),
    ];
    const writes = await this.nest.writable(owner);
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
      writes
        ? `Notes from ${owner}'s ContextNest nest. Kado's own notes are under ${KADO_FOLDER}/, after the people's; a person's note outranks Kado's.`
        : `Notes from ${owner}'s ContextNest nest, read-only. Kado doesn't add to them.`,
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

  public async render(
    owner: string,
    repository: string,
    isMember?: MemberCheck,
  ): Promise<string> {
    return (await this.renderSourced(owner, repository, isMember)).text;
  }

  public async lookup(
    owner: string,
    filter: { readonly repository?: string; readonly subject?: string },
    isMember?: MemberCheck,
  ): Promise<Array<{ id: string; line: string; repository?: string }>> {
    const loaded = await this.load(owner, filter.repository ?? "");
    const own = await this.standingKado(
      owner,
      loaded,
      filter.repository,
      isMember,
    );
    const subject = filter.subject?.toLowerCase();
    return [
      ...loaded.human.map((n) => ({
        id: n.id,
        title: n.title,
        content: n.content,
        repository: undefined as string | undefined,
      })),
      ...own.map((e) => ({
        id: e.note.id,
        title: e.note.subject,
        content: e.note.text,
        repository: e.note.repository,
      })),
    ]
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
        ...(filter.repository
          ? { repository: filter.repository }
          : n.repository
            ? { repository: n.repository }
            : {}),
      }));
  }

  /**
   * Write one note into Kado's folder, once. Never over a document Kado
   * didn't write; `ref` makes a repeat a no-op.
   */
  private async put(
    owner: string,
    note: OrgNote,
    loaded: Loaded,
    onlyNew: boolean,
  ): Promise<boolean> {
    const id = idOf(note);
    if (loaded.foreign.has(id)) {
      throw new CoordinatorError(
        "conflict",
        `${id} in the nest isn't Kado's, so it's left alone`,
      );
    }
    if (onlyNew && loaded.kado.some((e) => e.note.id === note.id)) {
      return false;
    }
    await this.nest.write(owner, {
      id,
      title: note.subject.replace(/\s+/g, " ").slice(0, 200),
      content: kadoDocument(note),
      published: note.status === "active",
    });
    return true;
  }

  private note(
    owner: string,
    id: string,
    source: OrgNote["source"],
    status: OrgNote["status"],
    input: {
      readonly kind: OrgNote["kind"];
      readonly subject: string;
      readonly text: string;
      readonly repository?: string;
      readonly by?: string;
      readonly said?: string;
      readonly supersedes?: string;
      readonly run?: string;
    },
    link?: string,
  ): OrgNote {
    const now = this.now().toISOString();
    return {
      id,
      owner,
      kind: input.kind,
      subject:
        input.kind === "person"
          ? input.subject.replace(/^@/, "")
          : input.subject,
      ...(input.repository ? { repository: input.repository } : {}),
      text: input.text,
      source,
      status,
      ...(input.by ? { by: input.by.replace(/^@/, "") } : {}),
      ...(input.said ? { said: input.said } : {}),
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      ...(input.run ? { run: input.run } : {}),
      count: 1,
      ...(link ? { link } : {}),
      createdAt: now,
      lastSeenAt: now,
    };
  }

  /** An operator's note, active at once. */
  public async add(owner: string, input: AddNoteRequest): Promise<OrgNote> {
    await this.requireWrite(owner, "add");
    const loaded = await this.loadKado(owner);
    const note = linkSupersedes(
      loaded.kado.map((e) => e.note),
      this.note(owner, newId("not"), "operator", "active", input),
    );
    await this.put(owner, note, loaded, true);
    return this.shown(owner, { note, node: undefined as never });
  }

  /** A worker's proposal: a draft in the nest until an operator accepts it. */
  public async propose(
    owner: string,
    repository: string | undefined,
    proposal: Proposal,
    ref: string,
  ): Promise<boolean> {
    await this.requireWrite(owner, "propose");
    const loaded = await this.loadKado(owner);
    const note = this.note(
      owner,
      `agt_${shortHash(ref)}`,
      "agent",
      "proposed",
      { ...proposal, ...(repository ? { repository } : {}) },
      ref,
    );
    return this.put(owner, note, loaded, true);
  }

  /** The Lead's or PM's own statement, active at once; a newer decision replaces an older. */
  public async publish(
    owner: string,
    repository: string | undefined,
    note: Published,
    ref: string,
  ): Promise<boolean> {
    await this.requireWrite(owner, "publish");
    const loaded = await this.loadKado(owner);
    const written = linkSupersedes(
      loaded.kado.map((e) => e.note),
      this.note(
        owner,
        `kdo_${shortHash(ref)}`,
        "kado",
        "active",
        { ...note, ...(repository ? { repository } : {}) },
        ref,
      ),
    );
    return this.put(owner, written, loaded, true);
  }

  /** What QA learned about testing here, active at once. */
  public async addTesting(
    owner: string,
    learned: {
      readonly subject: string;
      readonly text: string;
      readonly repository?: string;
    },
    ref: string,
  ): Promise<boolean> {
    await this.requireWrite(owner, "addTesting");
    const loaded = await this.loadKado(owner);
    const note = this.note(
      owner,
      `tst_${shortHash(ref)}`,
      "agent",
      "active",
      {
        kind: "testing",
        subject: learned.subject.slice(0, 200),
        text: learned.text.slice(0, MAX_NOTE_TEXT),
        ...(learned.repository ? { repository: learned.repository } : {}),
      },
      ref,
    );
    return this.put(owner, note, loaded, true);
  }

  private async find(
    owner: string,
    id: string,
    status?: OrgNote["status"],
  ): Promise<{ loaded: Loaded; entry: KadoEntry }> {
    const loaded = await this.loadKado(owner);
    const entry = loaded.kado.find(
      (e) => e.note.id === id && (!status || e.note.status === status),
    );
    // Only Kado's own notes are found: a person's document is never touched.
    if (!entry) {
      throw new CoordinatorError(
        "not_found",
        status === "proposed" ? `no proposal ${id}` : `no note ${id}`,
      );
    }
    return { loaded, entry };
  }

  /** An operator accepts a proposal: the draft is published. */
  public async accept(owner: string, id: string): Promise<OrgNote> {
    await this.requireWrite(owner, "accept");
    const { loaded, entry } = await this.find(owner, id, "proposed");
    const accepted = linkSupersedes(
      loaded.kado.map((e) => e.note),
      { ...entry.note, status: "active" },
    );
    await this.put(owner, accepted, loaded, false);
    return this.shown(owner, { note: accepted, node: entry.node });
  }

  /** Turn down a proposal: its draft is deleted. */
  public async reject(owner: string, id: string): Promise<void> {
    await this.requireWrite(owner, "reject");
    const { entry } = await this.find(owner, id, "proposed");
    await this.nest.delete(owner, entry.node.id);
  }

  public async remove(owner: string, id: string): Promise<void> {
    await this.requireWrite(owner, "remove");
    const { entry } = await this.find(owner, id);
    await this.nest.delete(owner, entry.node.id);
  }

  /**
   * Everything of Kado's about one person: their notes and any note naming
   * them, in Kado's folder. People's documents in the nest are theirs to
   * forget; Kado doesn't touch them.
   */
  public async forget(owner: string, login: string): Promise<number> {
    await this.requireWrite(owner, "forget");
    const { kado } = await this.loadKado(owner);
    const mention = GITHUB_MENTION(login);
    let removed = 0;
    for (const { note, node } of kado) {
      const about =
        (note.kind === "person" && sameText(note.subject, login)) ||
        sameText(note.by, login) ||
        mention.test(note.text);
      if (!about) continue;
      await this.nest.delete(owner, node.id);
      removed++;
    }
    return removed;
  }

  /** A nest holds no goals, constraints or decisions in Kado's shape. */
  public statements(
    _owner: string,
    _repository?: string,
  ): Promise<Array<StatementResources>> {
    return Promise.resolve([]);
  }
  /** Learned notes and digests don't exist for an organization on a nest. */
  public learn(
    _owner: string,
    _fact: LearnedFact & { readonly ref: string; readonly link?: string },
  ): Promise<boolean> {
    return unsupported("learn");
  }
  public unlearn(): Promise<void> {
    return unsupported("unlearn");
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

/**
 * The nest provider as a deployment registers it. Writes and deletes are
 * allowed here and decided per connection: one without the `memory-write`
 * capability refuses them as unsupported, as a read-only nest always did.
 */
export const contextNestRegistration = (
  nest: ContextNest,
): MemoryProviderRegistration => ({
  name: CONTEXTNEST_PROVIDER,
  capabilities: { retrieve: true, write: true, delete: true },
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
