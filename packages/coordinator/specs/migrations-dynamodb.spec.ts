import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  MigrationConflictError,
  MigrationRunner,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type Migration,
} from "../src";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

/** Two pages of two records each. */
const twoPages = (onStep?: () => Promise<void>): Migration => ({
  id: "2026-12-01-example",
  description: "test",
  step: async (_context, cursor) => {
    await onStep?.();
    const page = Number(cursor?.page ?? 0);
    return {
      cursor: page < 1 ? { page: page + 1 } : undefined,
      scanned: 2,
      migrated: 2,
      skipped: 0,
    };
  },
});

const setup = async (registry: ReadonlyArray<Migration> = [twoPages()]) => {
  const tableName = `kado-migrations-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  return {
    client,
    tableName,
    runner: new MigrationRunner(client, tableName, registry),
  };
};

describe("MigrationRunner on DynamoDB", () => {
  it("saves the first page with attribute_not_exists, then each resumed page with the version", async () => {
    const { runner } = await setup();
    const first = await runner.run({ maxPages: 1 });
    expect(first[0].state).toMatchObject({ status: "running", version: 1 });
    const second = await runner.run();
    expect(second[0].state).toMatchObject({
      status: "completed",
      version: 2,
      scanned: 4,
    });
    expect((await runner.status())[0].version).toBe(2);
  });

  it("refuses a save from a stale read with MigrationConflictError and keeps the other run's state", async () => {
    let rival: (() => Promise<unknown>) | undefined;
    const { client, tableName, runner } = await setup([
      twoPages(async () => {
        const hook = rival;
        rival = undefined;
        await hook?.();
      }),
    ]);
    // While this run is mid-step, another run saves first.
    const other = new MigrationRunner(client, tableName, [twoPages()]);
    rival = () => other.run({ maxPages: 1 });
    await expect(runner.run()).rejects.toBeInstanceOf(MigrationConflictError);
    const [stored] = await other.status();
    expect(stored).toMatchObject({ status: "running", version: 1, scanned: 2 });
  });
});

describe("POST /v1/admin/migrations/run", () => {
  const route = async (registry: ReadonlyArray<Migration>) => {
    const { client, tableName } = await setup(registry);
    const coordinator = new Coordinator({
      client,
      tableName,
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    (coordinator as { migrations: MigrationRunner }).migrations =
      new MigrationRunner(client, tableName, registry);
    const router = new Router({
      coordinator,
      adminToken: async () => "kat_operator",
    });
    return (body: unknown) =>
      router.handle({
        method: "POST",
        path: "/v1/admin/migrations/run",
        headers: { authorization: "Bearer kat_operator" },
        body: JSON.stringify(body),
      });
  };

  it("answers 404 for an unknown id", async () => {
    const post = await route([twoPages()]);
    expect((await post({ id: "nope" })).status).toBe(404);
  });

  it("answers 409 when another run saved first", async () => {
    let rival: (() => Promise<unknown>) | undefined;
    const registry = [
      twoPages(async () => {
        const hook = rival;
        rival = undefined;
        await hook?.();
      }),
    ];
    const { client, tableName } = await setup(registry);
    const coordinator = new Coordinator({
      client,
      tableName,
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const runner = new MigrationRunner(client, tableName, registry);
    (coordinator as { migrations: MigrationRunner }).migrations = runner;
    const router = new Router({
      coordinator,
      adminToken: async () => "kat_operator",
    });
    const other = new MigrationRunner(client, tableName, [twoPages()]);
    rival = () => other.run({ maxPages: 1 });
    const response = await router.handle({
      method: "POST",
      path: "/v1/admin/migrations/run",
      headers: { authorization: "Bearer kat_operator" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(409);
  });
});
