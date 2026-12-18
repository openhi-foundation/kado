import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { CoordinatorError, isConditionalFailure } from "./errors";
import { personId } from "./ohir";

/*
 * Kado's events as an OCEL 2.0 object-centric event log
 * (https://www.ocel-standard.org). One event can touch several objects: a
 * card, a pull request and a person. Objects are typed with OHIR resource
 * names (`@openhi/types`): a card is a `Task`, a person a `Person`, a pull
 * request a `DocumentReference` and a run a `Provenance`. Kado only records
 * and exports the log; process mining is left to whatever reads it, such as
 * a connected GraphFlow.
 */

/** The events Kado records. */
export const OCEL_EVENT_TYPES = [
  "card_moved",
  "run_started",
  "run_finished",
  "question_asked",
  "approval_given",
  "pull_request_opened",
  "pull_request_merged",
] as const;
export type OcelEventType = (typeof OCEL_EVENT_TYPES)[number];

/** The OHIR resource types objects in the log have. */
export const OCEL_OBJECT_TYPES = [
  "Task",
  "Provenance",
  "DocumentReference",
  "Person",
] as const;
export type OcelObjectType = (typeof OCEL_OBJECT_TYPES)[number];

export type OcelValue = string | number | boolean;

/** An object an event touched, and how. */
export interface OcelRef {
  readonly type: OcelObjectType;
  readonly id: string;
  /** How the event relates to it, such as "card" or "actor". */
  readonly qualifier: string;
  /** What the event says about the object at that time. */
  readonly attributes?: Record<string, OcelValue>;
}

/** One event as Kado records it. */
export interface OcelEventInput {
  /** Stable for the thing that happened, so recording it again adds nothing. */
  readonly id: string;
  readonly type: OcelEventType;
  /** ISO timestamp. */
  readonly time: string;
  readonly objects: ReadonlyArray<OcelRef>;
  readonly attributes?: Record<string, OcelValue>;
}

/** The OCEL 2.0 JSON format. */
export interface OcelLog {
  readonly objectTypes: Array<{
    name: string;
    attributes: Array<{ name: string; type: string }>;
  }>;
  readonly eventTypes: Array<{
    name: string;
    attributes: Array<{ name: string; type: string }>;
  }>;
  readonly objects: Array<{
    id: string;
    type: string;
    attributes: Array<{ name: string; time: string; value: OcelValue }>;
    relationships: Array<{ objectId: string; qualifier: string }>;
  }>;
  readonly events: Array<{
    id: string;
    type: string;
    time: string;
    attributes: Array<{ name: string; value: OcelValue }>;
    relationships: Array<{ objectId: string; qualifier: string }>;
  }>;
}

/** An object's id in the log: its type and its own id, so ids never collide. */
export const ocelObjectId = (type: OcelObjectType, id: string) =>
  `${type}/${id}`;

/** A person's reference, by GitHub login. */
export const personRef = (login: string, qualifier: string): OcelRef => ({
  type: "Person",
  id: personId(login),
  qualifier,
  attributes: { login },
});

const typeOf = (value: OcelValue) =>
  typeof value === "number"
    ? Number.isInteger(value)
      ? "integer"
      : "float"
    : typeof value === "boolean"
      ? "boolean"
      : "string";

