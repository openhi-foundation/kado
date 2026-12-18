import { describe, expect, it } from "bun:test";
import {
  CoordinatorError,
  MigrationRunner,
  MigrationConflictError,
  type Migration,
  type MigrationBatch,
} from "../src";

/** A table that only holds migration state: all the runner touches. */
const fakeClient = () => {
  const items = new Map<string, Record<string, unknown>>();
  const client = {
    send: async (command: {
      constructor: { name: string };
      input: Record<string, any>;
    }) => {
      if (command.constructor.name === "PutCommand") {
        const item = command.input.Item;
        const existing = items.get(item.pk);
        const cond = command.input.ConditionExpression as string | undefined;
        if (
          (cond === "attribute_not_exists(pk)" && existing) ||
          (cond === "#v = :previous" &&
            existing?.version !==
              command.input.ExpressionAttributeValues[":previous"])
        ) {
          throw Object.assign(new Error("conflict"), {
            name: "ConditionalCheckFailedException",
          });
        }
        items.set(item.pk, JSON.parse(JSON.stringify(item)));
        return {};
      }
      return { Item: items.get(command.input.Key.pk) };
    },
  };
  return { client: client as never, items };
};

/** Three pages of two records each; every record is migrated once. */
const pages = (calls: Array<boolean>): Migration => ({
  id: "example-test",
  description: "test",
  step: async (context, cursor): Promise<MigrationBatch> => {
    calls.push(context.dryRun);
    const page = Number(cursor?.page ?? 0);
    return {
      cursor: page < 2 ? { page: page + 1 } : undefined,
      scanned: 2,
      migrated: 1,
      skipped: 1,
    };
  },
});

describe("migrations", () => {
  it("runs pages, records state, and never runs a completed migration again", async () => {
    const { client, items } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    expect((await runner.pending()).map((s) => s.id)).toEqual(["example-test"]);
    const [first] = await runner.run();
    expect(first.done).toBe(true);
    expect(first.state).toMatchObject({
      status: "completed",
      scanned: 6,
      migrated: 3,
    });
    expect(items.has("MIGRATION#example-test")).toBe(true);
    expect(await runner.pending()).toEqual([]);
    await runner.run();
    expect(calls).toHaveLength(3);
  });

  it("resumes from the stored cursor after a partial run", async () => {
    const { client } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    const [partial] = await runner.run({ maxPages: 1 });
    expect(partial.done).toBe(false);
    expect((await runner.status())[0]).toMatchObject({
      status: "running",
      cursor: { page: 1 },
    });
    const [rest] = await runner.run();
    expect(rest.done).toBe(true);
    expect(rest.state?.scanned).toBe(6);
    expect(calls).toHaveLength(3);
  });

  it("writes no state on a dry run and carries its cursor", async () => {
    const { client, items } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    const [a] = await runner.run({ dryRun: true, maxPages: 2 });
    expect(a.done).toBe(false);
    expect(items.size).toBe(0);
    const [b] = await runner.run({
      dryRun: true,
      cursors: { [a.id]: a.cursor },
    });
    expect(b.done).toBe(true);
    expect(calls.every((dry) => dry)).toBe(true);
    expect(items.size).toBe(0);
  });

  it("caps pages per call, even when the caller asks for more", async () => {
    const { client } = fakeClient();
    const endless: Migration = {
      id: "endless",
      description: "never finishes",
      step: async (_c, cursor) => ({
        cursor: { page: Number(cursor?.page ?? 0) + 1 },
        scanned: 1,
        migrated: 1,
        skipped: 0,
      }),
    };
    const runner = new MigrationRunner(client, "t", [endless]);
    const [a] = await runner.run({ maxPages: 1000 });
    expect(a.done).toBe(false);
    expect(a.batch.scanned).toBe(20);
    const [b] = await runner.run();
    expect(b.state?.scanned).toBe(40);
  });

  it("ignores caller cursors on a real run", async () => {
    const { client } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    const [a] = await runner.run({
      cursors: { "example-test": { page: 2 } },
    });
    expect(a.done).toBe(true);
    expect(a.batch.scanned).toBe(6);
  });

  it("runs one migration by id and rejects an unknown one", async () => {
    const { client } = fakeClient();
    const runner = new MigrationRunner(client, "t", [pages([])]);
    await expect(runner.run({ id: "nope" })).rejects.toThrow("no migration");
    // Surfaces as HTTP 404, not a 500.
    expect(
      await runner
        .run({ id: "nope" })
        .catch((e: unknown) =>
          e instanceof CoordinatorError ? e.status : undefined,
        ),
    ).toBe(404);
    expect(await runner.run({ id: "example-test" })).toHaveLength(1);
  });

  it("runs migrations in id order whatever the registry order", async () => {
    const { client } = fakeClient();
    const ran: Array<string> = [];
    const one = (id: string): Migration => ({
      id,
      description: id,
      step: async () => {
        ran.push(id);
        return { scanned: 0, migrated: 0, skipped: 0 };
      },
    });
    const runner = new MigrationRunner(client, "t", [
      one("2026-02-b"),
      one("2026-01-a"),
    ]);
    expect((await runner.status()).map((s) => s.id)).toEqual([
      "2026-01-a",
      "2026-02-b",
    ]);
    await runner.run();
    expect(ran).toEqual(["2026-01-a", "2026-02-b"]);
  });

  it("a dry run of a completed migration does nothing and writes nothing", async () => {
    const { client, items } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    await runner.run();
    const before = JSON.stringify([...items]);
    const [dry] = await runner.run({ dryRun: true });
    expect(dry.done).toBe(true);
    expect(dry.batch).toEqual({ scanned: 0, migrated: 0, skipped: 0 });
    expect(calls).toHaveLength(3);
    expect(JSON.stringify([...items])).toBe(before);
  });

  it("a dry run of a partway migration starts at the stored cursor and writes nothing", async () => {
    const { client, items } = fakeClient();
    const calls: Array<boolean> = [];
    const runner = new MigrationRunner(client, "t", [pages(calls)]);
    await runner.run({ maxPages: 1 });
    const before = JSON.stringify([...items]);
    const [dry] = await runner.run({ dryRun: true });
    expect(dry.done).toBe(true);
    // Pages 1 and 2 remain: the page before the cursor isn't redone.
    expect(dry.batch.scanned).toBe(4);
    expect(JSON.stringify([...items])).toBe(before);
  });

  it("refuses to overwrite state saved by a concurrent run", async () => {
    const { client, items } = fakeClient();
    const slow: Migration = {
      id: "example-test",
      description: "test",
      step: async () => {
        // Another run saves while this page is in flight.
        items.set("MIGRATION#example-test", {
          pk: "MIGRATION#example-test",
          status: "running",
          version: 7,
        });
        return { cursor: { page: 1 }, scanned: 1, migrated: 1, skipped: 0 };
      },
    };
    const runner = new MigrationRunner(client, "t", [slow]);
    await expect(runner.run()).rejects.toThrow(MigrationConflictError);
    // Surfaces as HTTP 409, not a 500.
    expect(new MigrationConflictError("x").status).toBe(409);
    expect(items.get("MIGRATION#example-test")?.version).toBe(7);
  });
});
