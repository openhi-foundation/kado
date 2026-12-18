import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import type {
  AssignmentRecord,
  OcelEventInput,
  OutboxRecord,
  DynamoDbLocal,
} from "../src";
import { scopeByPk } from "../src/coordinator/domains/orgs/accounts";
import { orgFiles } from "../src/coordinator/domains/orgs/roles";
import { getItem } from "../src/substrate/utils/dynamo";
import {
  createDocumentClient,
  createTable,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  FileArtifactStore,
  MAX_DELIVERY_ATTEMPTS,
  Coordinator,
  EngineCards,
  Router,
  RoleCatalog,
  Dispatcher,
  EventLog,
  key,
  personRef,
  toOcel,
} from "../src";
import { logApproval, recordRunEvent } from "../src/substrate/middleware/ocel";
import type { CoordinatorContext } from "../src/substrate/middleware/context";
import {
  mergeBaseRoles,
  resolveCoordinatorConfig,
} from "../src/substrate/middleware/context";

const card = { type: "Task", id: "I_1", qualifier: "card" } as const;
const pull = {
  type: "DocumentReference",
  id: "acme/app#7",
  qualifier: "pull_request",
} as const;

const events: Array<OcelEventInput> = [
  {
    id: "b",
    type: "pull_request_opened",
    time: "2026-12-02T00:00:00.000Z",
    objects: [card, pull, personRef("Sam", "requester")],
  },
  {
    id: "a",
    type: "card_moved",
    time: "2026-12-01T00:00:00.000Z",
    attributes: { board: "acme/1", to: "In progress" },
    objects: [{ ...card, attributes: { column: "In progress" } }],
  },
  {
    id: "c",
    type: "card_moved",
    time: "2026-12-03T00:00:00.000Z",
    attributes: { board: "acme/1", to: "Done" },
    objects: [{ ...card, attributes: { column: "Done" } }],
  },
];

describe("OCEL 2.0 export", () => {
  const log = toOcel(events);

  it("orders events by time and links each to every object it touched", () => {
    expect(log.events.map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(log.events[1].relationships).toEqual([
      { objectId: "Task/I_1", qualifier: "card" },
      { objectId: "DocumentReference/acme/app#7", qualifier: "pull_request" },
      { objectId: "Person/gh-sam", qualifier: "requester" },
    ]);
  });

  it("types objects with OHIR resource names, once each", () => {
    expect(log.objects.map((o) => [o.id, o.type])).toEqual([
      ["Task/I_1", "Task"],
      ["DocumentReference/acme/app#7", "DocumentReference"],
      ["Person/gh-sam", "Person"],
    ]);
    expect(log.objectTypes.map((t) => t.name)).toEqual([
      "Task",
      "Provenance",
      "DocumentReference",
      "Person",
    ]);
  });

  it("keeps the history of an attribute that changed", () => {
    const task = log.objects.find((o) => o.id === "Task/I_1")!;
    expect(task.attributes.map((a) => a.value)).toEqual([
      "In progress",
      "Done",
    ]);
    expect(
      log.eventTypes.find((t) => t.name === "card_moved")?.attributes,
    ).toEqual([
      { name: "board", type: "string" },
      { name: "to", type: "string" },
    ]);
  });
});

let dynamo: DynamoDbLocal;
beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);
afterAll(async () => {
  await dynamo?.stop();
});

const eventTable = async () => {
  const { endpoint } = dynamo;
  const tableName = `kado-ocel-${crypto.randomUUID()}`;
  await createTable(endpoint, tableName);
  return {
    client: createDocumentClient({ ...LOCAL_AWS_CONFIG, endpoint }),
    tableName,
  };
};