/** The log for some stored events, oldest first. */
export const toOcel = (events: ReadonlyArray<OcelEventInput>): OcelLog => {
  const sorted = [...events].sort(
    (a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id),
  );
  const objects = new Map<
    string,
    {
      type: string;
      latest: Map<string, OcelValue>;
      history: Array<{ name: string; time: string; value: OcelValue }>;
    }
  >();
  const objectAttributes = new Map<string, Map<string, string>>();
  const eventAttributes = new Map<string, Map<string, string>>();
  const note = (
    into: Map<string, Map<string, string>>,
    type: string,
    name: string,
    value: OcelValue,
  ) => {
    const names = into.get(type) ?? new Map<string, string>();
    names.set(name, names.get(name) ?? typeOf(value));
    into.set(type, names);
  };

  const out: OcelLog["events"] = [];
  for (const event of sorted) {
    for (const ref of event.objects) {
      const id = ocelObjectId(ref.type, ref.id);
      const object = objects.get(id) ?? {
        type: ref.type,
        latest: new Map<string, OcelValue>(),
        history: [],
      };
      for (const [name, value] of Object.entries(ref.attributes ?? {})) {
        // Only a change is a new value of the attribute.
        if (object.latest.get(name) !== value) {
          object.latest.set(name, value);
          object.history.push({ name, time: event.time, value });
        }
        note(objectAttributes, ref.type, name, value);
      }
      objects.set(id, object);
    }
    for (const [name, value] of Object.entries(event.attributes ?? {})) {
      note(eventAttributes, event.type, name, value);
    }
    out.push({
      id: event.id,
      type: event.type,
      time: event.time,
      attributes: Object.entries(event.attributes ?? {}).map(
        ([name, value]) => ({ name, value }),
      ),
      relationships: event.objects.map((ref) => ({
        objectId: ocelObjectId(ref.type, ref.id),
        qualifier: ref.qualifier,
      })),
    });
  }

  const declared = (
    from: Map<string, Map<string, string>>,
    names: ReadonlyArray<string>,
  ) =>
    names.map((name) => ({
      name,
      attributes: [...(from.get(name) ?? [])].map(([n, type]) => ({
        name: n,
        type,
      })),
    }));

  return {
    objectTypes: declared(objectAttributes, OCEL_OBJECT_TYPES),
    eventTypes: declared(eventAttributes, OCEL_EVENT_TYPES),
    objects: [...objects].map(([id, object]) => ({
      id,
      type: object.type,
      // The history of each attribute, not the latest alone.
      attributes: object.history,
      relationships: [],
    })),
    events: out,
  };
};

/** Most events one export page holds. */
export const OCEL_PAGE_DEFAULT = 1000;
export const OCEL_PAGE_MAX = 5000;

/**
 * Which events to read: from a time, after a cursor, at most `limit`. Both
 * `since` and the cursor are in recording time, not event time, so an event
 * recorded late, with an earlier timestamp (a pull request's `openedAt`, a
 * delayed delivery), still comes after a cursor a consumer already holds.
 */
export interface OcelPageQuery {
  /** ISO timestamp; events recorded before it are left out. */
  readonly since?: string;
  /** The `next` of the previous page. */
  readonly after?: string;
  readonly limit?: number;
}

export interface OcelPage {
  readonly events: Array<OcelEventInput>;
  /** Pass as `after` for the next page; absent on the last. */
  readonly next?: string;
}

/** An ISO timestamp, normalized; undefined when it isn't one. */
export const isoTime = (value: string): string | undefined => {
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined;
  }
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
};

/** A page cursor is an event's time and id; false when it isn't one. */
export const isCursor = (value: string): boolean => {
  const at = value.indexOf("#");
  return (
    at > 0 &&
    at < value.length - 1 &&
    isoTime(value.slice(0, at)) === value.slice(0, at)
  );
};

/** An event with the time Kado recorded it, which orders the export. */
interface Entry {
  readonly recordedAt: string;
  readonly event: OcelEventInput;
}

const cursorOf = (entry: Entry) => `${entry.recordedAt}#${entry.event.id}`;

const byCursor = (a: Entry, b: Entry) =>
  cursorOf(a) < cursorOf(b) ? -1 : cursorOf(a) > cursorOf(b) ? 1 : 0;

const pageSize = (limit: number | undefined) =>
  Math.min(Math.max(1, Math.floor(limit ?? OCEL_PAGE_DEFAULT)), OCEL_PAGE_MAX);

/**
 * An organization's events, kept as they happen and exported as OCEL 2.0.
 * Recording one is safe to repeat: the first write of an id stands. Events
 * are kept in time order so an export can be read a page at a time.
 */
