import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  Connection,
  DEFAULT_CAPABILITIES,
  isPublicSuffixWildcard,
  KadoOrg,
  KadoOrgId,
  OrgSettings,
  SKILLS_PER_ORG_MAX,
  StoredOrgSettings,
  type ConnectRequest,
  type ConnectionProvider,
  type KadoOrgView,
  type MigrationConflict,
  type MigrationReport,
  type MigrationStep,
} from "@kado/protocol";
import { isAwsEgressName } from "./egress/aws";
import { inCloud } from "./mcp-connector";
import {
  cancelledIndexes,
  CoordinatorError,
  isConditionalFailure,
} from "./errors";
import { withOwner, type StatementResources } from "./ohir";
import {
  accountKey,
  githubOrgPk,
  itemsOfType,
  kadoOrgPk,
  key,
  storedRecord,
  storedRecords,
} from "./table";
import { textValue } from "./text";

/** How long a resolved Kado org is kept before it's read again. */
export const KADO_ORGS_TTL_MS = 30_000;

/**
 * A Kado org as everything that reads by organization sees it: its id and
 * GitHub organizations, where its own records sit, and where to look
 * until its GitHub organizations' old records are migrated.
 */
export interface KadoOrgScope {
  readonly id: string;
  readonly name: string;
  /** False for a GitHub organization no Kado org claims: a Kado org of one. */
  readonly seeded: boolean;
  /** Its GitHub organizations, by login, oldest connection first. */
  readonly githubOrgs: ReadonlyArray<string>;
  readonly slackTeam?: string;
  readonly admins: ReadonlyArray<string>;
  /** Hosts its runs may reach beyond the base allowlist. */
  readonly egress?: ReadonlyArray<string>;
  readonly migrated: boolean;
  /** The partition its own records sit in. */
  readonly pk: string;
  /**
   * Partitions read after its own, until it's migrated: each GitHub
   * organization's old records. Empty for a Kado org of one, whose own
   * partition is its GitHub organization's.
   */
  readonly fallback: ReadonlyArray<string>;
}

/** What resolves an organization reference to its Kado org. */
export interface KadoOrgResolver {
  /** A Kado org id or a GitHub login to its Kado org. */
  resolve(ref: string): Promise<KadoOrgScope>;
}

/** A GitHub organization no Kado org claims behaves as a Kado org of one. */
export const orgOfOne = (login: string): KadoOrgScope => {
  const id = login.toLowerCase();
  return {
    id,
    name: id,
    seeded: false,
    githubOrgs: [id],
    admins: [],
    migrated: true,
    pk: githubOrgPk(id),
    fallback: [],
  };
};

/** A name as an id: "Mercury Care" is mercury-care. */
export const slugOf = (name: string | undefined): string =>
  (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39)
    .replace(/-+$/, "");

const strip = (item: Record<string, unknown>) => {
  const { pk: _pk, sk: _sk, type: _type, ...rest } = item;
  return rest;
};

const readKadoOrg = storedRecord(KadoOrg, "Kado org");
const readKadoOrgs = storedRecords(KadoOrg, "Kado org");
const readConnection = storedRecord(Connection, "connection");
const readConnections = storedRecords(Connection, "connection");

type Query = { kind: "id" | "github" | "slack"; value: string };

/**
 * Kado orgs and their Connections: one record per Kado org, one per connected
 * account, and a reverse index so an account resolves to its Kado org in one
 * read.
 */
