import type { CreateTableCommandInput } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";

/**
 * One table holds every coordinator record. The CDK data stack defines the
 * same keys; keep the two in step.
 */
export const TABLE_KEYS = {
  partitionKey: "pk",
  sortKey: "sk",
  index: "gsi1",
  indexPartitionKey: "gsi1pk",
  indexSortKey: "gsi1sk",
  ttl: "expiresAtEpoch",
  /** Every record by its type, so listing one kind never reads the table. */
  typeIndex: "byType",
  typeAttribute: "type",
} as const;

/** How long a run's progress events are kept. */
export const EVENT_RETENTION_DAYS = 30;

/** An item's own key, when it still has one. */
export const TableKey = z.object({ pk: z.string(), sk: z.string() });

/**
 * Reads a table item as its record. The schema drops the table's own keys
 * (pk, sk, type, index keys); an item that doesn't fit fails here, named by
 * its key when it still has one, rather than travelling on as the wrong shape.
 */
export const storedRecord =
  <T>(schema: z.ZodType<T>, what: string) =>
  (item: Record<string, unknown>): T => {
    const read = schema.safeParse(item);

    if (read.success) return read.data;

    const key = TableKey.safeParse(item);
    const at = key.success ? ` ${key.data.pk} ${key.data.sk}` : "";
    throw new Error(
      `stored ${what}${at} doesn't fit its record: ${z.prettifyError(read.error)}`,
    );
  };

/**
 * Best-effort variant of `storedRecord` for scans, lists, sweeps, and queues:
 * logs a warning and returns `undefined` instead of aborting the whole batch on
 * one legacy or malformed row.
 */
export const tryStoredRecord =
  <T>(schema: z.ZodType<T>, what: string) =>
  (item: Record<string, unknown>): T | undefined => {
    const read = schema.safeParse(item);
    if (read.success) return read.data;

    const key = TableKey.safeParse(item);
    const at = key.success ? ` ${key.data.pk} ${key.data.sk}` : "";
    console.warn(
      `skipping stored ${what}${at}: ${z.prettifyError(read.error)}`,
    );
    return undefined;
  };

/** Parses every valid item in a query/scan page, warning and skipping bad rows. */
export const storedRecords =
  <T>(schema: z.ZodType<T>, what: string) =>
  (items: ReadonlyArray<Record<string, unknown>>): Array<T> => {
    const tryOne = tryStoredRecord(schema, what);
    const out: Array<T> = [];
    for (const item of items) {
      const parsed = tryOne(item);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  };

/** Every record of one type, read through the type index. */
export interface ItemsOfTypeOptions {
  readonly projection?: string;
  readonly filter?: string;
  readonly names?: Record<string, string>;
  readonly values?: Record<string, unknown>;
}

export type QueryAllInput = Omit<
  ConstructorParameters<typeof QueryCommand>[0],
  "TableName" | "ExclusiveStartKey"
>;

/** Every item a query finds, page after page. */
export const queryAllPages = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  input: QueryAllInput,
): Promise<Array<Record<string, unknown>>> => {
  const items: Array<Record<string, unknown>> = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        ...input,
        TableName: tableName,
        ExclusiveStartKey: start,
      }),
    );
    items.push(...(page.Items ?? []));
    start = page.LastEvaluatedKey;
  } while (start);
  return items;
};

export const itemsOfType = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  type: string,
  options?: ItemsOfTypeOptions,
): Promise<Array<Record<string, unknown>>> =>
  queryAllPages(client, tableName, {
    IndexName: TABLE_KEYS.typeIndex,
    KeyConditionExpression: "#type = :type",
    ExpressionAttributeNames: {
      ...options?.names,
      "#type": TABLE_KEYS.typeAttribute,
    },
    ExpressionAttributeValues: {
      ...options?.values,
      ":type": type,
    },
    ...(options?.projection
      ? { ProjectionExpression: options.projection }
      : {}),
    ...(options?.filter ? { FilterExpression: options.filter } : {}),
  });

/** A PR record's sparse-index keys while it's open; none once it's done. */
export const openPullIndex = (repository: string, number: number) => ({
  gsi1pk: INDEX.openPulls,
  gsi1sk: `${repository.toLowerCase()}#${number}`,
});

/**
 * Partition values for the sparse index. An assignment sits in QUEUE while it
 * waits for a worker and in LEASED while a worker owns it; outbox records sit
 * in OUTBOX until delivered.
 */
export const INDEX = {
  queue: "QUEUE",
  leased: "LEASED",
  outbox: "OUTBOX",
  /**
   * Queued work held because its organization reached its monthly cap,
   * sorted by organization. Off every pool's queue, so it neither scales a
   * pool up nor gets in the way of a claim.
   */
  held: "HELD",
  /** Workflow runs still going or with effects left to do. */
  workflows: "WFOPEN",
  /** PRs Kado opened that aren't done, so reconciling never reads the rest. */
  openPulls: "PROPEN",
} as const;