export class EventLog {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private pk(owner: string) {
    return `OCEL#${owner.toLowerCase()}`;
  }

  /** Records an event for `owner`; false when it was already recorded. */
  public async record(owner: string, input: OcelEventInput): Promise<boolean> {
    const event = { ...input, time: new Date(input.time).toISOString() };
    const recordedAt = this.now().toISOString();
    const pk = this.pk(owner);
    try {
      // The id marks the event as recorded, whatever time it carries.
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: { pk, sk: `ID#${event.id}`, type: "ocel_id" },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk,
                  sk: `EVT#${recordedAt}#${event.id}`,
                  type: "ocel_event",
                  owner: owner.toLowerCase(),
                  recordedAt,
                  event,
                },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** One page of the organization's events, oldest recorded first. */
  public async list(
    owner: string,
    query: OcelPageQuery = {},
  ): Promise<OcelPage> {
    const page = await this.read(owner, query);
    return {
      events: page.entries.map((e) => e.event),
      ...(page.next ? { next: page.next } : {}),
    };
  }

  private async read(
    owner: string,
    query: OcelPageQuery,
  ): Promise<{ entries: Array<Entry>; next?: string }> {
    const limit = pageSize(query.limit);
    const page = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :lo AND :hi",
        ExpressionAttributeValues: {
          ":pk": this.pk(owner),
          ":lo": `EVT#${query.after ?? query.since ?? ""}`,
          ":hi": "EVT#~",
        },
        // One past a page, so a full last page isn't followed by an empty one.
        Limit: limit + 2,
      }),
    );
    const events = (page.Items ?? [])
      .map((item) => item as unknown as Entry)
      // The cursor's own event was on the previous page.
      .filter((event) => !query.after || cursorOf(event) > query.after)
      .sort(byCursor);
    const kept = events.slice(0, limit);
    // DynamoDB stops at 1 MB too, leaving a LastEvaluatedKey with fewer items.
    const truncated = Boolean(page.LastEvaluatedKey);
    const resume = kept.length
      ? cursorOf(kept[kept.length - 1])
      : String(page.LastEvaluatedKey?.sk ?? "").slice("EVT#".length);
    return {
      entries: kept,
      ...(events.length > limit || (truncated && resume)
        ? { next: resume }
        : {}),
    };
  }

  /** One page of the log of one or more owners, as OCEL 2.0. */
  public async export(
    owners: ReadonlyArray<string> | string,
    query: OcelPageQuery = {},
  ): Promise<{ log: OcelLog; next?: string }> {
    const limit = pageSize(query.limit);
    const asked = [
      ...new Set(
        (typeof owners === "string" ? [owners] : owners).map((o) =>
          o.toLowerCase(),
        ),
      ),
    ];
    // A cursor names an event; it must be one of these owners' own.
    if (query.after) {
      const id = query.after.slice(query.after.indexOf("#") + 1);
      const found = await Promise.all(
        asked.map((owner) =>
          this.client.send(
            new GetCommand({
              TableName: this.tableName,
              Key: { pk: this.pk(owner), sk: `ID#${id}` },
            }),
          ),
        ),
      );
      if (!found.some((f) => f.Item)) {
        throw new CoordinatorError("bad_request", "after is not a cursor here");
      }
    }
    const pages = await Promise.all(
      asked.map((owner) => this.read(owner, { ...query, limit })),
    );
    const merged = pages.flatMap((p) => p.entries).sort(byCursor);
    const kept = merged.slice(0, limit);
    // More to read when any owner has more, or the merge overflowed a page.
    const more = merged.length > limit || pages.some((p) => p.next);
    return {
      log: toOcel(kept.map((e) => e.event)),
      ...(more
        ? {
            next: kept.length
              ? cursorOf(kept[kept.length - 1])
              : pages
                  .map((p) => p.next)
                  .filter(Boolean)
                  .sort()[0],
          }
        : {}),
    };
  }
}
