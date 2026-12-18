import { createHash } from "node:crypto";
import {
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { describeHits, scanOutbound, type Connection } from "@kado/protocol";
import {
  assembleBundle,
  emptyBundle,
  hasErrors,
  validateBundle,
  type Bundle,
  type Ontology,
} from "@openhi/ours";
import { Refused } from "./assistant/assistant";
import { type NestKeys } from "./contextnest";
import {
  mcpKeyAccount,
  pinnedFetch,
  vetMcpUrl,
  type HostLookup,
} from "./mcp-connector";
import { KADO_BASE } from "./ohir";
import { TABLE_KEYS, TableKey } from "./table";

/*
 * Opt-in sync of an organization's durable OHIR records to an OpenHI API,
 * hosted (https://api.openhi.org) or the customer's own. Records go through
 * an outbox, never the hot path: enqueueing is a write to the outbox, and a
 * drain sends what's due. Each record is scanned for secrets and decoys
 * before it's queued and again before it's sent, is sent with an idempotency
 * key (its identity and content digest), is retried with backoff when the
 * API is down, and lands in the dead-letter state when it can't be sent.
 * Locks, sessions and guard counts aren't OHIR records and never come here.
 */

/** The OHIR resource types Kado syncs; everything else stays local. */
export const SYNCED_RESOURCE_TYPES = [
  "Organization",
  "Person",
  "Group",
  "Role",
  "Responsibility",
  "Decision",
  "Goal",
  "Project",
  "WorkItem",
  "Task",
  "WorkflowRun",
  "Provenance",
  "AuditEvent",
  "ChargeItem",
] as const;
export type SyncedResourceType = (typeof SYNCED_RESOURCE_TYPES)[number];

export const isSyncedType = (type: unknown): type is SyncedResourceType =>
  SYNCED_RESOURCE_TYPES.includes(type as SyncedResourceType);

/** The most attempts at one record before it's dead-lettered. */
export const MAX_SYNC_ATTEMPTS = 6;
/** The first retry's wait; each later one doubles, up to the cap. */
export const SYNC_BACKOFF_MS = 30_000;
export const SYNC_BACKOFF_CAP_MS = 6 * 3_600_000;
/** The longest wait for one send. */
export const SYNC_TIMEOUT_MS = 10_000;
/** How long a finished entry is kept, by how it finished, so the outbox is bounded. */
export const OUTBOX_RETENTION_DAYS = {
  sent: 7,
  superseded: 7,
  dead: 30,
} as const;
/** How many times an enqueue re-reads after losing a race for a version number. */
const ENQUEUE_RACES = 8;

/** When a finished entry expires, in epoch seconds; none while it's pending. */
export const outboxExpiry = (
  status: OutboxStatus,
  nowIso: string,
): number | undefined =>
  status === "pending"
    ? undefined
    : Math.floor(Date.parse(nowIso) / 1000) +
      OUTBOX_RETENTION_DAYS[status] * 86_400;

/**
 * The account an OpenHI API key is kept under in the shared key store: the
 * label with an `openhi:` namespace, so it never reads, replaces or prunes
 * an MCP connector's or a ContextNest nest's key of the same label.
 */
export const openhiKeyAccount = (account: string): string =>
  `openhi:${account}`;

/** The account a connection's key is kept under in the shared key store. */
export const keyAccountOf = (provider: string, account: string): string =>
  provider === "mcp"
    ? mcpKeyAccount(account)
    : provider === "openhi"
      ? openhiKeyAccount(account)
      : account;

/** A resource as it's queued: any OHIR resource with its type and id. */
export interface SyncResource {
  readonly resourceType: string;
  readonly id: string;
  readonly [key: string]: unknown;
}

export type OutboxStatus = "pending" | "sent" | "dead" | "superseded";

export interface OutboxEntry {
  /** `<kado org>/<type>/<id>#<seq>`: one entry per version of a record. */
  readonly key: string;
  /** The version's place in its record's history, from 1. */
  readonly seq: number;
  /** A digest of the body: a version that equals the latest is a duplicate. */
  readonly digest: string;
  readonly kadoOrg: string;
  readonly resourceType: SyncedResourceType;
  readonly resourceId: string;
  /** The resource as JSON, exactly as it's sent. */
  body: string;
  status: OutboxStatus;
  attempts: number;
  /** ISO time the next attempt is due. */
  nextAttemptAt: string;
  /** Why it's dead or was last retried. Never a secret's value. */
  lastError?: string;
  sentAt?: string;
  /** Epoch seconds the table drops it at (TTL); set once it's finished. */
  expiresAt?: number;
}

/** Where the outbox is kept. DynamoDB in the coordinator; a map in specs. */
export interface OutboxStore {
  /** Writes the entry unless one with its key exists; whether it was new. */
  putIfAbsent(entry: OutboxEntry): Promise<boolean>;
  /**
   * Writes the entry only if the stored one is still pending with
   * `expectedAttempts` attempts; otherwise another drain or a newer version
   * settled it first and this is a no-op.
   */
  update(entry: OutboxEntry, expectedAttempts: number): Promise<void>;
  /** The record's newest version in any status, or undefined. */
  latest(
    kadoOrg: string,
    resourceType: string,
    resourceId: string,
  ): Promise<OutboxEntry | undefined>;
  /** Marks the record's pending versions older than `seq` superseded. */
  supersedeBefore(
    kadoOrg: string,
    resourceType: string,
    resourceId: string,
    seq: number,
    nowIso: string,
  ): Promise<void>;
  /** Pending entries due at `now`, oldest first. */
  due(kadoOrg: string, now: string, limit: number): Promise<Array<OutboxEntry>>;
}

export class MemoryOutboxStore implements OutboxStore {
  readonly entries = new Map<string, OutboxEntry>();
  async putIfAbsent(entry: OutboxEntry) {
    if (this.entries.has(entry.key)) return false;
    this.entries.set(entry.key, { ...entry });
    return true;
  }
  async update(entry: OutboxEntry, expectedAttempts: number) {
    const stored = this.entries.get(entry.key);
    if (
      stored &&
      (stored.status !== "pending" || stored.attempts !== expectedAttempts)
    ) {
      return;
    }
    this.entries.set(entry.key, { ...entry });
  }
  async latest(kadoOrg: string, resourceType: string, resourceId: string) {
    let best: OutboxEntry | undefined;
    for (const e of this.entries.values()) {
      if (
        e.kadoOrg === kadoOrg &&
        e.resourceType === resourceType &&
        e.resourceId === resourceId &&
        (!best || e.seq > best.seq)
      ) {
        best = e;
      }
    }
    return best && { ...best };
  }
  async supersedeBefore(
    kadoOrg: string,
    resourceType: string,
    resourceId: string,
    seq: number,
    nowIso: string,
  ) {
    for (const e of this.entries.values()) {
      if (
        e.kadoOrg === kadoOrg &&
        e.resourceType === resourceType &&
        e.resourceId === resourceId &&
        e.status === "pending" &&
        e.seq < seq
      ) {
        e.status = "superseded";
        e.expiresAt = outboxExpiry("superseded", nowIso);
      }
    }
  }
  async due(kadoOrg: string, now: string, limit: number) {
    return [...this.entries.values()]
      .filter(
        (e) =>
          e.kadoOrg === kadoOrg &&
          e.status === "pending" &&
          e.nextAttemptAt <= now,
      )
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
}

const OUTBOX_TYPE = "openhi_outbox";
const orgPk = (kadoOrg: string) => `OPENHI_OUTBOX#${kadoOrg}`;
const recordPrefix = (type: string, id: string) => `${type}#${id}#`;
const versionSk = (type: string, id: string, seq: number) =>
  `${recordPrefix(type, id)}${String(seq).padStart(12, "0")}`;
/** Pending entries only, so the index is the work still to do. */
const dueIndex = (kadoOrg: string) => `OPENHI_DUE#${kadoOrg}`;

const toItem = (e: OutboxEntry): Record<string, unknown> => ({
  pk: orgPk(e.kadoOrg),
  sk: versionSk(e.resourceType, e.resourceId, e.seq),
  type: OUTBOX_TYPE,
  ...e,
  ...(e.status === "pending"
    ? {
        gsi1pk: dueIndex(e.kadoOrg),
        gsi1sk: `${e.nextAttemptAt}#${e.key}`,
      }
    : {}),
  ...(e.expiresAt ? { [TABLE_KEYS.ttl]: e.expiresAt } : {}),
});

const fromItem = (item: Record<string, unknown>): OutboxEntry => {
  const {
    pk: _pk,
    sk: _sk,
    type: _type,
    gsi1pk: _g1,
    gsi1sk: _g2,
    [TABLE_KEYS.ttl]: _ttl,
    ...rest
  } = item;
  return rest as unknown as OutboxEntry;
};

/** The outbox in the coordinator's table: one item per version of a record. */
export class DynamoOutboxStore implements OutboxStore {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async putIfAbsent(entry: OutboxEntry): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: toItem(entry),
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (
        (error as { name?: string }).name === "ConditionalCheckFailedException"
      ) {
        return false;
      }
      throw error;
    }
  }

  async update(entry: OutboxEntry, expectedAttempts: number): Promise<void> {
    // Replaces the item, which drops the due-index keys once it isn't pending.
    // Conditioned so a slow drain never reopens an entry that was settled or
    // superseded meanwhile.
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: toItem(entry),
          ConditionExpression: "#status = :pending AND attempts = :attempts",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":pending": "pending",
            ":attempts": expectedAttempts,
          },
        }),
      );
    } catch (error) {
      if (
        (error as { name?: string }).name !== "ConditionalCheckFailedException"
      ) {
        throw error;
      }
    }
  }

  async latest(kadoOrg: string, resourceType: string, resourceId: string) {
    const page = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
        ExpressionAttributeValues: {
          ":pk": orgPk(kadoOrg),
          ":sk": recordPrefix(resourceType, resourceId),
        },
        ScanIndexForward: false,
        Limit: 1,
        ConsistentRead: true,
      }),
    );
    const [item] = page.Items ?? [];
    return item ? fromItem(item) : undefined;
  }

  async supersedeBefore(
    kadoOrg: string,
    resourceType: string,
    resourceId: string,
    seq: number,
    nowIso: string,
  ) {
    const expires = outboxExpiry("superseded", nowIso)!;
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
          FilterExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":pk": orgPk(kadoOrg),
            ":from": versionSk(resourceType, resourceId, 0),
            ":to": versionSk(resourceType, resourceId, seq - 1),
            ":pending": "pending",
          },
          ExclusiveStartKey: start,
          ConsistentRead: true,
        }),
      );
      for (const item of page.Items ?? []) {
        try {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: TableKey.parse(item),
              UpdateExpression:
                "SET #status = :superseded, #ttl = :ttl REMOVE gsi1pk, gsi1sk",
              ConditionExpression: "#status = :pending",
              ExpressionAttributeNames: {
                "#status": "status",
                "#ttl": TABLE_KEYS.ttl,
              },
              ExpressionAttributeValues: {
                ":superseded": "superseded",
                ":pending": "pending",
                ":ttl": expires,
              },
            }),
          );
        } catch (error) {
          // Settled by a drain in the meantime: nothing to supersede.
          if (
            (error as { name?: string }).name !==
            "ConditionalCheckFailedException"
          ) {
            throw error;
          }
        }
      }
      start = page.LastEvaluatedKey;
    } while (start);
  }

  async due(kadoOrg: string, now: string, limit: number) {
    const page = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: TABLE_KEYS.index,
        KeyConditionExpression: "gsi1pk = :pk AND gsi1sk <= :now",
        ExpressionAttributeValues: {
          ":pk": dueIndex(kadoOrg),
          ":now": `${now}~`,
        },
        Limit: limit,
      }),
    );
    return (page.Items ?? []).map(fromItem);
  }
}

