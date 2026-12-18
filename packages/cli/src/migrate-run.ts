import type { MigrationRunResult, MigrationState } from "@kado/coordinator";

/** Calls the coordinator's admin API, as `AdminClient.call` does. */
export type AdminCall = <T>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;

export interface MigrationTotals {
  scanned: number;
  migrated: number;
  skipped: number;
  done: boolean;
}

/**
 * Call the coordinator until every targeted migration is done, and total what
 * each did. Throws when a call makes no progress, so a stuck run can't spin.
 */
export const runDataMigrations = async (
  call: AdminCall,
  opts: { dryRun?: boolean; id?: string },
): Promise<Map<string, MigrationTotals>> => {
  const cursors: Record<string, Record<string, unknown> | undefined> = {};
  const totals = new Map<string, MigrationTotals>();
  // A dry run writes no state, so a call that finishes one migration would
  // redo it on the next call; run each pending migration on its own instead.
  let targets: Array<string | undefined> = [opts.id];
  if (opts.dryRun && !opts.id) {
    const { migrations } = await call<{ migrations: Array<MigrationState> }>(
      "GET",
      "/v1/admin/migrations",
    );
    targets = migrations
      .filter((m) => m.status !== "completed")
      .map((m) => m.id);
  }
  for (const target of targets) {
    for (;;) {
      // A MigrationConflictError surfaces as a failed call and ends the loop.
      const { results } = await call<{ results: Array<MigrationRunResult> }>(
        "POST",
        "/v1/admin/migrations/run",
        { id: target, dryRun: opts.dryRun === true, cursors },
      );
      // A call that scanned nothing and moved no cursor is stuck; one that
      // only hit its page budget before reaching a later migration is not.
      const progressed = results.some(
        (r) =>
          r.batch.scanned > 0 ||
          JSON.stringify(r.cursor) !== JSON.stringify(cursors[r.id]),
      );
      for (const r of results) {
        const t = totals.get(r.id) ?? {
          scanned: 0,
          migrated: 0,
          skipped: 0,
          done: false,
        };
        t.scanned += r.batch.scanned;
        t.migrated += r.batch.migrated;
        t.skipped += r.batch.skipped;
        t.done = r.done;
        totals.set(r.id, t);
        cursors[r.id] = r.cursor;
      }
      if (results.every((r) => r.done)) break;
      if (!progressed) {
        throw new Error(
          "data migration made no progress; run kado migrate status",
        );
      }
    }
  }
  return totals;
};
