import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  DynamoOutboxStore,
  FileArtifactStore,
  keyAccountOf,
  LOCAL_AWS_CONFIG,
  nestKeyId,
  OpenHiOutbox,
  OpenHiSync,
  OrgMemory,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type SyncFetch,
} from "../src";
import type { ContextNest } from "../src/contextnest";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const goal = { resourceType: "Goal", id: "g1", description: { text: "Ship" } };
const lookup = async () => ["93.184.216.34"];

const setup = async () => {
  const tableName = `kado-openhi-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let clock = Date.parse("2026-12-11T00:00:00Z");
  const now = () => new Date(clock);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const sent: Array<{ url: string; body: string }> = [];
  const fetch: SyncFetch = async (url, init) => {
    sent.push({ url, body: init.body });
    return { status: 200 };
  };
  const store = new DynamoOutboxStore(client, tableName);
  const outbox = new OpenHiOutbox(store, { fetch, now, lookup });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now,
  });
  return {
    client,
    tableName,
    store,
    outbox,
    sent,
    coordinator,
    now,
    tick: (ms: number) => (clock += ms),
  };
};

const raw = async (s: Awaited<ReturnType<typeof setup>>, org: string) => {
  const entry = await s.store.latest(org, "Goal", "g1");
  const { Item } = await s.client.send(
    new GetCommand({
      TableName: s.tableName,
      Key: {
        pk: `OPENHI_OUTBOX#${org}`,
        sk: `Goal#g1#${String(entry!.seq).padStart(12, "0")}`,
      },
    }),
  );
  return Item!;
};

describe("DynamoOutboxStore", () => {
  it("queues, supersedes older pending versions, and sends only the newest", async () => {
    const s = await setup();
    await s.outbox.enqueue("acme", goal);
    await s.outbox.enqueue("acme", { ...goal, description: { text: "v2" } });
    expect((await s.store.latest("acme", "Goal", "g1"))?.seq).toBe(2);
    const due = await s.store.due("acme", s.now().toISOString(), 10);
    expect(due.map((e) => e.seq)).toEqual([2]);
    expect(
      await s.outbox.drain("acme", { url: "https://api.openhi.org", key: "k" }),
    ).toEqual({ sent: 1, retried: 0, dead: 0 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].body).toContain("v2");
    expect(await s.store.due("acme", s.now().toISOString(), 10)).toEqual([]);
  });

  it("keeps every version when two writers race for the same number", async () => {
    const s = await setup();
    const results = await Promise.all([
      s.outbox.enqueue("acme", { ...goal, description: { text: "a" } }),
      s.outbox.enqueue("acme", { ...goal, description: { text: "b" } }),
      s.outbox.enqueue("acme", { ...goal, description: { text: "c" } }),
    ]);
    expect(results.map((r) => r.status)).toEqual([
      "queued",
      "queued",
      "queued",
    ]);
    expect(new Set(results.map((r) => r.key)).size).toBe(3);
    expect((await s.store.latest("acme", "Goal", "g1"))?.seq).toBe(3);
  });

  it("gives a finished entry an expiry and keeps a pending one without", async () => {
    const s = await setup();
    await s.outbox.enqueue("acme", goal);
    expect((await raw(s, "acme")).expiresAtEpoch).toBeUndefined();
    expect((await raw(s, "acme")).gsi1pk).toBe("OPENHI_DUE#acme");
    await s.outbox.drain("acme", { url: "https://api.openhi.org", key: "k" });
    const item = await raw(s, "acme");
    expect(item.status).toBe("sent");
    expect(item.gsi1pk).toBeUndefined();
    expect(item.expiresAtEpoch).toBe(
      Math.floor(s.now().getTime() / 1000) + 7 * 86_400,
    );
  });

  it("never stores a flagged record's body or a matched value", async () => {
    const s = await setup();
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const result = await s.outbox.enqueue("acme", {
      ...goal,
      description: { text: `use ${token}` },
    });
    expect(result.status).toBe("held");
    const item = await raw(s, "acme");
    expect(item.status).toBe("dead");
    expect(item.body).toBe("");
    expect(item.expiresAtEpoch).toBeGreaterThan(0);
    expect(JSON.stringify(item)).not.toContain(token);
    expect(String(item.lastError)).toContain("held by the outbound scan");
  });
});