describe("the event log store", () => {
  it("records an event once and lists it back", async () => {
    const { client, tableName } = await eventTable();
    let clock = "2026-12-05T00:00:00.000Z";
    const log = new EventLog(client, tableName, () => new Date(clock));

    expect(await log.record("Acme", events[1])).toBe(true);
    expect(await log.record("acme", events[1])).toBe(false);
    // Same id at another time is still the same event.
    expect(
      await log.record("acme", { ...events[1], time: "2027-01-01T00:00:00Z" }),
    ).toBe(false);
    expect((await log.export("acme")).log.events).toHaveLength(1);
    expect(
      (await log.list("acme", { since: "2026-12-06T00:00:00.000Z" })).events,
    ).toEqual([]);
    clock = "2026-12-07T00:00:00.000Z";
    expect(
      (await log.list("acme", { since: "2026-12-05T00:00:00.000Z" })).events,
    ).toHaveLength(1);
  });

  it("gives a consumer an event recorded late with an earlier time", async () => {
    const { client, tableName } = await eventTable();
    let clock = "2026-12-05T00:00:00.000Z";
    const log = new EventLog(client, tableName, () => new Date(clock));

    await log.record("acme", events[2]); // time 12-03
    const first = await log.export("acme");
    expect(first.next).toBeUndefined();
    // Read up to here; now a pull request opened on 12-01 is recorded.
    const cursor = `${clock}#${events[2].id}`;
    clock = "2026-12-06T00:00:00.000Z";
    await log.record("acme", events[1]); // time 12-01, older than the cursor
    const next = await log.export("acme", { after: cursor });
    expect(next.log.events.map((e) => e.id)).toEqual(["a"]);
  });

  it("offers a next cursor when DynamoDB cuts a page short at 1 MB", async () => {
    const { client, tableName } = await eventTable();
    const log = new EventLog(client, tableName);
    for (const e of events) {
      await log.record("acme", e);
    }
    // Force DynamoDB to return a real LastEvaluatedKey before the requested limit.
    client.middlewareStack.add(
      (next) => async (args) => {
        if ("KeyConditionExpression" in args.input) {
          args.input.Limit = 1;
        }
        return next(args);
      },
      { step: "initialize", name: "short-query-page" },
    );
    const first = await log.export("acme", { limit: 10 });
    expect(first.log.events).toHaveLength(1);
    expect(first.next).toBeDefined();
  });

  it("pages the log by cursor, oldest first", async () => {
    const { client, tableName } = await eventTable();
    const log = new EventLog(client, tableName);
    for (const e of events) {
      await log.record("acme", e);
    }
    const first = await log.export("acme", { limit: 2 });
    expect(first.log.events.map((e) => e.id)).toEqual(["a", "b"]);
    expect(first.next).toBeDefined();
    const second = await log.export("acme", { limit: 2, after: first.next });
    expect(second.log.events.map((e) => e.id)).toEqual(["c"]);
    expect(second.next).toBeUndefined();
  });
});

const ASSIGNMENT: AssignmentRecord = {
  assignmentId: "asg1",
  taskId: "tsk1",
  repository: "acme/app",
  title: "A private card title",
  instructions: "Update the app",
  baseRef: "main",
  requiredCapabilities: [],
  state: "running",
  generation: 1,
  source: {
    kind: "github",
    deliveryId: "delivery1",
    context: {
      issueNodeId: "I_1",
      repository: "acme/app",
      issueNumber: 3,
      requestedBy: "Sam",
    },
  },
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
};

class OcelCoordinator extends Coordinator {
  public logFailure?: Error;

  public override async recordRunEvent(record: OutboxRecord) {
    if (this.logFailure) {
      throw this.logFailure;
    }
    await super.recordRunEvent(record);
  }

  public override logApproval(
    assignment: AssignmentRecord,
    by: string | undefined,
  ) {
    return super.logApproval(assignment, by);
  }
}

const coordinatorOver = async (...records: Array<OutboxRecord>) => {
  const { client, tableName } = await eventTable();
  // Each reading of the clock is a second later, as recording order shows.
  let ticks = 0;
  const options = {
    client,
    tableName,
    artifacts: new FileArtifactStore(tmpdir()),
    now: () =>
      new Date(Date.parse("2026-12-05T00:00:00.000Z") + 1000 * ticks++),
  };
  const c = new OcelCoordinator(options);
  const task = {
    type: "task",
    ...key.task(ASSIGNMENT.taskId),
    taskId: ASSIGNMENT.taskId,
    title: ASSIGNMENT.title,
    assignmentIds: [ASSIGNMENT.assignmentId],
    createdAt: ASSIGNMENT.createdAt,
    source: ASSIGNMENT.source,
  };
  const assignment = {
    ...key.assignment(ASSIGNMENT.assignmentId),
    type: "assignment",
    ...ASSIGNMENT,
  };
  for (const Item of [
    task,
    assignment,
    ...records.map((record) => ({
      ...key.outbox(record.outboxId),
      type: "outbox",
      ...record,
    })),
  ]) {
    await client.send(new PutCommand({ TableName: tableName, Item }));
  }
  return { c, options };
};

const logged = async (c: Coordinator) => (await c.events.list("acme")).events;

