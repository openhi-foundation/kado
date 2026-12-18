import { describe, expect, it } from "bun:test";
import { runDataMigrations, type AdminCall } from "../src/migrate-run";

const batch = (scanned: number) => ({ scanned, migrated: scanned, skipped: 0 });

/** Replies to the run endpoint from a script, and records each request body. */
const scripted = (
  replies: Array<Array<Record<string, unknown>>>,
  pending: Array<string> = [],
) => {
  const bodies: Array<Record<string, unknown>> = [];
  const call = (async (method: string, path: string, body?: unknown) => {
    if (method === "GET") {
      return {
        migrations: pending.map((id) => ({ id, status: "pending" })),
      };
    }
    expect(path).toBe("/v1/admin/migrations/run");
    bodies.push(body as Record<string, unknown>);
    const next = replies.shift();
    if (!next) throw new Error("unexpected call");
    return { results: next };
  }) as AdminCall;
  return { call, bodies };
};

describe("kado migrate run loop", () => {
  it("doesn't abort when a migration finishes on the last page of the budget", async () => {
    const { call } = scripted([
      [
        { id: "m1", done: true, batch: batch(2) },
        { id: "m2", done: false, batch: batch(0) },
      ],
      [
        { id: "m1", done: true, batch: batch(0) },
        { id: "m2", done: true, batch: batch(3) },
      ],
    ]);
    const totals = await runDataMigrations(call, {});
    expect(totals.get("m1")).toMatchObject({ scanned: 2, done: true });
    expect(totals.get("m2")).toMatchObject({ scanned: 3, done: true });
  });

  it("runs each pending migration once in a dry run, without double-counting", async () => {
    const { call, bodies } = scripted(
      [
        [{ id: "m1", done: false, cursor: { page: 1 }, batch: batch(2) }],
        [{ id: "m1", done: true, batch: batch(2) }],
        [{ id: "m2", done: true, batch: batch(5) }],
      ],
      ["m1", "m2"],
    );
    const totals = await runDataMigrations(call, { dryRun: true });
    expect(bodies.map((b) => b.id)).toEqual(["m1", "m1", "m2"]);
    expect(bodies.every((b) => b.dryRun === true)).toBe(true);
    expect(totals.get("m1")?.scanned).toBe(4);
    expect(totals.get("m2")?.scanned).toBe(5);
  });

  it("stops with an error when a call makes no progress", async () => {
    const { call } = scripted([
      [{ id: "m1", done: false, cursor: { page: 1 }, batch: batch(2) }],
      [{ id: "m1", done: false, cursor: { page: 1 }, batch: batch(0) }],
    ]);
    await expect(runDataMigrations(call, {})).rejects.toThrow(
      "made no progress",
    );
  });
});