/**
 * Each worker pool has its own queue partition, so a pool's workers read only
 * its work and one pool's backlog never hides another's. Work for an owner
 * with no pool waits in the shared QUEUE, which laptops claim from.
 */
export const queueFor = (poolId?: string) =>
  poolId ? `${INDEX.queue}#${poolId}` : INDEX.queue;

export const key = {
  assignment: (id: string) => ({ pk: `ASG#${id}`, sk: "ASG" }),
  attempt: (assignmentId: string, attemptId: string) => ({
    pk: `ASG#${assignmentId}`,
    sk: `ATT#${attemptId}`,
  }),
  event: (assignmentId: string, eventId: string) => ({
    pk: `ASG#${assignmentId}`,
    sk: `EVT#${eventId}`,
  }),
  task: (id: string) => ({ pk: `TSK#${id}`, sk: "TSK" }),
  delivery: (source: string, deliveryId: string) => ({
    pk: `DLV#${source}#${deliveryId}`,
    sk: "DLV",
  }),
  worker: (id: string) => ({ pk: `WRK#${id}`, sk: "WRK" }),
  grant: (hash: string) => ({ pk: `GRT#${hash}`, sk: "GRT" }),
  /** A CLI sign-in waiting for its person to finish in the browser. */
  deviceLogin: (code: string) => ({ pk: `LOGIN#${code}`, sk: "LOGIN" }),
  /** A person signed in from the CLI. */
  session: (id: string) => ({ pk: `SESSION#${id}`, sk: "SESSION" }),
  /** Someone asking to put their computer in a pool. */
  joinRequest: (id: string) => ({ pk: `JOIN#${id}`, sk: "JOIN" }),
  outbox: (id: string) => ({ pk: `OBX#${id}`, sk: "OBX" }),
  repository: (name: string) => ({
    pk: `REPO#${name.toLowerCase()}`,
    sk: "REPO",
  }),
  /** How local-model runs have done in a repository. */
  localRuns: (repository: string) => ({
    pk: `LOCALRUNS#${repository.toLowerCase()}`,
    sk: "LOCALRUNS",
  }),
  /** An organization's or Kado org's workflow registry, in its partition. */
  orgWorkflows: (pk: string) => ({ pk, sk: "WORKFLOWS" }),
  /** A PR Kado opened, so CI events on it lead back to the task. */
  pullRequest: (repository: string, number: number) => ({
    pk: `PR#${repository.toLowerCase()}#${number}`,
    sk: "PR",
  }),
  board: (name: string) => ({
    pk: `BOARD#${name.toLowerCase()}`,
    sk: "BOARD",
  }),
  /** A task waiting on an issue or PR (`owner/repo#N`) to land. */
  waitOn: (ref: string, taskId: string) => ({
    pk: `WAITON#${ref.toLowerCase()}`,
    sk: `TSK#${taskId}`,
  }),
  /** A request held until the issue's card reaches a ready column. */
  hold: (contentId: string) => ({ pk: `HOLD#${contentId}`, sk: "HOLD" }),
  /** One row per configured board a piece of content (issue or PR) is on. */
  boardItem: (contentId: string, board: string) => ({
    pk: `ITEM#${contentId}`,
    sk: `BOARD#${board.toLowerCase()}`,
  }),
  pool: (id: string) => ({ pk: `POOL#${id}`, sk: "POOL" }),
  /**
   * A card's workflow run, kept with the rest of the card's runs so one
   * query finds them. `effects` on it are what Kado already did.
   */
  workflowRun: (card: string, runKey: string) => ({
    pk: `WFCARD#${card}`,
    sk: `RUN#${runKey}`,
  }),
  /** The last good Bedrock rates read from the Price List API for a region. */
  bedrockRates: (region: string) => ({
    pk: `RATES#${region}`,
    sk: "BEDROCK",
  }),
  lock: (name: string) => ({ pk: `LOCK#${name}`, sk: "LOCK" }),
  owner: (login: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: "ORG",
  }),
  /** A Slack workspace Kado serves; its channels' defaults sit beside it. */
  slackWorkspace: (team: string) => ({ pk: `SLACK#${team}`, sk: "TEAM" }),
  /** A conversation with the assistant, by its Slack thread. */
  chat: (conversation: string) => ({ pk: `CHAT#${conversation}`, sk: "CHAT" }),
  /** A change the assistant proposed, waiting for a person to confirm. */
  proposal: (id: string) => ({ pk: `PROPOSAL#${id}`, sk: "PROPOSAL" }),
  /** Something the guard held, waiting for a person to allow or deny it. */
  held: (id: string) => ({ pk: `HELD#${id}`, sk: "HELD" }),
  /** What a run has sent through Kado's tools, for the guard's limits. */
  guardCounts: (assignmentId: string) => ({
    pk: `ASG#${assignmentId}`,
    sk: "GUARD",
  }),
  /** Where the Kado team hears about help and access requests. */
  slackAdmin: () => ({ pk: "SLACKADMIN", sk: "SLACKADMIN" }),
  /** A thread handed to the Kado team, to its post in the admin channel. */
  handoff: (conversation: string) => ({
    pk: `HANDOFF#${conversation}`,
    sk: "HANDOFF",
  }),
  /** A post in the admin channel, to the thread it's about. */
  relay: (adminTs: string) => ({ pk: `RELAY#${adminTs}`, sk: "RELAY" }),
  /** The installation's model catalog: the router model, set by cloud admins. */
  modelCatalog: () => ({ pk: "MODELS", sk: "MODELS" }),
  /** A conversation (Slack thread, GitHub issue) to its newest task. */
  conversation: (id: string) => ({ pk: `CONV#${id}`, sk: "CONV" }),
  /** The one Slack workspace a GitHub organization belongs to. */
  orgLink: (org: string) => ({
    pk: `ORGLINK#${org.toLowerCase()}`,
    sk: "ORGLINK",
  }),
  /** Where a workspace's onboarding conversation stands. */
  onboarding: (team: string) => ({ pk: `SLACK#${team}`, sk: "ONBOARD" }),
  /** A Slack person's GitHub login; Slack user ids are unique across teams. */
  slackUser: (user: string) => ({ pk: `SLACKUSER#${user}`, sk: "USER" }),
  /** Who someone said a GitHub login is in Slack, for mentions only. */
  slackMention: (login: string, user: string) => ({
    pk: `GHUSER#${login.toLowerCase()}`,
    sk: `SLACK#${user}`,
  }),
  /** A request held until its sender links their GitHub login. */
  slackUserHold: (user: string, eventId: string) => ({
    pk: `SLACKUSER#${user}`,
    sk: `HOLD#${eventId}`,
  }),
  slackChannel: (team: string, channel: string) => ({
    pk: `SLACK#${team}`,
    sk: `CH#${channel}`,
  }),
  /** A Slack thread waiting to hear how work on an issue goes. */
  issueWatcher: (issueNodeId: string, thread: string) => ({
    pk: `WATCH#${issueNodeId}`,
    sk: `SLACK#${thread}`,
  }),
  /** What people told Kado to remember in a channel. */
  slackChannelNotes: (team: string, channel: string) => ({
    pk: `SLACK#${team}`,
    sk: `CHNOTES#${channel}`,
  }),
  /** How an organization works: its hours, for check-ins and nudges. */
  orgSettings: (login: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: "SETTINGS",
  }),
  /** One of an organization's roles, as it set it. */
  orgRole: (login: string, name: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: `ROLE#${name}`,
  }),
  /** An organization's models and their settings, as it set them. */
  orgModels: (login: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: "MODELS",
  }),
  /** What check-ins did about one issue or PR, for their limits. */
  checkinItem: (item: string) => ({
    pk: `CHECKIN#${item.toLowerCase()}`,
    sk: "ITEM",
  }),
  /** What the last check-in on a board reported, to say only what changed. */
  checkinReport: (board: string) => ({
    pk: `CHECKINREPORT#${board.toLowerCase()}`,
    sk: "REPORT",
  }),
  /** What a person has been asked in check-ins and hasn't answered yet. */
  checkinAsks: (team: string, user: string) => ({
    pk: `CHECKINASKS#${team}#${user}`,
    sk: "ASKS",
  }),
  /** What a check-in run found, kept until its post succeeds. */
  checkinPending: (assignmentId: string, board: string) => ({
    pk: `CHECKINPENDING#${assignmentId}`,
    sk: board.toLowerCase(),
  }),
  /** A check-in's thread: replies there answer its asks. */
  checkinThread: (team: string, channel: string, threadTs: string) => ({
    pk: `CHECKINTHREAD#${team}#${channel}`,
    sk: threadTs,
  }),
  /** The latest urgent DM a person was sent. */
  checkinUrgentDm: (team: string, user: string) => ({
    pk: `CHECKINURGENT#${team}#${user}`,
    sk: "DM",
  }),
  /** The one DM a check-in run sends a person. */
  checkinDm: (assignmentId: string, login: string) => ({
    pk: `CHECKINDM#${assignmentId}`,
    sk: login.toLowerCase(),
  }),
  /** An item a check-in run reported in its summary, so it isn't DM'd too. */
  checkinSurfaced: (assignmentId: string, item: string) => ({
    pk: `CHECKINSURFACED#${assignmentId}`,
    sk: item.toLowerCase(),
  }),
  /** How many nudges one check-in run has sent. */
  checkinRun: (assignmentId: string) => ({
    pk: `CHECKINRUN#${assignmentId}`,
    sk: "RUN",
  }),
  /** A login an organization's QA runs may use: its name and fields, never values. */
  secret: (login: string, name: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: `SECRET#${name}`,
  }),
  /**
   * What an organization's runs cost in a month ("YYYY-MM", UTC). One
   * partition per month, so a month's organizations are read together.
   */
  spend: (month: string, login: string) => ({
    pk: `SPEND#${month}`,
    sk: `ORG#${login.toLowerCase()}`,
  }),
  /**
   * What comparing Kado's figure for a month with the provider's bill
   * found, as of the last check. One item per month.
   */
  reconciliation: (month: string) => ({
    pk: `RECON#${month}`,
    sk: "MONTH",
  }),
  /** One of the notes Kado keeps about an organization. */
  note: (login: string, id: string) => ({
    pk: `ORG#${login.toLowerCase()}`,
    sk: `NOTE#${id}`,
  }),
  /**
   * A Kado org's own record. Its settings, roles, models, QA logins and
   * notes sit beside it, under the sort keys the GitHub organization
   * records use (SETTINGS, ROLE#, MODELS, SECRET#, NOTE#).
   */
  kadoOrg: (id: string) => ({ pk: kadoOrgPk(id), sk: "ORG" }),
  /** One account a Kado org connected: a GitHub org, its Slack workspace. */
  connection: (id: string, provider: string, account: string) => ({
    pk: kadoOrgPk(id),
    sk: `CONN#${provider}#${accountKey(provider, account)}`,
  }),
  /**
   * Which Kado org an account belongs to, so a GitHub login or a Slack
   * team resolves in one read. Written on a condition, so an account
   * joins one Kado org at most.
   */
  account: (provider: string, account: string) => ({
    pk: `ACCOUNT#${provider}#${accountKey(provider, account)}`,
    sk: "ACCOUNT",
  }),
  /**
   * A Kado org's budget notices this month. Its spend is the sum of its
   * GitHub organizations' rows in the same partition.
   */
  kadoSpend: (month: string, id: string) => ({
    pk: `SPEND#${month}`,
    sk: kadoOrgPk(id),
  }),
  /** An outside engine's connection to one Kado org; its id is in its token. */
  engine: (id: string) => ({ pk: `ENGINE#${id}`, sk: "CONN" }),
  /**
   * A card an engine handed over. Its id is made from the engine, run and step, so
   * a second delivery of the same step finds the first card.
   */
  engineCard: (org: string, card: string) => ({
    pk: `ENGINECARD#${org.toLowerCase()}`,
    sk: `CARD#${card}`,
  }),
  /** Any record in a partition a scope names, such as a Kado org's role. */
  scoped: (pk: string, sk: string) => ({ pk, sk }),
};

