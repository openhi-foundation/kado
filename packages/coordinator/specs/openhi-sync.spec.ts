import { describe, expect, it } from "bun:test";
import {
  MAX_SYNC_ATTEMPTS,
  MemoryOutboxStore,
  OpenHiOutbox,
  SYNCED_RESOURCE_TYPES,
  keyAccountOf,
  nestKeyId,
  nestKeyPrefix,
  oursManifest,
  type SyncFetch,
} from "../src";
import { Refused } from "../src/assistant/assistant";

const target = { url: "https://api.openhi.org/", key: "k-123456" };
const goal = { resourceType: "Goal", id: "g1", description: { text: "Ship" } };

const setup = (answers: Array<number | "throw">) => {
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    redirect: string;
  }> = [];
  let clock = Date.parse("2026-12-11T00:00:00Z");
  const fetch: SyncFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, redirect: init.redirect });
    const next = answers.shift() ?? 200;
    if (next === "throw") throw new Error("down");
    return { status: next };
  };
  const store = new MemoryOutboxStore();
  const outbox = new OpenHiOutbox(store, {
    fetch,
    now: () => new Date(clock),
    lookup: async () => ["93.184.216.34"],
  });
  return { calls, store, outbox, tick: (ms: number) => (clock += ms) };
};

describe("OpenHI sync outbox", () => {
  it("sends a queued record once, with its idempotency key and the key", async () => {
    const { outbox, calls } = setup([200]);
    expect((await outbox.enqueue("acme", goal)).status).toBe("queued");
    expect((await outbox.enqueue("acme", goal)).status).toBe("duplicate");
    expect(await outbox.drain("acme", target)).toEqual({
      sent: 1,
      retried: 0,
      dead: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openhi.org/Goal/g1");
    expect(calls[0].headers.authorization).toBe("Bearer k-123456");
    expect(calls[0].redirect).toBe("manual");
    expect(calls[0].headers["idempotency-key"]).toMatch(/^[0-9a-f]{64}$/);
    expect(await outbox.drain("acme", target)).toMatchObject({ sent: 0 });
  });

  it("queues a changed record as a new version", async () => {
    const { outbox } = setup([]);
    await outbox.enqueue("acme", goal);
    const again = await outbox.enqueue("acme", {
      ...goal,
      description: { text: "Ship it" },
    });
    expect(again.status).toBe("queued");
  });

  it("leaves ephemeral state local", async () => {
    const { outbox } = setup([]);
    for (const resourceType of ["Lock", "Session", "GuardCount"]) {
      expect(
        (await outbox.enqueue("acme", { resourceType, id: "x" })).status,
      ).toBe("skipped");
    }
    for (const resourceType of SYNCED_RESOURCE_TYPES) {
      expect(
        (await outbox.enqueue("acme", { resourceType, id: "x" })).status,
      ).toBe("queued");
    }
  });

  it("retries with backoff, then dead-letters", async () => {
    const { outbox, store, tick, calls } = setup(Array(20).fill(503));
    await outbox.enqueue("acme", goal);
    for (let i = 1; i < MAX_SYNC_ATTEMPTS; i++) {
      expect(await outbox.drain("acme", target)).toMatchObject({ retried: 1 });
      // Not due again straight away.
      expect(await outbox.drain("acme", target)).toEqual({
        sent: 0,
        retried: 0,
        dead: 0,
      });
      tick(7 * 3_600_000);
    }
    expect(await outbox.drain("acme", target)).toMatchObject({ dead: 1 });
    expect(calls).toHaveLength(MAX_SYNC_ATTEMPTS);
    expect([...store.entries.values()][0]).toMatchObject({
      status: "dead",
      lastError: "the API answered 503",
    });
  });

  it("retries a network failure and sends after the API is back", async () => {
    const { outbox, tick } = setup(["throw", 200]);
    await outbox.enqueue("acme", goal);
    expect(await outbox.drain("acme", target)).toMatchObject({ retried: 1 });
    tick(60_000);
    expect(await outbox.drain("acme", target)).toMatchObject({ sent: 1 });
  });

  it("dead-letters a refusal at once", async () => {
    const { outbox } = setup([403]);
    await outbox.enqueue("acme", goal);
    expect(await outbox.drain("acme", target)).toMatchObject({ dead: 1 });
  });

  it("never queues or sends a record with a secret in it", async () => {
    const { outbox, store, calls } = setup([]);
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const result = await outbox.enqueue("acme", {
      ...goal,
      description: { text: `use ${token}` },
    });
    expect(result.status).toBe("held");
    expect(result.reason).not.toContain(token);
    const [entry] = [...store.entries.values()];
    expect(entry.status).toBe("dead");
    expect(entry.body).toBe("");
    expect(JSON.stringify(entry)).not.toContain(token);
    await outbox.drain("acme", target);
    expect(calls).toHaveLength(0);
  });

  it("holds a planted decoy", async () => {
    const store = new MemoryOutboxStore();
    const outbox = new OpenHiOutbox(store, { decoys: () => ["decoy-value-9"] });
    const result = await outbox.enqueue("acme", {
      ...goal,
      description: { text: "has decoy-value-9" },
    });
    expect(result.status).toBe("held");
  });
});

describe("OpenHI sync ordering and safety", () => {
  const v = (text: string) => ({ ...goal, description: { text } });

  it("never lets a stale version overwrite a newer one", async () => {
    const { outbox, calls, tick, store } = setup([503, 200]);
    await outbox.enqueue("acme", v("v1"));
    expect(await outbox.drain("acme", target)).toMatchObject({ retried: 1 });
    await outbox.enqueue("acme", v("v2"));
    tick(60_000);
    expect(await outbox.drain("acme", target)).toMatchObject({ sent: 1 });
    tick(7 * 3_600_000);
    await outbox.drain("acme", target);
    expect(calls).toHaveLength(2);
    expect([...store.entries.values()].map((e) => e.status).sort()).toEqual([
      "sent",
      "superseded",
    ]);
  });

  it("skips an older entry that is still due when the newer one lands", async () => {
    const { outbox, calls, store } = setup([]);
    await outbox.enqueue("acme", v("v1"));
    // A newer version arrives from another writer without superseding.
    const [first] = [...store.entries.values()];
    await store.putIfAbsent({
      ...first,
      key: "acme/Goal/g1#2",
      seq: 2,
      digest: "other",
      status: "sent",
    });
    await outbox.drain("acme", target);
    expect(calls).toHaveLength(0);
    expect(store.entries.get(first.key)?.status).toBe("superseded");
  });

  it("sends a record that reverts to an earlier version", async () => {
    const { outbox, calls } = setup([]);
    await outbox.enqueue("acme", v("A"));
    await outbox.drain("acme", target);
    await outbox.enqueue("acme", v("B"));
    await outbox.drain("acme", target);
    expect((await outbox.enqueue("acme", v("A"))).status).toBe("queued");
    expect((await outbox.enqueue("acme", v("A"))).status).toBe("duplicate");
    await outbox.drain("acme", target);
    expect(calls).toHaveLength(3);
    // Each send has its own idempotency key, so A again isn't a replay of A.
    expect(new Set(calls.map((c) => c.headers["idempotency-key"])).size).toBe(
      3,
    );
  });

  it("refuses an id that could change the path, and encodes the rest", async () => {
    const { outbox, calls } = setup([]);
    for (const id of ["../x", "a/b", "a?b", "a#b", "a..b"]) {
      expect((await outbox.enqueue("acme", { ...goal, id })).status).toBe(
        "skipped",
      );
    }
    await outbox.enqueue("acme", { ...goal, id: "a b%" });
    await outbox.drain("acme", target);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.openhi.org/Goal/a%20b%25",
    ]);
  });

  it("dead-letters a redirect rather than following it", async () => {
    const { outbox } = setup([302]);
    await outbox.enqueue("acme", goal);
    expect(await outbox.drain("acme", target)).toMatchObject({ dead: 1 });
  });

  it("dead-letters a redirect the pinned fetch refuses by throwing", async () => {
    const store = new MemoryOutboxStore();
    const outbox = new OpenHiOutbox(store, {
      fetch: async () => {
        throw new Refused("the server redirected; redirects aren't followed");
      },
      lookup: async () => ["93.184.216.34"],
    });
    await outbox.enqueue("acme", goal);
    expect(await outbox.drain("acme", target)).toMatchObject({
      dead: 1,
      retried: 0,
    });
    const [entry] = [...store.entries.values()];
    expect(entry.lastError).toContain("redirected");
  });

  it("doesn't reopen an entry another drain already settled", async () => {
    const store = new MemoryOutboxStore();
    const outbox = new OpenHiOutbox(store, {
      fetch: async () => {
        // A newer version supersedes this one while the send is in flight.
        for (const e of store.entries.values()) e.status = "superseded";
        throw new Error("down");
      },
      lookup: async () => ["93.184.216.34"],
    });
    await outbox.enqueue("acme", goal);
    await outbox.drain("acme", target);
    expect([...store.entries.values()][0].status).toBe("superseded");
  });

  it("re-vets the URL at drain time and sends nothing to an internal host", async () => {
    const { outbox, calls, store } = setup([]);
    await outbox.enqueue("acme", goal);
    for (const url of [
      "https://127.0.0.1/",
      "https://169.254.169.254/",
      "https://10.0.0.5/",
      "http://api.openhi.org/",
      "https://user:pw@api.openhi.org/",
    ]) {
      const result = await outbox.drain("acme", { url, key: "k" }, 50);
      expect(result.refused).toBeTruthy();
    }
    // A name that now resolves inside is refused too.
    const rebound = new OpenHiOutbox(store, {
      fetch: async () => ({ status: 200 }),
      lookup: async () => ["10.0.0.5"],
      cloud: true,
    });
    expect((await rebound.drain("acme", target)).refused).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect([...store.entries.values()][0]).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });
});