describe("OHIR writes to the OpenHI API, end to end", () => {
  it("queues a statement's resources off the write, and the drain sends them with the stored key", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "github", accountId: "mercury-gh" },
      "admin",
    );
    const keys = new Map<string, string>();
    const sync = new OpenHiSync(s.outbox, {
      connections: (id) => s.coordinator.kadoOrgs.connections(id),
      orgs: async () => (await s.coordinator.kadoOrgs.list()).map((o) => o.id),
      keys: {
        get: async (org, account, url) =>
          keys.get(nestKeyId(org, account, url)),
      },
    });
    const memory = new OrgMemory(
      s.client,
      s.tableName,
      s.now,
      s.coordinator.kadoOrgs,
      (org, resources) => sync.publish(org, resources),
    );
    const note = {
      kind: "decision" as const,
      subject: "release",
      text: "ship on Thursdays, @ops owns it",
      by: "sam",
      said: "https://github.com/acme/app/issues/1#issuecomment-1",
    };
    // No OpenHI connection: nothing is queued.
    await memory.add("mercury-gh", note);
    expect(await s.store.due("mercury", s.now().toISOString(), 50)).toEqual([]);

    await s.coordinator.connectKadoOrg(
      "mercury",
      {
        provider: "openhi",
        accountId: "main",
        url: "https://93.184.216.34/",
        hasSecret: true,
      },
      "admin",
    );
    await memory.add("mercury-gh", {
      ...note,
      text: "ship on Fridays, @ops owns it",
    });
    const queued = await s.store.due("mercury", s.now().toISOString(), 50);
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.every((e) => e.status === "pending")).toBe(true);

    // No key yet: nothing is sent.
    expect(await sync.drainAll()).toEqual({});
    keys.set(
      nestKeyId(
        "mercury",
        keyAccountOf("openhi", "main"),
        "https://93.184.216.34/",
      ),
      "the-key",
    );
    const drained = await sync.drainAll();
    expect(drained.mercury.sent).toBe(queued.length);
    expect(
      s.sent
        .map((c) => c.url)
        .every((u) => u.startsWith("https://93.184.216.34/")),
    ).toBe(true);
    // A broken outbox never fails the write.
    const broken = new OpenHiSync(
      new OpenHiOutbox({
        ...s.store,
        latest: async () => {
          throw new Error("table down");
        },
      } as never),
      {
        connections: (id) => s.coordinator.kadoOrgs.connections(id),
        orgs: async () => [],
        keys: { get: async () => undefined },
      },
      () => undefined,
    );
    expect(await broken.publish("mercury", [goal])).toBe(0);
  });
});