/** The partition holding a Kado org's records. */
export const kadoOrgPk = (id: string) => `KORG#${id.toLowerCase()}`;

/** The partition holding a GitHub organization's records. */
export const githubOrgPk = (login: string) => `ORG#${login.toLowerCase()}`;

/** GitHub logins and labels ignore case; Slack team ids keep theirs. */
export const accountKey = (provider: string, account: string) =>
  provider === "slack" ? account : account.toLowerCase();

export const createTableInput = (
  tableName: string,
): CreateTableCommandInput => ({
  TableName: tableName,
  BillingMode: "PAY_PER_REQUEST",
  AttributeDefinitions: [
    { AttributeName: TABLE_KEYS.partitionKey, AttributeType: "S" },
    { AttributeName: TABLE_KEYS.sortKey, AttributeType: "S" },
    { AttributeName: TABLE_KEYS.indexPartitionKey, AttributeType: "S" },
    { AttributeName: TABLE_KEYS.indexSortKey, AttributeType: "S" },
    { AttributeName: TABLE_KEYS.typeAttribute, AttributeType: "S" },
  ],
  KeySchema: [
    { AttributeName: TABLE_KEYS.partitionKey, KeyType: "HASH" },
    { AttributeName: TABLE_KEYS.sortKey, KeyType: "RANGE" },
  ],
  GlobalSecondaryIndexes: [
    {
      IndexName: TABLE_KEYS.index,
      KeySchema: [
        { AttributeName: TABLE_KEYS.indexPartitionKey, KeyType: "HASH" },
        { AttributeName: TABLE_KEYS.indexSortKey, KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
    {
      IndexName: TABLE_KEYS.typeIndex,
      KeySchema: [
        { AttributeName: TABLE_KEYS.typeAttribute, KeyType: "HASH" },
        { AttributeName: TABLE_KEYS.partitionKey, KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
  ],
});