describe("OURS manifest", () => {
  it("declares the resources, GFL version and profiles Kado emits", () => {
    const m = oursManifest();
    expect(m.resources.map((r) => r.type)).toEqual([...SYNCED_RESOURCE_TYPES]);
    expect(m.gflVersion).toBeTruthy();
    expect(m.profiles.length).toBeGreaterThan(0);
    expect(oursManifest("0.2").gflVersion).toBe("0.2");
    // Built from @openhi/ours: its parser accepts what's published.
    expect(m.ours.ontology.resourceType).toBe("Ontology");
    expect(m.ours.models.entry.map((e) => e.resource.name)).toEqual([
      ...SYNCED_RESOURCE_TYPES,
    ]);
    expect(m.ours.vocabularies.entry).toEqual([]);
  });
});

describe("connection key accounts", () => {
  it("keeps an OpenHI key apart from an MCP or ContextNest key of the same label", () => {
    const accounts = ["openhi", "mcp", "contextnest"].map((p) =>
      keyAccountOf(p, "main"),
    );
    expect(accounts).toEqual(["openhi:main", "mcp:main", "main"]);
    const ids = accounts.map((a) => nestKeyId("org1", a, "https://x.example"));
    expect(new Set(ids).size).toBe(3);
    // Pruning one label's keys never matches another provider's.
    const prefixes = accounts.map((a) => nestKeyPrefix("org1", a));
    for (const [i, prefix] of prefixes.entries()) {
      for (const [j, id] of ids.entries()) {
        expect(id.startsWith(prefix)).toBe(i === j);
      }
    }
  });
});