const outbox = (
  state: OutboxRecord["state"],
  id = "o1",
  minute = 0,
): OutboxRecord => ({
  outboxId: id,
  taskId: ASSIGNMENT.taskId,
  assignmentId: ASSIGNMENT.assignmentId,
  state,
  detail: { question: "Is the secret in the vault?" },
  source: ASSIGNMENT.source,
  createdAt: `2026-12-05T01:0${minute}:00.000Z`,
});

describe("the coordinator records events", () => {
  it("logs a card move once, after it is stored, however often it is reported", async () => {
    const { c } = await coordinatorOver();
    await c.putBoardItem("I_1", "acme/1", "item", "Todo");
    await c.putBoardItem("I_1", "acme/1", "item", "Todo");
    await c.putBoardItem("I_1", "acme/1", "item", "Doing");
    const moves = await logged(c);
    expect(moves.map((e) => [e.type, e.attributes])).toEqual([
      ["card_moved", { board: "acme/1", to: "Todo" }],
      ["card_moved", { board: "acme/1", from: "Todo", to: "Doing" }],
    ]);
    expect(moves[1].objects).toEqual([
      { type: "Task", id: "I_1", qualifier: "card" },
    ]);
  });

  it("logs a PR opening once with its card and requester, and its merge once", async () => {
    const { c } = await coordinatorOver();
    const record = { repository: "acme/app", number: 7, taskId: "tsk1" };
    await c.putPullRequest(record);
    await c.putPullRequest(record);
    await c.updatePullRequest("acme/app", 7, {
      mergedAt: "2026-12-06T00:00:00.000Z",
      done: true,
    });
    await c.updatePullRequest("acme/app", 7, {
      mergedAt: "2026-12-06T00:00:00.000Z",
      done: true,
    });
    const [opened, merged, ...rest] = await logged(c);
    expect(rest).toEqual([]);
    expect(opened.type).toBe("pull_request_opened");
    expect(opened.objects.map((o) => `${o.type}:${o.qualifier}`)).toEqual([
      "DocumentReference:pull_request",
      "Task:card",
      "Person:requester",
    ]);
    expect(merged.type).toBe("pull_request_merged");
    expect(merged.objects.map((o) => o.qualifier)).toEqual([
      "pull_request",
      "card",
    ]);
  });

  it("logs an approval with the approver", async () => {
    const { c } = await coordinatorOver();
    await c.logApproval(ASSIGNMENT, "lee");
    await c.logApproval(ASSIGNMENT, "lee");
    const logEvents = await logged(c);
    expect(logEvents).toHaveLength(1);
    expect(logEvents[0].type).toBe("approval_given");
    expect(logEvents[0].objects.map((o) => o.qualifier)).toEqual([
      "card",
      "run",
      "approver",
    ]);
  });

  it("logs a run's start, question and finish once each, without free text", async () => {
    const { c } = await coordinatorOver();
    const states: Array<OutboxRecord["state"]> = [
      "running",
      "waiting_for_input",
      "succeeded",
      "claimed",
    ];
    for (const [minute, state] of states.entries()) {
      await c.recordRunEvent(outbox(state, `o-${state}`, minute));
      await c.recordRunEvent(outbox(state, `o-${state}`, minute));
    }
    const logEvents = await logged(c);
    expect(logEvents.map((e) => e.type)).toEqual([
      "run_started",
      "question_asked",
      "run_finished",
    ]);
    expect(JSON.stringify(logEvents)).not.toContain("vault");
    expect(JSON.stringify(logEvents)).not.toContain("private card title");
  });

  it("never fails the write it follows when the log can't be written", async () => {
    const { c, options } = await coordinatorOver();
    let failures = 0;
    options.client.middlewareStack.add(
      (next) => async (args) => {
        if ("TransactItems" in args.input) {
          failures++;
          throw new Error("ThrottlingException");
        }
        return next(args);
      },
      { step: "initialize", name: "fail-event-writes" },
    );
    await c.putBoardItem("I_1", "acme/1", "item", "Todo");
    await c.putPullRequest({
      repository: "acme/app",
      number: 7,
      taskId: "tsk1",
    });
    await c.updatePullRequest("acme/app", 7, {
      mergedAt: "2026-12-06T00:00:00.000Z",
    });
    await c.recordRunEvent(outbox("running"));
    await c.recordRunEvent(outbox("waiting_for_input", "q1", 1));
    await c.logApproval(ASSIGNMENT, "lee");
    expect(failures).toBeGreaterThan(0);
    // And with the lookups throwing, too.
    let failedReads = 0;
    options.client.middlewareStack.add(
      (next) => async (args) => {
        if (
          "Key" in args.input &&
          isDeepStrictEqual(args.input.Key, key.task(ASSIGNMENT.taskId))
        ) {
          failedReads++;
          throw new Error("boom");
        }
        return next(args);
      },
      { step: "initialize", name: "fail-task-reads" },
    );
    await c.putPullRequest({
      repository: "acme/app",
      number: 8,
      taskId: "tsk1",
    });
    await c.recordRunEvent(outbox("running", "o2"));
    await c.recordRunEvent(outbox("waiting_for_input", "q2", 2));
    expect(failedReads).toBeGreaterThan(0);
    expect(await logged(c)).toEqual([]);
  });

  it("records the run event even when there is no target or delivery fails", async () => {
    const running = outbox("running", "a");
    const finished = {
      ...outbox("succeeded", "b"),
      deliveryAttempts: MAX_DELIVERY_ATTEMPTS,
    };
    const { c, options } = await coordinatorOver(running, finished);
    const dispatcher = new Dispatcher(c, [], {
      kind: "log",
      deliver: async () => {
        throw new Error("permanent");
      },
    });
    const result = await dispatcher.dispatch([running]);
    expect(result.failed).toEqual([{ outboxId: "a", error: "permanent" }]);
    expect((await logged(c)).map((e) => e.id)).toEqual(["run_started:a"]);
    // A record parked after too many tries is recorded too.
    await new Dispatcher(c, []).dispatch([finished]);
    const parked = await getItem(options, key.outbox("b"), true);
    expect(parked).toMatchObject({
      outboxId: "b",
      parkedAt: expect.any(String),
    });
    expect((await logged(c)).map((e) => e.id)).toEqual([
      "run_started:a",
      "run_finished:b",
    ]);
  });

  it("is not held up by a slow event log", async () => {
    const running = outbox("running", "a");
    const { c, options } = await coordinatorOver(running);
    const blocked = Promise.withResolvers<void>();
    const recording = spyOn(c, "recordRunEvent");
    let waiting = false;
    options.client.middlewareStack.add(
      (next) => async (args) => {
        if ("TransactItems" in args.input) {
          waiting = true;
          await blocked.promise;
        }
        return next(args);
      },
      { step: "initialize", name: "delay-event-log" },
    );
    const dispatcher = new Dispatcher(c, []);
    try {
      const result = await dispatcher.dispatch([running]);
      expect(waiting).toBe(true);
      expect(result.delivered).toBe(1);
    } finally {
      blocked.resolve();
      await Promise.all(recording.mock.results.map((result) => result.value));
      recording.mockRestore();
    }
    expect((await logged(c)).map((event) => event.id)).toEqual([
      "run_started:a",
    ]);
  });

  it("delivers a record even when recording its event throws", async () => {
    const delivered: Array<string> = [];
    const records = [outbox("running", "a"), outbox("running", "b")];
    const { c } = await coordinatorOver(...records);
    c.logFailure = new Error("log down");
    const dispatcher = new Dispatcher(c, [], {
      kind: "log",
      deliver: async (r: OutboxRecord) => void delivered.push(r.outboxId),
    });
    const result = await dispatcher.dispatch(records);
    expect(delivered).toEqual(["a", "b"]);
    expect(result).toEqual({ delivered: 2, failed: [] });
  });
});

