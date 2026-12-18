import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { CoordinatorError } from "./errors";
import { TABLE_KEYS } from "./table";

/** Where a migration is: not begun, partway through, or finished. */
export type MigrationStatus = "pending" | "running" | "completed";

/** One migration's record, `MIGRATION#<id>`, kept in the coordinator table. */
export interface MigrationState {
  readonly id: string;
  readonly status: MigrationStatus;
  readonly startedAt?: string;
  readonly completedAt?: string;
  /** Where the next page starts; absent before the first page. */
  readonly cursor?: Record<string, unknown>;
  readonly scanned: number;
  readonly migrated: number;
  readonly skipped: number;
  /** Bumped on every save; a save from a stale read is refused. */
  readonly version?: number;
}

/** Another `run` saved this migration's state since we read it. */
export class MigrationConflictError extends CoordinatorError {
  public constructor(id: string) {
    super("conflict", `migration ${id}: another run is in progress`);
    this.name = "MigrationConflictError";
  }
}

/** What one page of a migration did. */
export interface MigrationBatch {
  /** Where the next page starts; absent when the last page has been read. */
  readonly cursor?: Record<string, unknown>;
  readonly scanned: number;
  readonly migrated: number;
  readonly skipped: number;
}

export interface MigrationContext {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  /** True: work out what would change and write nothing. */
  readonly dryRun: boolean;
}

/**
 * A versioned data migration. Code that reads the records it changes must
 * keep reading the old shape until the migration has completed, so
 * deploying never breaks records that aren't migrated yet.
 * `step` must be idempotent: a record already in the new shape is skipped,
 * and a page run twice changes nothing the second time. It copies or
 * upgrades records in place and never deletes old data; removing it is a
 * later migration, after the new shape is verified.
 */
export interface Migration {
  /** Migrations run in id order, so lead with a date: `2026-12-01-ohir-cards`. */
  readonly id: string;
  readonly description: string;
  /** Do one page of work, starting at `cursor`. */
  readonly step: (
    context: MigrationContext,
    cursor: Record<string, unknown> | undefined,
  ) => Promise<MigrationBatch>;
}

/** Every migration this version of Kado knows. The runner runs them in id order, whatever order they are listed in. */
export const MIGRATIONS: ReadonlyArray<Migration> = [];

export const migrationKey = (id: string) => ({
  pk: `MIGRATION#${id}`,
  sk: "MIGRATION",
});

export interface MigrationRunOptions {
  /** Only this migration. */
  readonly id?: string;
  readonly dryRun?: boolean;
  /** Dry runs write no state, so the caller carries each cursor between calls. A real run ignores this and resumes from the stored cursor. */
  readonly cursors?: Record<string, Record<string, unknown> | undefined>;
  /** Stop after this many pages, so one request stays short. */
  readonly maxPages?: number;
}

export interface MigrationRunResult {
  readonly id: string;
  readonly done: boolean;
  readonly cursor?: Record<string, unknown>;
  /** What this call did, not the running total. */
  readonly batch: Omit<MigrationBatch, "cursor">;
  /** The stored record after this call; absent on a dry run. */
  readonly state?: MigrationState;
}

/** Pages per call, and the most a caller may ask for, so one request stays under the Lambda timeout. */
const DEFAULT_PAGES = 20;

/** Runs the registry against the table and keeps each migration's state. */
export class MigrationRunner {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly registry: ReadonlyArray<Migration> = MIGRATIONS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Every known migration with its state, in run order. */
  public async status(): Promise<Array<MigrationState>> {
    const states: Array<MigrationState> = [];
    for (const migration of this.sorted()) {
      states.push(await this.state(migration.id));
    }
    return states;
  }

  public async pending(): Promise<Array<MigrationState>> {
    return (await this.status()).filter((s) => s.status !== "completed");
  }