/** Where a drain sends: the connection's URL and its key. */
export interface SyncTarget {
  readonly url: string;
  readonly key: string;
}

/** A send as `fetch` makes it; specs stand in for it. */
export type SyncFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    /** Never follow a redirect: the key stays with the vetted host. */
    redirect: "manual";
  },
) => Promise<{
  status: number;
  body?: { cancel?: () => Promise<unknown> } | null;
}>;

const digestOf = (body: string) =>
  createHash("sha256").update(body).digest("hex").slice(0, 16);

/** The record's JSON with its keys in order, so equal records match. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value;

/** The scan on a payload: what it found, as text, or undefined if clean. */
const scanned = (body: string, decoys?: ReadonlyArray<string>) => {
  const hits = scanOutbound(body, {
    where: "prose",
    ...(decoys?.length ? { decoys } : {}),
  });
  return hits.length ? describeHits(hits) : undefined;
};

/** An id that could change the path it's put at. */
const unsafeId = (id: string) => /[/?#\\]|\.\./.test(id);

const idempotencyKey = (entry: OutboxEntry) =>
  createHash("sha256")
    .update(
      `${entry.kadoOrg}/${entry.resourceType}/${entry.resourceId}#${entry.seq}:${entry.digest}`,
    )
    .digest("hex");

export interface EnqueueResult {
  readonly status: "queued" | "duplicate" | "held" | "skipped";
  readonly key?: string;
  /** For `held`: what the scan found. */
  readonly reason?: string;
}

export interface DrainResult {
  readonly sent: number;
  readonly retried: number;
  readonly dead: number;
  /** Set when the URL failed its vetting and nothing was sent. */
  readonly refused?: string;
}

export class OpenHiOutbox {
  constructor(
    private readonly store: OutboxStore,
    private readonly options: {
      readonly fetch?: SyncFetch;
      readonly now?: () => Date;
      /** Decoy values planted in runs, which nothing may send. */
      readonly decoys?: () => ReadonlyArray<string>;
      /** Resolves a host when vetting the URL; specs stand in for DNS. */
      readonly lookup?: HostLookup;
      readonly cloud?: boolean;
    } = {},
  ) {}

  private now() {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  /**
   * Queue a record. Only durable OHIR types go; the same version of a record
   * queues once. A record the scan flags is kept dead, with the rules that
   * matched and never the values, so it's never sent.
   */
  async enqueue(
    kadoOrg: string,
    resource: SyncResource,
  ): Promise<EnqueueResult> {
    if (
      !isSyncedType(resource.resourceType) ||
      !resource.id ||
      unsafeId(resource.id)
    ) {
      return { status: "skipped" };
    }
    const body = JSON.stringify(canonical(resource));
    const digest = digestOf(body);
    const reason = scanned(body, this.options.decoys?.());
    // Two writers can compute the same next version number. The one that
    // loses re-reads and tries the number after, so no version is dropped.
    for (let race = 0; race < ENQUEUE_RACES; race++) {
      const latest = await this.store.latest(
        kadoOrg,
        resource.resourceType,
        resource.id,
      );
      // Only the newest version counts: A, B, A is three sends, not two.
      if (latest && latest.digest === digest) {
        return { status: "duplicate", key: latest.key };
      }
      const seq = (latest?.seq ?? 0) + 1;
      const key = `${kadoOrg}/${resource.resourceType}/${resource.id}#${seq}`;
      const at = this.now();
      const added = await this.store.putIfAbsent({
        key,
        seq,
        digest,
        kadoOrg,
        resourceType: resource.resourceType,
        resourceId: resource.id,
        // A flagged record's body is never kept.
        body: reason ? "" : body,
        status: reason ? "dead" : "pending",
        attempts: 0,
        nextAttemptAt: at,
        ...(reason
          ? {
              lastError: `held by the outbound scan: ${reason}`,
              expiresAt: outboxExpiry("dead", at),
            }
          : {}),
      });
      if (!added) continue;
      // The older versions are stale now: a retry must not put them over this.
      await this.store.supersedeBefore(
        kadoOrg,
        resource.resourceType,
        resource.id,
        seq,
        at,
      );
      return reason
        ? { status: "held", key, reason }
        : { status: "queued", key };
    }
    throw new Error("the outbox is busy; try again");
  }

  /** Send what's due. A failure of one record never stops the others. */
  async drain(
    kadoOrg: string,
    target: SyncTarget,
    limit = 50,
  ): Promise<DrainResult> {
    // Vetted again now, as the connector's URL is before every call: a name
    // that has since moved inside is refused, and the key never goes there.
    let vetted: Awaited<ReturnType<typeof vetMcpUrl>>;
    try {
      vetted = await vetMcpUrl(
        target.url,
        this.options.lookup,
        this.options.cloud,
      );
    } catch (error) {
      return {
        sent: 0,
        retried: 0,
        dead: 0,
        refused:
          error instanceof Error ? error.message : "the URL isn't allowed",
      };
    }
    const base = vetted.url.toString().replace(/\/+$/, "");
    const send =
      this.options.fetch ??
      ((vetted.addresses.length
        ? pinnedFetch(vetted.addresses)
        : fetch) as unknown as SyncFetch);
    let sent = 0;
    let retried = 0;
    let dead = 0;
    for (const entry of await this.store.due(kadoOrg, this.now(), limit)) {
      const latest = await this.store.latest(
        kadoOrg,
        entry.resourceType,
        entry.resourceId,
      );
      if (latest && latest.seq > entry.seq) {
        entry.status = "superseded";
        entry.expiresAt = outboxExpiry("superseded", this.now());
        await this.store.update(entry, entry.attempts);
        continue;
      }
      const previousAttempts = entry.attempts;
      entry.attempts += 1;
      // Scanned again at the door: the scan's rules may have grown since.
      const reason = scanned(entry.body, this.options.decoys?.());
      let outcome: "sent" | "retry" | "dead" = "retry";
      if (reason) {
        entry.lastError = `held by the outbound scan: ${reason}`;
        entry.body = "";
        outcome = "dead";
      } else if (unsafeId(entry.resourceId)) {
        entry.lastError = "the record's id isn't safe in a URL";
        outcome = "dead";
      } else {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), SYNC_TIMEOUT_MS);
        try {
          const response = await send(
            `${base}/${encodeURIComponent(entry.resourceType)}/${encodeURIComponent(entry.resourceId)}`,
            {
              method: "PUT",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${target.key}`,
                "idempotency-key": idempotencyKey(entry),
              },
              body: entry.body,
              signal: abort.signal,
              redirect: "manual",
            },
          );
          void response.body?.cancel?.()?.catch((error: unknown) => {
            console.error(
              `openhi-sync: couldn't cancel the response body: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
          if (response.status >= 200 && response.status < 300) {
            outcome = "sent";
          } else {
            entry.lastError = `the API answered ${response.status}`;
            // A refusal or redirect that waiting won't change goes straight
            // to the DLQ.
            outcome =
              response.status >= 300 &&
              response.status < 500 &&
              response.status !== 408 &&
              response.status !== 429
                ? "dead"
                : "retry";
          }
        } catch (error) {
          if (error instanceof Refused) {
            // pinnedFetch refuses a redirect: waiting won't change it.
            entry.lastError = error.message;
            outcome = "dead";
          } else {
            entry.lastError =
              error instanceof Error && error.name === "AbortError"
                ? "the API didn't answer in time"
                : "couldn't reach the API";
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (outcome === "retry" && entry.attempts >= MAX_SYNC_ATTEMPTS) {
        outcome = "dead";
      }
      if (outcome === "sent") {
        entry.status = "sent";
        entry.sentAt = this.now();
        delete entry.lastError;
        sent += 1;
      } else if (outcome === "dead") {
        entry.status = "dead";
        dead += 1;
      } else {
        entry.nextAttemptAt = new Date(
          Date.parse(this.now()) +
            Math.min(
              SYNC_BACKOFF_MS * 2 ** (entry.attempts - 1),
              SYNC_BACKOFF_CAP_MS,
            ),
        ).toISOString();
        retried += 1;
      }
      entry.expiresAt = outboxExpiry(entry.status, this.now());
      if (entry.expiresAt === undefined) delete entry.expiresAt;
      await this.store.update(entry, previousAttempts);
    }
    return { sent, retried, dead };
  }
}

/** What the sync reads of an installation: connections and their keys. */
export interface OpenHiSyncDeps {
  readonly connections: (kadoOrg: string) => Promise<Array<Connection>>;
  readonly keys: NestKeys;
  readonly orgs: () => Promise<ReadonlyArray<string>>;
}

const activeOpenHi = (connections: ReadonlyArray<Connection>) =>
  connections.find(
    (c) => c.provider === "openhi" && c.status !== "revoked" && c.url,
  );

/**
 * The sync as the installation runs it: `publish` after an OHIR write puts
 * the records in the outbox (and does nothing for an org with no OpenHI
 * connection), `drainAll` on the schedule sends what's due with the URL and
 * the key from the secret store (under `openhi:<label>`). Neither ever
 * throws into its caller: a sync problem must not fail a write.
 */
export class OpenHiSync {
  public constructor(
    private readonly outbox: OpenHiOutbox,
    private readonly deps: OpenHiSyncDeps,
    private readonly log: (message: string) => void = (m) => console.error(m),
  ) {}

  public async publish(
    kadoOrg: string,
    resources: ReadonlyArray<SyncResource>,
  ): Promise<number> {
    try {
      if (!activeOpenHi(await this.deps.connections(kadoOrg))) return 0;
      let queued = 0;
      for (const resource of resources) {
        if (
          (await this.outbox.enqueue(kadoOrg, resource)).status === "queued"
        ) {
          queued += 1;
        }
      }
      return queued;
    } catch (error) {
      this.log(
        JSON.stringify({
          msg: "kado.openhi_enqueue_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return 0;
    }
  }

  public async drainAll(): Promise<Record<string, DrainResult>> {
    const results: Record<string, DrainResult> = {};
    for (const kadoOrg of await this.deps.orgs()) {
      try {
        const connection = activeOpenHi(await this.deps.connections(kadoOrg));
        if (!connection?.url) continue;
        const key = await this.deps.keys.get(
          kadoOrg,
          openhiKeyAccount(connection.accountId),
          connection.url,
        );
        if (!key) continue;
        results[kadoOrg] = await this.outbox.drain(kadoOrg, {
          url: connection.url,
          key,
        });
      } catch (error) {
        this.log(
          JSON.stringify({
            msg: "kado.openhi_drain_failed",
            org: kadoOrg,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    return results;
  }
}

/**
 * The OURS manifest: what Kado emits, so an OpenHI API knows what to expect.
 * `ours` is the ontology and its model collection in the `@openhi/ours` shapes
 * (checked with its `validateBundle` before it's returned); the rest says
 * which GFL version and extension profiles the records use.
 */
export interface OursManifest {
  readonly name: string;
  readonly publisher: string;
  readonly gflVersion: string;
  readonly resources: ReadonlyArray<{ type: string; profile?: string }>;
  readonly profiles: ReadonlyArray<string>;
  readonly ours: {
    readonly ontology: Ontology;
    readonly models: Bundle;
    readonly vocabularies: Bundle;
    readonly mappings: Bundle;
  };
}

/**
 * The GFL version Kado's records are written for. Raise it with the
 * `@openhi/types` release that moves it.
 */
export const KADO_GFL_VERSION = "0.1";

/** Where Kado serves its OURS ontology: `/.well-known/ours.json`. */
const OURS_BASE = `${KADO_BASE}/ours`;

export const oursManifest = (
  gflVersion: string = KADO_GFL_VERSION,
): OursManifest => {
  const ontology: Ontology = {
    resourceType: "Ontology",
    id: "kado",
    url: `${KADO_BASE}/.well-known/ours.json`,
    version: gflVersion,
    publisher: KADO_BASE,
    name: "Kado",
    description: `The OHIR resources Kado syncs to an OpenHI API, written for GFL ${gflVersion}.`,
    models: `${OURS_BASE}/models.json`,
    vocabularies: `${OURS_BASE}/vocabularies.json`,
    mappings: `${OURS_BASE}/mappings.json`,
  };
  const models = SYNCED_RESOURCE_TYPES.map((type) => ({
    resourceType: "Model" as const,
    id: type.toLowerCase(),
    url: `${OURS_BASE}/models/${type}`,
    version: gflVersion,
    publisher: KADO_BASE,
    system: "OHIR",
    name: type,
  }));
  // Checked as a reader would assemble it: a manifest that fails never ships.
  const issues = validateBundle(assembleBundle({ ontology, models }), {
    warnOnMissingMapsTo: false,
  });
  if (hasErrors(issues)) {
    throw new Error(
      `Kado's OURS manifest is invalid: ${issues.map((i) => i.message).join("; ")}`,
    );
  }
  return {
    name: "kado",
    publisher: KADO_BASE,
    gflVersion,
    resources: SYNCED_RESOURCE_TYPES.map((type) => ({ type })),
    profiles: [
      `${KADO_BASE}/StructureDefinition/statement-subject`,
      `${KADO_BASE}/StructureDefinition/responsible-party`,
      `${KADO_BASE}/StructureDefinition/responsibility-scope`,
      `${KADO_BASE}/StructureDefinition/responsibility-role`,
      `${KADO_BASE}/StructureDefinition/supersedes`,
    ],
    ours: {
      ontology,
      models: {
        resourceType: "Bundle",
        type: "collection",
        entry: models.map((resource) => ({ fullUrl: resource.url, resource })),
      },
      vocabularies: emptyBundle(),
      mappings: emptyBundle(),
    },
  };
};