export class KadoOrgs implements KadoOrgResolver {
  private readonly cache = new Map<
    string,
    { readonly at: number; readonly value: Promise<KadoOrgScope | undefined> }
  >();

  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
    private readonly ttlMs = KADO_ORGS_TTL_MS,
  ) {}

  /* -------------------------------------------------------------------- */
  /* Resolution                                                           */
  /* -------------------------------------------------------------------- */

  /**
   * The Kado org a GitHub organization, Slack workspace or Kado org id
   * belongs to. A GitHub organization no Kado org claims is a Kado org of
   * one; a Slack workspace none claims has none. Cached briefly.
   */
  public kadoOrgFor(q: { githubOwner: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: { id: string }): Promise<KadoOrgScope>;
  public kadoOrgFor(q: {
    slackTeam: string;
  }): Promise<KadoOrgScope | undefined>;
  public kadoOrgFor(q: {
    githubOwner?: string;
    slackTeam?: string;
    id?: string;
  }): Promise<KadoOrgScope | undefined>;
  public async kadoOrgFor(q: {
    githubOwner?: string;
    slackTeam?: string;
    id?: string;
  }): Promise<KadoOrgScope | undefined> {
    const query: Query | undefined = q.id
      ? { kind: "id", value: q.id.toLowerCase() }
      : q.githubOwner
        ? { kind: "github", value: q.githubOwner.toLowerCase() }
        : q.slackTeam
          ? { kind: "slack", value: q.slackTeam }
          : undefined;
    if (!query) return undefined;
    const cacheKey = `${query.kind}:${query.value}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.value;
    const value = this.lookup(query);
    this.cache.set(cacheKey, { at: Date.now(), value });
    value.catch(() => this.cache.delete(cacheKey));
    return value;
  }

  /** A Kado org id or a GitHub login, to its Kado org. */
  public async resolve(ref: string): Promise<KadoOrgScope> {
    return this.kadoOrgFor({ id: ref });
  }

  /** Read again next time, after a change. */
  public forget(): void {
    this.cache.clear();
  }

  private async lookup(q: Query): Promise<KadoOrgScope | undefined> {
    if (q.kind === "id") {
      const org = await this.get(q.value);
      if (org) return this.scopeOf(org);
      return this.lookup({ kind: "github", value: q.value });
    }
    const owner = await this.accountOwner(q.kind, q.value);
    const org = owner ? await this.get(owner) : undefined;
    // A revoked account no longer belongs to the org it was connected to,
    // nor does that org's nest follow it.
    const revoked =
      org &&
      (await this.getConnection(org.id, q.kind, q.value))?.status === "revoked";
    if (org && !revoked) return this.scopeOf(org);
    return q.kind === "github" ? orgOfOne(q.value) : undefined;
  }

  private async scopeOf(org: KadoOrg): Promise<KadoOrgScope> {
    const githubOrgs = (await this.connections(org.id))
      .filter((c) => c.provider === "github" && c.status !== "revoked")
      .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt))
      .map((c) => c.accountId.toLowerCase());
    const migrated = Boolean(org.migratedAt);
    return {
      id: org.id,
      name: org.name,
      seeded: true,
      githubOrgs,
      ...(org.slackTeam ? { slackTeam: org.slackTeam } : {}),
      admins: org.admins,
      ...(org.egress?.length ? { egress: org.egress } : {}),
      migrated,
      pk: kadoOrgPk(org.id),
      fallback: migrated ? [] : githubOrgs.map(githubOrgPk),
    };
  }

  /** Whether a login may change a Kado org's settings as one of its admins. */
  public isAdmin(scope: KadoOrgScope, login: string | undefined): boolean {
    return Boolean(
      login &&
      scope.admins.some((a) => a.toLowerCase() === login.toLowerCase()),
    );
  }

  /* -------------------------------------------------------------------- */
  /* Reads that fall back to the old GitHub organization records          */
  /* -------------------------------------------------------------------- */

  /** One record: the Kado org's own, else the first GitHub org's that has it. */
  public async getScoped(
    scope: KadoOrgScope,
    sk: string,
  ): Promise<Record<string, unknown> | undefined> {
    for (const pk of [scope.pk, ...scope.fallback]) {
      const { Item } = await this.client.send(
        new GetCommand({ TableName: this.tableName, Key: { pk, sk } }),
      );
      if (Item) return Item;
    }
    return undefined;
  }

  /**
   * Records under a sort key prefix: the Kado org's own, then each GitHub
   * organization's not already found, by sort key.
   */
  public async queryScoped(
    scope: KadoOrgScope,
    prefix: string,
  ): Promise<Array<Record<string, unknown>>> {
    const found = new Map<string, Record<string, unknown>>();
    for (const pk of [scope.pk, ...scope.fallback]) {
      for (const item of await this.queryPrefix(pk, prefix)) {
        const sk = textValue.parse(item.sk);
        if (!found.has(sk)) found.set(sk, item);
      }
    }
    return [...found.values()];
  }

  /** Sort keys under a prefix, same lookup order as `queryScoped`, without reading the records. */
  public async queryScopedKeys(
    scope: KadoOrgScope,
    prefix: string,
  ): Promise<Array<string>> {
    const found = new Set<string>();
    for (const pk of [scope.pk, ...scope.fallback]) {
      let start: Record<string, unknown> | undefined;
      do {
        const page = await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
            ExpressionAttributeValues: { ":pk": pk, ":sk": prefix },
            ProjectionExpression: "sk",
            ExclusiveStartKey: start,
          }),
        );
        for (const item of page.Items ?? [])
          found.add(textValue.parse(item.sk));
        start = page.LastEvaluatedKey;
      } while (start);
    }
    return [...found];
  }

  private async queryPrefix(
    pk: string,
    prefix: string,
  ): Promise<Array<Record<string, unknown>>> {
    const items: Array<Record<string, unknown>> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: prefix
            ? "pk = :pk AND begins_with(sk, :sk)"
            : "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": pk,
            ...(prefix ? { ":sk": prefix } : {}),
          },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  /* -------------------------------------------------------------------- */
  /* Kado orgs                                                            */
  /* -------------------------------------------------------------------- */

  public async get(id: string): Promise<KadoOrg | undefined> {
    if (!KadoOrgId.safeParse(id.toLowerCase()).success) return undefined;
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key.kadoOrg(id) }),
    );
    return Item ? readKadoOrg(Item) : undefined;
  }

  public async list(): Promise<Array<KadoOrg>> {
    return readKadoOrgs(await this.scanType("kado_org")).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
  }

  public async connections(id: string): Promise<Array<Connection>> {
    return readConnections(await this.queryPrefix(kadoOrgPk(id), "CONN#"));
  }

  /** A Kado org with its connections; a GitHub login shows its Kado org of one. */
  public async view(ref: string): Promise<KadoOrgView> {
    const scope = await this.resolve(ref);
    const org = scope.seeded ? await this.get(scope.id) : undefined;
    const now = this.now().toISOString();
    return {
      ...(org ?? {
        id: scope.id,
        name: scope.name,
        admins: [],
        createdAt: now,
        updatedAt: now,
      }),
      connections: scope.seeded ? await this.connections(scope.id) : [],
      githubOrgs: scope.githubOrgs,
      seeded: scope.seeded,
    };
  }

  /** Make a Kado org. Refused when the id is taken. */
  public async create(input: {
    readonly id: string;
    readonly name: string;
    readonly admins?: ReadonlyArray<string>;
  }): Promise<KadoOrg> {
    const id = KadoOrgId.parse(input.id.toLowerCase());
    const now = this.now().toISOString();
    const org = KadoOrg.parse({
      id,
      name: input.name,
      admins: [...new Set((input.admins ?? []).map((a) => a.toLowerCase()))],
      createdAt: now,
      updatedAt: now,
    });
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { ...key.kadoOrg(id), type: "kado_org", ...org },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("conflict", `a Kado org ${id} exists`);
      }
      throw error;
    }
    this.forget();
    return org;
  }

  /**
   * Make a Kado org under the first of these ids that's free, for
   * onboarding and migration, which pick one from what they know.
   */
  public async createUnique(
    candidates: ReadonlyArray<string>,
    name: string,
  ): Promise<KadoOrg> {
    for (const candidate of candidates) {
      const id = slugOf(candidate);
      if (!KadoOrgId.safeParse(id).success) continue;
      try {
        return await this.create({ id, name });
      } catch (error) {
        if (error instanceof CoordinatorError && error.code === "conflict") {
          continue;
        }
        throw error;
      }
    }
    throw new CoordinatorError("conflict", "no free id for the Kado org");
  }

  /** Add or remove admins, by GitHub login. */
  public async setAdmins(
    id: string,
    change: {
      readonly add?: ReadonlyArray<string>;
      readonly remove?: ReadonlyArray<string>;
    },
  ): Promise<KadoOrg> {
    const org = await this.get(id);
    if (!org) throw new CoordinatorError("not_found", `no Kado org ${id}`);
    const removed = new Set((change.remove ?? []).map((a) => a.toLowerCase()));
    const admins = [
      ...new Set([
        ...org.admins.filter((a) => !removed.has(a.toLowerCase())),
        ...(change.add ?? []).map((a) => a.toLowerCase()),
      ]),
    ];
    const updatedAt = this.now().toISOString();
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.kadoOrg(org.id),
        UpdateExpression: "SET admins = :admins, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":admins": admins, ":now": updatedAt },
      }),
    );
    this.forget();
    return { ...org, admins, updatedAt };
  }

  /**
   * Add or remove hosts the Kado org's runs may reach beyond the base
   * allowlist, such as a QA environment or a vendor API tests call.
   */
  public async setEgress(
    id: string,
    change: {
      readonly add?: ReadonlyArray<string>;
      readonly remove?: ReadonlyArray<string>;
    },
  ): Promise<KadoOrg> {
    const org = await this.get(id);
    if (!org) throw new CoordinatorError("not_found", `no Kado org ${id}`);
    const host = (h: string) => {
      const value = h.trim().toLowerCase();
      if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(\.\*)?$/.test(value)) {
        throw new CoordinatorError(
          "bad_request",
          `${h} isn't a host name, such as api.example.com or *.example.com`,
        );
      }
      if (isAwsEgressName(value)) {
        throw new CoordinatorError(
          "bad_request",
          `${h} is an AWS service name. Pools reach AWS services through VPC endpoints that only take Kado's own account, so they can't be added to the egress list.`,
        );
      }
      if (isPublicSuffixWildcard(value)) {
        throw new CoordinatorError(
          "bad_request",
          `${h} covers a public suffix, where anyone can get a name. Add the hosts themselves, such as api.example.io, or a wildcard on your own domain.`,
        );
      }
      return value;
    };
    // Any stored entry can be removed, even one the rules refuse today.
    const stored = org.egress ?? [];
    const removed = new Set(
      (change.remove ?? []).map((h) => {
        const value = h.trim().toLowerCase();
        if (!stored.includes(value)) {
          throw new CoordinatorError(
            "bad_request",
            `${h} isn't on ${org.name}'s egress list${stored.length ? `: ${stored.join(", ")}` : ""}.`,
          );
        }
        return value;
      }),
    );
    const egress = [
      ...new Set([
        ...stored.filter((h) => !removed.has(h)),
        ...(change.add ?? []).map(host),
      ]),
    ];
    const updatedAt = this.now().toISOString();
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.kadoOrg(org.id),
        UpdateExpression: "SET egress = :egress, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":egress": egress, ":now": updatedAt },
      }),
    );
    this.forget();
    return { ...org, egress, updatedAt };
  }

  /* -------------------------------------------------------------------- */
  /* Connections                                                          */
  /* -------------------------------------------------------------------- */

  private async accountOwner(
    provider: string,
    account: string,
  ): Promise<string | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.account(provider, account),
      }),
    );
    return Item?.kadoOrg ? String(Item.kadoOrg) : undefined;
  }

  public async getConnection(
    id: string,
    provider: string,
    account: string,
  ): Promise<Connection | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key.connection(id, provider, account),
      }),
    );
    return Item ? readConnection(Item) : undefined;
  }

  /**
   * Remember frames Kado made in Figma ("fileKey:nodeId"), so edits can be
   * limited to them. The newest 2000 are kept.
   */
  public async addFigmaFrames(
    id: string,
    account: string,
    frames: ReadonlyArray<string>,
  ): Promise<void> {
    const existing = await this.getConnection(id, "figma", account);
    if (!existing || !frames.length) return;
    const kept = [...new Set([...(existing.figmaFrames ?? []), ...frames])];
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key.connection(id, "figma", account),
        UpdateExpression: "SET figmaFrames = :frames",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":frames": kept.slice(-2000) },
      }),
    );
  }

  /**
   * Connect an account to a Kado org. A GitHub organization or Slack
   * workspace in another Kado org is refused, and a Kado org has one Slack
   * workspace. Connecting again keeps when and by whom it was first
   * connected.
   */
  public async connect(
    id: string,
    request: ConnectRequest,
    by: string,
  ): Promise<Connection> {
    const org = await this.get(id);
    if (!org) throw new CoordinatorError("not_found", `no Kado org ${id}`);
    if (request.url && inCloud() && !/^https:/i.test(request.url)) {
      throw new CoordinatorError(
        "bad_request",
        "a connection's URL must be https in the cloud",
      );
    }
    const provider: ConnectionProvider = request.provider;
    const accountId = accountKey(provider, request.accountId);
    const existing = await this.getConnection(org.id, provider, accountId);
    const now = this.now().toISOString();
    const figmaWrite =
      request.figmaWrite === undefined
        ? existing?.figmaWrite
        : (request.figmaWrite ?? undefined);
    const connection = Connection.parse({
      provider,
      accountId,
      status:
        request.status ??
        (existing && existing.status !== "revoked"
          ? existing.status
          : "active"),
      capabilities: request.capabilities ??
        existing?.capabilities ?? [...DEFAULT_CAPABILITIES[provider]],
      connectedBy: existing?.connectedBy ?? by,
      connectedAt: existing?.connectedAt ?? now,
      ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt } : {}),
      ...((request.hasSecret ?? existing?.hasSecret) !== undefined
        ? { hasSecret: request.hasSecret ?? existing?.hasSecret }
        : {}),
      ...((request.url ?? existing?.url)
        ? { url: request.url ?? existing?.url }
        : {}),
      // Reconnecting keeps where the Designer may write; null takes it away.
      ...(provider === "figma" && figmaWrite ? { figmaWrite } : {}),
      ...(existing?.figmaFrames ? { figmaFrames: existing.figmaFrames } : {}),
      ...((request.mcpTools ?? existing?.mcpTools)
        ? { mcpTools: request.mcpTools ?? existing?.mcpTools }
        : {}),
    });
    const indexed = provider === "github" || provider === "slack";
    const items: Array<
      NonNullable<
        ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
      >[number]
    > = [];
    if (indexed) {
      items.push({
        Put: {
          TableName: this.tableName,
          Item: {
            ...key.account(provider, accountId),
            type: "kado_account",
            provider,
            accountId,
            kadoOrg: org.id,
          },
          ConditionExpression: "attribute_not_exists(pk) OR kadoOrg = :id",
          ExpressionAttributeValues: { ":id": org.id },
        },
      });
    }
    if (provider === "slack") {
      items.push({
        Update: {
          TableName: this.tableName,
          Key: key.kadoOrg(org.id),
          UpdateExpression: "SET slackTeam = :team, updatedAt = :now",
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(slackTeam) OR slackTeam = :team)",
          ExpressionAttributeValues: { ":team": accountId, ":now": now },
        },
      });
    }
    items.push({
      Put: {
        TableName: this.tableName,
        Item: {
          ...key.connection(org.id, provider, accountId),
          type: "kado_connection",
          kadoOrg: org.id,
          ...connection,
        },
      },
    });
    try {
      await this.client.send(
        new TransactWriteCommand({ TransactItems: items }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
      const failed = cancelledIndexes(error);
      if (indexed && failed.includes(0)) {
        throw new CoordinatorError(
          "conflict",
          provider === "github"
            ? `${accountId} belongs to another Kado org`
            : `that Slack workspace belongs to another Kado org`,
        );
      }
      throw new CoordinatorError(
        "conflict",
        `${org.id} already has a Slack workspace; one per Kado org`,
      );
    }
    this.forget();
    return connection;
  }

  /**
   * What a use of a connection found: it worked (`error` left out, which
   * clears an earlier one and makes a failed connection active again) or
   * it didn't (the reason, kept as `lastError`; `failed` also sets the
   * status). A revoked connection stays revoked.
   */
  public async markConnection(
    id: string,
    provider: ConnectionProvider,
    account: string,
    result: { readonly error?: string; readonly failed?: boolean },
  ): Promise<void> {
    const now = this.now().toISOString();
    const names = { "#status": "status" };
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.connection(id, provider, account),
          UpdateExpression: result.error
            ? result.failed
              ? "SET lastError = :error, #status = :failed"
              : "SET lastError = :error"
            : "SET lastUsedAt = :now, #status = :active REMOVE lastError",
          ConditionExpression: "attribute_exists(pk) AND #status <> :revoked",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: {
            ":revoked": "revoked",
            ...(result.error
              ? {
                  ":error": result.error.slice(0, 500),
                  ...(result.failed ? { ":failed": "failed" } : {}),
                }
              : { ":now": now, ":active": "active" }),
          },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
    this.forget();
  }

  /** Disconnect an account; it can then join another Kado org. */
  public async disconnect(
    id: string,
    provider: ConnectionProvider,
    account: string,
  ): Promise<void> {
    const org = await this.get(id);
    if (!org) throw new CoordinatorError("not_found", `no Kado org ${id}`);
    const accountId = accountKey(provider, account);
    const items: Array<
      NonNullable<
        ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
      >[number]
    > = [
      {
        Delete: {
          TableName: this.tableName,
          Key: key.connection(org.id, provider, accountId),
          ConditionExpression: "attribute_exists(pk)",
        },
      },
    ];
    if (provider === "github" || provider === "slack") {
      items.push({
        Delete: {
          TableName: this.tableName,
          Key: key.account(provider, accountId),
          ConditionExpression: "attribute_not_exists(pk) OR kadoOrg = :id",
          ExpressionAttributeValues: { ":id": org.id },
        },
      });
    }
    if (provider === "slack" && org.slackTeam === accountId) {
      items.push({
        Update: {
          TableName: this.tableName,
          Key: key.kadoOrg(org.id),
          UpdateExpression: "REMOVE slackTeam SET updatedAt = :now",
          ExpressionAttributeValues: { ":now": this.now().toISOString() },
        },
      });
    }
    try {
      await this.client.send(
        new TransactWriteCommand({ TransactItems: items }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError(
          "not_found",
          `${org.id} has no ${provider} connection ${accountId}`,
        );
      }
      throw error;
    }
    this.forget();
  }

  /** Note that Kado used a connection, or that using it failed. */
  public async touch(
    id: string,
    provider: ConnectionProvider,
    account: string,
    error?: string,
  ): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key.connection(id, provider, account),
          UpdateExpression: error
            ? "SET lastUsedAt = :now, lastError = :error, #status = :failed"
            : "SET lastUsedAt = :now REMOVE lastError",
          ConditionExpression: "attribute_exists(pk)",
          ...(error
            ? { ExpressionAttributeNames: { "#status": "status" } }
            : {}),
          ExpressionAttributeValues: {
            ":now": this.now().toISOString(),
            ...(error
              ? { ":error": error.slice(0, 500), ":failed": "failed" }
              : {}),
          },
        }),
      );
    } catch (failure) {
      if (!isConditionalFailure(failure)) throw failure;
    }
  }

  /* -------------------------------------------------------------------- */
  /* Migration                                                            */
  /* -------------------------------------------------------------------- */

  /**
   * Make Kado orgs from what exists: each Slack workspace and the GitHub
   * organizations linked to it or that it serves become one Kado org, and
   * each GitHub organization's settings, roles, models, QA logins and
   * organization-wide notes are copied in. Old records stay; a Kado org
   * reads them until it's marked migrated. Where two GitHub organizations
   * set the same thing differently, the newest is kept and the rest are
   * reported. Dry run unless `apply`; applying again changes nothing.
   */
  public async migrate(apply: boolean): Promise<MigrationReport> {
    const steps: Array<MigrationStep> = [];
    const conflicts: Array<MigrationConflict> = [];
    const teams = new Map<string, { name?: string; logins: Set<string> }>();
    for (const ws of await this.scanType("slack_workspace")) {
      teams.set(String(ws.team), {
        ...(ws.name ? { name: textValue.parse(ws.name) } : {}),
        logins: new Set(
          ((ws.owners as Array<string> | undefined) ?? []).map((o) =>
            o.toLowerCase(),
          ),
        ),
      });
    }
    for (const link of await this.scanType("org_link")) {
      const team = String(link.team);
      const entry = teams.get(team) ?? { logins: new Set<string>() };
      entry.logins.add(String(link.org).toLowerCase());
      teams.set(team, entry);
    }
    // Ids this dry run would take, so two workspaces don't plan the same.
    const planned = new Set<string>();
    for (const [team, { name, logins }] of [...teams].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      if (logins.size === 0) continue;
      const sorted = [...logins].sort();
      let id = await this.accountOwner("slack", team);
      let org = id ? await this.get(id) : undefined;
      if (!org) {
        const candidates = [slugOf(name), ...sorted, `slack-${team}`]
          .map(slugOf)
          .filter((c) => KadoOrgId.safeParse(c).success);
        id = undefined;
        for (const candidate of candidates) {
          if (planned.has(candidate) || (await this.get(candidate))) continue;
          id = candidate;
          break;
        }
        if (!id) {
          conflicts.push({
            kadoOrg: `slack-${team}`,
            item: `slack ${team}`,
            kept: "none",
            others: [{ from: team, value: "no free id for its Kado org" }],
          });
          continue;
        }
        planned.add(id);
        steps.push({
          kadoOrg: id,
          action: "create_org",
          detail: `create ${id} (${name ?? id}) for Slack workspace ${team}`,
        });
        steps.push({
          kadoOrg: id,
          action: "connect",
          detail: `connect slack ${team}`,
        });
        if (apply) {
          org = await this.create({ id, name: name ?? id });
          await this.connect(
            id,
            { provider: "slack", accountId: team },
            "migration",
          );
        }
      }
      if (!id) continue;
      const members: Array<string> = [];
      for (const login of sorted) {
        const owner = await this.accountOwner("github", login);
        if (owner && owner !== id) {
          conflicts.push({
            kadoOrg: id,
            item: `github ${login}`,
            kept: owner,
            others: [
              { from: team, value: `${login} already belongs to ${owner}` },
            ],
          });
          continue;
        }
        members.push(login);
        if (!owner) {
          steps.push({
            kadoOrg: id,
            action: "connect",
            detail: `connect github ${login}`,
            from: login,
          });
          if (apply) {
            await this.connect(
              id,
              { provider: "github", accountId: login },
              "migration",
            );
          }
        }
      }
      await this.copyInto(id, members, apply, steps, conflicts);
      if (!org?.migratedAt) {
        steps.push({
          kadoOrg: id,
          action: "mark_migrated",
          detail: `read ${id}'s own records from now on`,
        });
        if (apply) {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: key.kadoOrg(id),
              UpdateExpression:
                "SET migratedAt = if_not_exists(migratedAt, :now), updatedAt = :now",
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeValues: { ":now": this.now().toISOString() },
            }),
          );
        }
      }
    }
    this.forget();
    return { applied: apply, steps, conflicts };
  }

  /** Copy GitHub organizations' records into a Kado org, the Kado org's own kept. */
  private async copyInto(
    id: string,
    logins: ReadonlyArray<string>,
    apply: boolean,
    steps: Array<MigrationStep>,
    conflicts: Array<MigrationConflict>,
  ): Promise<void> {
    const pk = kadoOrgPk(id);
    const own = new Map(
      (await this.queryPrefix(pk, "")).map((i) => [String(i.sk), i]),
    );
    // Every candidate for each sort key, from each GitHub organization.
    const candidates = new Map<
      string,
      Array<{ from: string; item: Record<string, unknown> }>
    >();
    for (const login of logins) {
      for (const item of await this.queryPrefix(githubOrgPk(login), "")) {
        const sk = textValue.parse(item.sk);
        const wanted =
          sk === "SETTINGS" ||
          sk === "MODELS" ||
          sk.startsWith("ROLE#") ||
          sk.startsWith("SKILL#") ||
          sk.startsWith("SECRET#") ||
          (sk.startsWith("NOTE#") && !item.repository);
        if (!wanted) continue;
        candidates.set(sk, [
          ...(candidates.get(sk) ?? []),
          { from: login, item },
        ]);
      }
    }
    const put = async (sk: string, item: Record<string, unknown>) => {
      if (!apply) return;
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...item,
              ...(item.resources
                ? {
                    resources: withOwner(
                      item.resources as StatementResources,
                      id,
                    ),
                  }
                : {}),
              pk,
              sk,
              owner: id,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          }),
        );
      } catch (error) {
        // Set on the Kado org meanwhile: that one stands.
        if (!isConditionalFailure(error)) throw error;
      }
    };
    let skillCount = [...own.keys()].filter((k) =>
      k.startsWith("SKILL#"),
    ).length;
    for (const [sk, found] of [...candidates].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      if (sk === "SETTINGS") {
        await this.copySettings(id, own.get(sk), found, steps, conflicts, put);
        continue;
      }
      const item = { kind: sk.split("#")[0], name: sk.split("#")[1] ?? "" };
      const label =
        item.kind === "ROLE"
          ? `role ${item.name}`
          : item.kind === "SECRET"
            ? `QA login ${item.name}`
            : item.kind === "NOTE"
              ? `note ${item.name}`
              : item.kind === "SKILL"
                ? `skill ${item.name}`
                : "models";
      const action: MigrationStep["action"] =
        item.kind === "ROLE"
          ? "role"
          : item.kind === "SECRET"
            ? "secret"
            : item.kind === "NOTE"
              ? "note"
              : item.kind === "SKILL"
                ? "skill"
                : "models";
      // What tells two apart: the text for roles and models, where the
      // value is kept for QA logins (values are never read here), the id
      // for notes.
      const sameness = (c: { from: string; item: Record<string, unknown> }) =>
        item.kind === "SECRET"
          ? textValue.parse(c.item.valueId ?? `${c.from}/${item.name}`)
          : item.kind === "NOTE"
            ? sk
            : item.kind === "SKILL"
              ? skillFingerprint(c.item)
              : textValue.parse(c.item.text ?? "");
      const kept = own.get(sk);
      if (!kept && item.kind === "SKILL") {
        if (skillCount >= SKILLS_PER_ORG_MAX) {
          conflicts.push({
            kadoOrg: id,
            item: label,
            kept: id,
            others: found.map((c) => ({
              from: c.from,
              value: `not copied: the org already has ${SKILLS_PER_ORG_MAX} skills`,
            })),
          });
          continue;
        }
        skillCount++;
      }
      if (kept) {
        const keptValue =
          item.kind === "SECRET"
            ? textValue.parse(kept.valueId ?? `${id}/${item.name}`)
            : item.kind === "NOTE"
              ? sk
              : item.kind === "SKILL"
                ? skillFingerprint(kept)
                : textValue.parse(kept.text ?? "");
        const others = found.filter((c) => sameness(c) !== keptValue);
        if (others.length) {
          conflicts.push({
            kadoOrg: id,
            item: label,
            kept: id,
            others: others.map((c) => ({
              from: c.from,
              value: describe(item.kind, c.item),
            })),
          });
        }
        continue;
      }
      const newest = [...found].sort((a, b) =>
        textValue
          .parse(b.item.updatedAt ?? b.item.lastSeenAt ?? "")
          .localeCompare(
            textValue.parse(a.item.updatedAt ?? a.item.lastSeenAt ?? ""),
          ),
      )[0];
      const others = found.filter(
        (c) => c !== newest && sameness(c) !== sameness(newest),
      );
      if (others.length) {
        conflicts.push({
          kadoOrg: id,
          item: label,
          kept: newest.from,
          others: others.map((c) => ({
            from: c.from,
            value: describe(item.kind, c.item),
          })),
        });
      }
      steps.push({
        kadoOrg: id,
        action,
        detail: `copy ${label} from ${newest.from}`,
        from: newest.from,
      });
      await put(sk, {
        ...newest.item,
        ...(item.kind === "SECRET"
          ? {
              valueId: textValue.parse(
                newest.item.valueId ?? `${newest.from}/${item.name}`,
              ),
            }
          : {}),
      });
    }
  }

  /**
   * Working hours and the cap, field by field: one a GitHub organization
   * set (not the default) is kept; two set differently keep the newest and
   * report the other.
   */
  private async copySettings(
    id: string,
    kept: Record<string, unknown> | undefined,
    found: ReadonlyArray<{ from: string; item: Record<string, unknown> }>,
    steps: Array<MigrationStep>,
    conflicts: Array<MigrationConflict>,
    put: (sk: string, item: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const defaults = OrgSettings.parse({}) as Record<string, unknown>;
    // Retired keys are stripped first, so they are not copied or reported as
    // conflicts; settings that fail validation are compared as they are.
    const fieldsOf = (settings: unknown) =>
      Object.entries(
        (StoredOrgSettings.safeParse(settings ?? {}).data ??
          settings ??
          {}) as Record<string, unknown>,
      ).filter(
        ([field, value]) =>
          JSON.stringify(value) !== JSON.stringify(defaults[field]),
      );
    if (kept) {
      const own = (kept.settings ?? {}) as Record<string, unknown>;
      for (const c of found) {
        for (const [field, value] of fieldsOf(c.item.settings)) {
          if (JSON.stringify(own[field]) === JSON.stringify(value)) continue;
          conflicts.push({
            kadoOrg: id,
            item: `settings.${field}`,
            kept: id,
            others: [{ from: c.from, value: JSON.stringify(value) }],
          });
        }
      }
      return;
    }
    const newestFirst = [...found].sort((a, b) =>
      textValue
        .parse(b.item.updatedAt ?? "")
        .localeCompare(textValue.parse(a.item.updatedAt ?? "")),
    );
    const merged: Record<string, unknown> = { ...defaults };
    const chosen: Array<string> = [];
    const fields = new Set(
      newestFirst.flatMap((c) => fieldsOf(c.item.settings).map(([f]) => f)),
    );
    for (const field of [...fields].sort()) {
      const setters = newestFirst.flatMap((c) =>
        fieldsOf(c.item.settings)
          .filter(([f]) => f === field)
          .map(([, value]) => ({ from: c.from, value })),
      );
      const [first, ...rest] = setters;
      merged[field] = first.value;
      chosen.push(`${field} from ${first.from}`);
      const others = rest.filter(
        (s) => JSON.stringify(s.value) !== JSON.stringify(first.value),
      );
      if (others.length) {
        conflicts.push({
          kadoOrg: id,
          item: `settings.${field}`,
          kept: first.from,
          others: others.map((s) => ({
            from: s.from,
            value: JSON.stringify(s.value),
          })),
        });
      }
    }
    if (!chosen.length) return;
    let settings = StoredOrgSettings.safeParse(merged);
    let detail = `copy settings: ${chosen.join(", ")}`;
    if (!settings.success) {
      // Mixed fields don't fit (a start after an end): keep the newest whole.
      const whole = newestFirst.find((c) => fieldsOf(c.item.settings).length)!;
      settings = StoredOrgSettings.safeParse(whole.item.settings);
      detail = `copy settings from ${whole.from} whole (mixing fields didn't fit)`;
      if (!settings.success) return;
    }
    steps.push({ kadoOrg: id, action: "settings", detail });
    await put("SETTINGS", {
      type: "org_settings",
      settings: settings.data,
      updatedAt: this.now().toISOString(),
    });
  }

  private async scanType(
    type: string,
  ): Promise<Array<Record<string, unknown>>> {
    return (await itemsOfType(this.client, this.tableName, type)).map(strip);
  }

  /** Remove a record from a Kado org and, until it's migrated, its fallbacks. */
  public async removeScoped(scope: KadoOrgScope, sk: string): Promise<boolean> {
    let existed = false;
    for (const pk of [scope.pk, ...scope.fallback]) {
      const { Attributes } = await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk, sk },
          ReturnValues: "ALL_OLD",
        }),
      );
      existed ||= Boolean(Attributes);
    }
    return existed;
  }
}

/** What tells two skills apart: their description and source. */
const skillFingerprint = (item: Record<string, unknown>): string =>
  JSON.stringify([item.description ?? "", item.source ?? null]);

/** A conflicting record, briefly, never a secret's values. */
const describe = (kind: string, item: Record<string, unknown>): string => {
  if (kind === "SKILL") {
    const text = textValue.parse(item.description ?? "").replace(/\s+/g, " ");
    return `${text.slice(0, 80)}${text.length > 80 ? "..." : ""} (set ${textValue.parse(item.updatedAt ?? "")})`;
  }
  if (kind === "SECRET") {
    return `fields ${((item.fields as Array<string> | undefined) ?? []).join(", ")}, set ${textValue.parse(item.updatedAt ?? "")}`;
  }
  const text = textValue.parse(item.text ?? "").replace(/\s+/g, " ");
  return `${text.slice(0, 80)}${text.length > 80 ? "..." : ""} (set ${textValue.parse(item.updatedAt ?? "")})`;
};