describe("a write never fails on the sync", () => {
  const note = {
    kind: "decision" as const,
    subject: "release",
    text: "ship on Thursdays",
    by: "sam",
    said: "https://github.com/acme/app/issues/1#issuecomment-1",
  };

  it("saves the note when the sync's lookup of the org throws", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    let calls = 0;
    let failAt = Infinity;
    const resolver = {
      resolve: async (ref: string) => {
        calls += 1;
        if (calls >= failAt) throw new Error("org lookup down");
        return s.coordinator.kadoOrgs.resolve(ref);
      },
    };
    const published: Array<number> = [];
    const memory = new OrgMemory(
      s.client,
      s.tableName,
      s.now,
      resolver,
      async (_org, resources) => published.push(resources.length),
    );
    await memory.add("mercury-gh", note);
    // The sync's own lookup is the last one a write makes.
    failAt = calls;
    calls = 0;
    await memory.add("mercury-gh", { ...note, text: "ship on Fridays" });
    failAt = Infinity;
    expect(published).toHaveLength(1);
    expect(
      (await memory.list("mercury-gh")).some((n) => n.text.includes("Fridays")),
    ).toBe(true);
  });

  it("saves the note when the sync throws or never answers", async () => {
    const s = await setup();
    const throwing = new OrgMemory(
      s.client,
      s.tableName,
      s.now,
      s.coordinator.kadoOrgs,
      async () => {
        throw new Error("outbox down");
      },
    );
    await throwing.add("mercury-gh", note);
    const hanging = new OrgMemory(
      s.client,
      s.tableName,
      s.now,
      s.coordinator.kadoOrgs,
      () => new Promise(() => {}),
    );
    await hanging.add("mercury-gh", { ...note, text: "ship on Fridays" });
    expect(await hanging.list("mercury-gh")).toHaveLength(2);
  }, 15_000);
});

describe("kado org connect openhi, at the router", () => {
  const admin = (s: Awaited<ReturnType<typeof setup>>, body: unknown) =>
    new Router({
      coordinator: s.coordinator,
      adminToken: async () => "admin-secret",
      contextnest: {} as ContextNest,
    }).handle({
      method: "PUT",
      path: "/v1/admin/kado-orgs/mercury/connections",
      headers: { authorization: "Bearer admin-secret" },
      body: JSON.stringify(body),
    });
  const request = (url: string) => ({
    provider: "openhi",
    accountId: "main",
    url,
    hasSecret: true,
  });

  it("refuses a private, loopback or metadata URL, and plain http in the cloud", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    for (const url of [
      "https://10.0.0.5/",
      "https://127.0.0.1/",
      "https://169.254.169.254/latest/meta-data",
      "https://user:pw@93.184.216.34/",
    ]) {
      expect((await admin(s, request(url))).status).toBe(400);
    }
    process.env.AWS_LAMBDA_FUNCTION_NAME = "x";
    try {
      expect((await admin(s, request("http://93.184.216.34/"))).status).toBe(
        400,
      );
    } finally {
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    }
    expect(await s.coordinator.kadoOrgs.connections("mercury")).toEqual([]);
    const ok = await admin(s, request("https://93.184.216.34/"));
    expect(ok.status).toBe(200);
    expect(await s.coordinator.kadoOrgs.connections("mercury")).toHaveLength(1);
    const gone = await new Router({
      coordinator: s.coordinator,
      adminToken: async () => "admin-secret",
      contextnest: {} as ContextNest,
    }).handle({
      method: "DELETE",
      path: "/v1/admin/kado-orgs/mercury/connections/openhi/main",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(gone.status).toBe(200);
    const left = await s.coordinator.kadoOrgs.connections("mercury");
    expect(left.every((c) => c.status === "revoked")).toBe(true);
  });

  it("refuses a second openhi connection for the org", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    expect((await admin(s, request("https://93.184.216.34/"))).status).toBe(
      200,
    );
    const second = await admin(s, {
      ...request("https://93.184.216.35/"),
      accountId: "other",
    });
    expect(second.status).toBe(400);
    // The same label can move to another URL.
    expect((await admin(s, request("https://93.184.216.36/"))).status).toBe(
      200,
    );
    expect(
      (await s.coordinator.kadoOrgs.connections("mercury")).filter(
        (c) => c.provider === "openhi",
      ),
    ).toHaveLength(1);
  });

  it("keeps an openhi key apart from an mcp or contextnest key of the same label", () => {
    const url = "https://93.184.216.34/";
    const ids = ["openhi", "mcp", "contextnest"].map((p) =>
      nestKeyId("mercury", keyAccountOf(p, "main"), url),
    );
    expect(new Set(ids).size).toBe(3);
  });
});