  /**
   * Run pending migrations in order, up to `maxPages` pages, and say where
   * each stopped. Call again until every result is done: progress is stored
   * after each page, so an interrupted run resumes where it left off, and
   * a completed migration is never run again.
   */
  public async run(
    options: MigrationRunOptions = {},
  ): Promise<Array<MigrationRunResult>> {
    const dryRun = options.dryRun === true;
    let budget = Math.min(options.maxPages ?? DEFAULT_PAGES, DEFAULT_PAGES);
    let chosen = this.sorted();
    if (options.id) {
      chosen = chosen.filter((m) => m.id === options.id);
      if (!chosen.length)
        throw new CoordinatorError("not_found", `no migration ${options.id}`);
    }
    const results: Array<MigrationRunResult> = [];
    for (const migration of chosen) {
      let state = await this.state(migration.id);
      if (state.status === "completed") {
        results.push({
          id: migration.id,
          done: true,
          batch: { scanned: 0, migrated: 0, skipped: 0 },
          state: dryRun ? undefined : state,
        });
        continue;
      }
      // A dry run carries its own cursor between calls, else starts from the
      // stored one so it previews what a real run would do next.
      let cursor = dryRun
        ? (options.cursors?.[migration.id] ?? state.cursor)
        : state.cursor;
      const total = { scanned: 0, migrated: 0, skipped: 0 };
      let done = false;
      while (budget > 0 && !done) {
        budget -= 1;
        const batch = await migration.step(
          { client: this.client, tableName: this.tableName, dryRun },
          cursor,
        );
        total.scanned += batch.scanned;
        total.migrated += batch.migrated;
        total.skipped += batch.skipped;
        cursor = batch.cursor;
        done = !batch.cursor;
        if (!dryRun) {
          const previous = state.version;
          const at = this.now().toISOString();
          state = {
            id: migration.id,
            status: done ? "completed" : "running",
            startedAt: state.startedAt ?? at,
            completedAt: done ? at : undefined,
            cursor,
            scanned: state.scanned + batch.scanned,
            migrated: state.migrated + batch.migrated,
            skipped: state.skipped + batch.skipped,
            version: (state.version ?? 0) + 1,
          };
          await this.save(state, previous);
        }
      }
      results.push({
        id: migration.id,
        done,
        cursor,
        batch: total,
        state: dryRun ? undefined : state,
      });
      // Out of pages: later migrations wait for the next call.
      if (!done) break;
    }
    return results;
  }

  private sorted() {
    return [...this.registry].sort((a, b) => a.id.localeCompare(b.id));
  }

  private async state(id: string): Promise<MigrationState> {
    const found = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: migrationKey(id),
        ConsistentRead: true,
      }),
    );
    const item = found.Item;
    if (!item) {
      return { id, status: "pending", scanned: 0, migrated: 0, skipped: 0 };
    }
    return {
      id,
      status: item.status as MigrationStatus,
      startedAt: item.startedAt as string | undefined,
      completedAt: item.completedAt as string | undefined,
      cursor: item.cursor as Record<string, unknown> | undefined,
      scanned: Number(item.scanned ?? 0),
      migrated: Number(item.migrated ?? 0),
      skipped: Number(item.skipped ?? 0),
      version: item.version === undefined ? undefined : Number(item.version),
    };
  }

  /** Write only if nobody saved since we read `previous`. */
  private async save(state: MigrationState, previous: number | undefined) {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...migrationKey(state.id),
            [TABLE_KEYS.typeAttribute]: "migration",
            ...state,
          },
          ConditionExpression:
            previous === undefined
              ? "attribute_not_exists(pk)"
              : "#v = :previous",
          ...(previous === undefined
            ? {}
            : {
                ExpressionAttributeNames: { "#v": "version" },
                ExpressionAttributeValues: { ":previous": previous },
              }),
        }),
      );
    } catch (error) {
      if ((error as Error).name === "ConditionalCheckFailedException") {
        throw new MigrationConflictError(state.id);
      }
      throw error;
    }
  }
}