const routed = async () => {
  const { c: coordinator, options } = await coordinatorOver();
  const { client, tableName } = options;
  const log = coordinator.events;
  await log.record("acme", events[0]);
  await log.record("acme", events[1]);
  await log.record("other", { ...events[2], id: "x" });
  await coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
  await coordinator.kadoOrgs.connect(
    "mercury",
    { provider: "github", accountId: "acme" },
    "admin",
  );
  const cards = new EngineCards(client, tableName);
  const router = new Router({
    coordinator,
    adminToken: async () => "admin",
    engine: cards,
  });
  const call = (path: string, token?: string) =>
    router.handle({
      method: "GET",
      path: path.split("?")[0],
      headers: token ? { authorization: `Bearer ${token}` } : {},
      query: Object.fromEntries(new URL(`http://x${path}`).searchParams),
    });
  const connect = async (org: string) => {
    const response = await router.handle({
      method: "POST",
      path: `/v1/admin/kado-orgs/${org}/engines`,
      headers: { authorization: "Bearer admin" },
      body: JSON.stringify({ name: "e" }),
    });
    return z.object({ token: z.string() }).parse(response.body).token;
  };
  return { call, connect, cards, options };
};

describe("export scoping and routes", () => {
  it("rejects a cursor taken from another owner's export", async () => {
    const { client, tableName } = await eventTable();
    const log = new EventLog(client, tableName);
    for (const e of events) {
      await log.record("org-b", e);
    }
    await log.record("org-a", { ...events[0], id: "own" });
    const b = await log.export("org-b", { limit: 1 });
    expect(b.next).toBeDefined();
    await expect(log.export("org-a", { after: b.next })).rejects.toThrow(
      "not a cursor here",
    );
    expect(
      (await log.export("org-b", { after: b.next })).log.events,
    ).toHaveLength(2);
  });

  it("keeps one owner key whatever the case", async () => {
    const { client, tableName } = await eventTable();
    const log = new EventLog(client, tableName);
    await log.record("AcMe", events[0]);
    expect((await log.export("acme")).log.events).toHaveLength(1);
    expect((await log.export("ACME")).log.events).toHaveLength(1);
  });

  it("serves the engine's own org log with a next cursor", async () => {
    const { call, connect } = await routed();
    const token = await connect("mercury");
    const res = await call("/v1/engine/events?limit=1", token);
    expect(res.status).toBe(200);
    expect(
      z.object({ events: z.array(z.unknown()) }).parse(res.body).events,
    ).toHaveLength(1);
    const next = res.headers?.["x-next-cursor"];
    expect(next).toBeDefined();
    assert(next);
    const page2 = await call(
      `/v1/engine/events?limit=1&after=${encodeURIComponent(next)}`,
      token,
    );
    expect(page2.status).toBe(200);
    expect(page2.headers?.["x-next-cursor"]).toBeUndefined();
  });

  it("refuses a missing or invalid token", async () => {
    const { call } = await routed();
    expect((await call("/v1/engine/events")).status).toBe(401);
    expect((await call("/v1/engine/events", "kado_nope")).status).toBe(401);
  });

  it("refuses bad since, after and limit values", async () => {
    const { call, connect } = await routed();
    const token = await connect("mercury");
    for (const q of [
      "since=yesterday",
      "after=nope",
      "limit=0",
      "limit=abc",
      "limit=5001",
    ]) {
      expect((await call(`/v1/engine/events?${q}`, token)).status).toBe(400);
    }
    expect((await call("/v1/engine/events?limit=5000", token)).status).toBe(
      200,
    );
  });

  it("answers 404 when the engine's org has no scope", async () => {
    const { call, connect, cards, options } = await routed();
    const token = await connect("lost");
    // A nonempty unseeded name resolves to an org of one. Exercise a
    // damaged connection that lost its scope but still authenticates.
    const { id } = await cards.authenticate(token);
    await options.client.send(
      new UpdateCommand({
        TableName: options.tableName,
        Key: key.engine(id),
        UpdateExpression: "REMOVE #connection.#org",
        ExpressionAttributeNames: {
          "#connection": "connection",
          "#org": "org",
        },
      }),
    );
    expect((await call("/v1/engine/events", token)).status).toBe(404);
  });

  it("falls back to raw task and assignment reads when optional context hooks are omitted", async () => {
    const { c, options } = await coordinatorOver();
    const bareCtx: CoordinatorContext = {
      ...resolveCoordinatorConfig(options),
      events: c.events,
      kadoOrgs: c.kadoOrgs,
      baseRoles: mergeBaseRoles(),
      roles: new RoleCatalog(async (pk) =>
        orgFiles(bareCtx, await scopeByPk(bareCtx, pk)),
      ),
    };

    await logApproval(bareCtx, ASSIGNMENT, "lee");
    await recordRunEvent(bareCtx, outbox("running", "o-raw", 0));

    const logEvents = await logged(c);
    expect(logEvents.map((e) => e.type)).toEqual([
      "approval_given",
      "run_started",
    ]);
    expect(logEvents[0].objects.map((o) => o.qualifier)).toEqual([
      "card",
      "run",
      "approver",
    ]);
    expect(logEvents[1].objects.map((o) => o.qualifier)).toEqual([
      "card",
      "run",
      "requester",
    ]);
  });
});
