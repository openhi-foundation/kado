import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conversationSlotsOf,
  PoolSettings,
  PROTOCOL_VERSION,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  planPool,
  Provisioner,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type PoolCloud,
  type PoolRecord,
  type PoolState,
  type RunningSlot,
  type SlotIdentity,
  taskSize,
  waitingLine,
} from "../src";

const settings = (
  value: Partial<PoolSettings> & { mode: PoolSettings["mode"] },
) => PoolSettings.parse(value);

// No slot kept for conversations, so every slot is the same to the plan.
const pool = (overrides: Partial<PoolRecord> = {}): PoolRecord => ({
  poolId: "acme",
  ...settings({ mode: "on-demand", slots: 2, conversationSlots: 0 }),
  status: "active",
  resources: {
    accessPointId: "fsap-1",
    accessPointArn: "arn:ap",
    toolsAccessPointId: "fsap-2",
    toolsAccessPointArn: "arn:ap:tools",
    secretArn: "arn:secret",
    slotWorkers: { "1": "wrk_1", "2": "wrk_2" },
    roleArn: "arn:role",
    taskDefinitionArn: "arn:td:1",
    fingerprint: "f1",
  },
  createdAt: "",
  updatedAt: "",
  ...overrides,
});

const slot = (n: number, extra: Partial<RunningSlot> = {}): RunningSlot => ({
  slot: n,
  taskArn: `task-${n}`,
  taskDefinitionArn: "arn:td:1",
  stopping: false,
  ...extra,
});

const state = (overrides: Partial<PoolState> = {}): PoolState => ({
  pool: pool(),
  fingerprint: "f1",
  running: [],
  queued: 0,
  leased: 0,
  ...overrides,
});

describe("pool settings", () => {
  it("accepts Fargate sizes only", () => {
    expect(settings({ mode: "dedicated" })).toMatchObject({
      cpu: 4096,
      memory: 16384,
      slots: 1,
      idleExitMs: 180_000,
    });
    expect(
      PoolSettings.safeParse({ mode: "dedicated", cpu: 2048, memory: 32768 })
        .success,
    ).toBe(false);
    expect(
      PoolSettings.safeParse({ mode: "dedicated", cpu: 3000, memory: 8192 })
        .success,
    ).toBe(false);
  });
  it("keeps one slot for conversations unless told otherwise, never all of them", () => {
    expect(conversationSlotsOf(settings({ mode: "on-demand", slots: 3 }))).toBe(
      1,
    );
    // A one-slot pool can't keep its only slot.
    expect(conversationSlotsOf(settings({ mode: "on-demand" }))).toBe(0);
    expect(
      conversationSlotsOf(
        settings({ mode: "on-demand", slots: 3, conversationSlots: 0 }),
      ),
    ).toBe(0);
    expect(
      conversationSlotsOf(
        settings({ mode: "on-demand", slots: 3, conversationSlots: 2 }),
      ),
    ).toBe(2);
    expect(
      PoolSettings.safeParse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 2,
      }).success,
    ).toBe(false);
  });
});

describe("planning a pool", () => {
  it("creates the access point and identities before the role, and starts nothing yet", () => {
    expect(
      planPool(state({ pool: pool({ resources: {} }), queued: 3 })).map(
        (a) => a.kind,
      ),
    ).toEqual([
      "ensure_access_point",
      "ensure_identities",
      "ensure_role",
      "register_task_definition",
    ]);
  });

  it("gives an older pool its tool cache's own access point, and writes its role again to name it", () => {
    const older = pool();
    const {
      toolsAccessPointId: _id,
      toolsAccessPointArn: _arn,
      ...rest
    } = older.resources;
    expect(
      planPool(state({ pool: { ...older, resources: rest } })).map(
        (a) => a.kind,
      ),
    ).toEqual(["ensure_access_point", "ensure_role"]);
  });

  it("starts on-demand containers for waiting work, up to the pool's slots", () => {
    expect(planPool(state({ queued: 0 }))).toEqual([]);
    expect(planPool(state({ queued: 1 }))).toEqual([
      { kind: "start", slot: 1 },
    ]);
    expect(planPool(state({ queued: 5 }))).toEqual([
      { kind: "start", slot: 1 },
      { kind: "start", slot: 2 },
    ]);
    // A running container takes the next item itself.
    expect(planPool(state({ queued: 1, running: [slot(1)] }))).toEqual([]);
    expect(
      planPool(state({ queued: 1, leased: 1, running: [slot(1)] })),
    ).toEqual([{ kind: "start", slot: 2 }]);
  });

  it("never scales other work into the slot kept for conversations", () => {
    const three = pool({
      ...settings({ mode: "on-demand", slots: 3, conversationSlots: 1 }),
      resources: {
        ...pool().resources,
        slotWorkers: { "1": "w1", "2": "w2", "3": "w3" },
      },
    });
    // Five code runs waiting: two containers, not three.
    expect(planPool(state({ pool: three, queued: 5 }))).toEqual([
      { kind: "start", slot: 1 },
      { kind: "start", slot: 2 },
    ]);
    // Two code runs going and one waiting: nothing more starts.
    expect(
      planPool(
        state({
          pool: three,
          queued: 1,
          leased: 2,
          running: [slot(1), slot(2)],
        }),
      ),
    ).toEqual([]);
    // A conversation waits too: its container starts.
    expect(
      planPool(
        state({
          pool: three,
          queued: 2,
          leased: 2,
          running: [slot(1), slot(2)],
          conversations: { queued: 1, leased: 0 },
        }),
      ),
    ).toEqual([{ kind: "start", slot: 3 }]);
  });

  it("keeps warm containers up and starts the rest only for work", () => {
    const warmPool = (warm: number) =>
      pool({
        ...settings({
          mode: "on-demand",
          slots: 2,
          warm,
          conversationSlots: 0,
        }),
      });
    // Nothing waiting: just the warm one, marked to stay up.
    expect(planPool(state({ pool: warmPool(1) }))).toEqual([
      { kind: "start", slot: 1, warm: true },
    ]);
    expect(
      planPool(
        state({ pool: warmPool(1), running: [slot(1, { warm: true })] }),
      ),
    ).toEqual([]);
    // Work beyond the warm one gets ordinary containers.
    expect(
      planPool(
        state({
          pool: warmPool(1),
          queued: 1,
          leased: 1,
          running: [slot(1, { warm: true })],
        }),
      ),
    ).toEqual([{ kind: "start", slot: 2 }]);
    // Fewer warm: the extra warm container drains.
    expect(
      planPool(
        state({ pool: warmPool(0), running: [slot(1, { warm: true })] }),
      ),
    ).toEqual([
      { kind: "stop", taskArn: "task-1", reason: "pool keeps fewer warm" },
    ]);
    expect(() => settings({ mode: "on-demand", slots: 1, warm: 2 })).toThrow(
      "warm can't be more than slots",
    );
    // A new worker version reaches a warm container: it rolls, one at a
    // time.
    const old = { warm: true, taskDefinitionArn: "arn:td:0" };
    expect(
      planPool(state({ pool: warmPool(1), running: [slot(1, old)] })),
    ).toEqual([
      { kind: "stop", taskArn: "task-1", reason: "new worker version" },
    ]);
    expect(
      planPool(
        state({
          pool: warmPool(2),
          running: [slot(1, { ...old, stopping: true }), slot(2, old)],
        }),
      ),
    ).toEqual([]);
  });

  it("never starts a second container in a slot that is still draining", () => {
    expect(
      planPool(state({ queued: 2, running: [slot(1, { stopping: true })] })),
    ).toEqual([{ kind: "start", slot: 2 }]);
  });

  it("keeps a dedicated pool full and rolls a new image one container at a time", () => {
    const dedicated = pool({ ...settings({ mode: "dedicated", slots: 2 }) });
    expect(
      planPool(state({ pool: { ...dedicated, resources: pool().resources } })),
    ).toEqual([
      { kind: "start", slot: 1 },
      { kind: "start", slot: 2 },
    ]);
    const rolled = {
      ...dedicated,
      resources: {
        ...pool().resources,
        taskDefinitionArn: "arn:td:2",
        fingerprint: "f2",
      },
    };
    expect(
      planPool(
        state({ pool: rolled, fingerprint: "f2", running: [slot(1), slot(2)] }),
      ),
    ).toEqual([
      { kind: "stop", taskArn: "task-1", reason: "new worker version" },
    ]);
    expect(
      planPool(
        state({
          pool: rolled,
          fingerprint: "f2",
          running: [slot(1, { stopping: true }), slot(2)],
        }),
      ),
    ).toEqual([]);
  });

  it("registers a new task definition when the image or size changes", () => {
    expect(planPool(state({ fingerprint: "f2", queued: 1 }))).toEqual([
      { kind: "register_task_definition" },
    ]);
  });

  it("drains slots above a smaller size and keeps their identities until they stop", () => {
    const smaller = pool({
      slots: 1,
      resources: { ...pool().resources, slotWorkers: { "1": "w1", "2": "w2" } },
    });
    expect(
      planPool(state({ pool: smaller, running: [slot(1), slot(2)] })),
    ).toEqual([
      { kind: "stop", taskArn: "task-2", reason: "pool has fewer slots" },
    ]);
    expect(planPool(state({ pool: smaller, running: [slot(1)] }))).toEqual([
      { kind: "ensure_identities", slots: [1] },
    ]);
  });

  it("stops everything before deleting a removed pool's resources", () => {
    const removing = pool({ status: "removing" });
    expect(planPool(state({ pool: removing, running: [slot(1)] }))).toEqual([
      { kind: "stop", taskArn: "task-1", reason: "pool removed" },
    ]);
    expect(
      planPool(
        state({ pool: removing, running: [slot(1, { stopping: true })] }),
      ),
    ).toEqual([]);
    expect(planPool(state({ pool: removing }))).toEqual([
      { kind: "delete_resources" },
    ]);
  });
});

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const applyPageLimit = <T extends { readonly Limit?: number }>(
  input: T,
  pageLimit: number | undefined,
): T =>
  pageLimit === undefined || input.Limit !== undefined
    ? input
    : { ...input, Limit: pageLimit };

const attachQueryPaging = (
  client: DynamoDBDocumentClient,
  pageLimit?: number,
) => {
  const startKeys: Array<unknown> = [];

  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName !== "QueryCommand") {
        return next(args);
      }

      const input = args.input;

      if (!("KeyConditionExpression" in input)) {
        return next(args);
      }

      startKeys.push(input.ExclusiveStartKey);

      return next({ ...args, input: applyPageLimit(input, pageLimit) });
    },
    { step: "initialize", name: "query-paging" },
  );

  return startKeys;
};

const pagedCoordinatorFor = async (pageLimit?: number) => {
  const tableName = `kado-pools-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const startKeys = attachQueryPaging(client, pageLimit);
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now: () => new Date(clock.nowMs),
    leaseMs: 60_000,
  });

  return { coordinator, startKeys, clock };
};

const createSizedTask = (
  c: Coordinator,
  deliveryId: string,
  instructions: string,
) =>
  c.createTask({
    source: { kind: "operator", deliveryId },
    title: deliveryId,
    instructions,
    repository: "acme/app",
  });

const claimAndStartNext = async (
  c: Coordinator,
  worker: Awaited<ReturnType<Coordinator["authenticateWorker"]>>,
) => {
  const claimed = await c.claim(worker, claimAny);
  const lease = claimed.lease;

  if (!claimed.assignment || !lease) {
    throw new Error("expected queued assignment");
  }

  await c.start(worker, claimed.assignment.assignmentId, {
    attemptId: lease.attemptId,
    generation: lease.generation,
  });

  return {
    assignmentId: claimed.assignment.assignmentId,
    attemptId: lease.attemptId,
    generation: lease.generation,
  };
};

const appendSizedEvent = (
  c: Coordinator,
  args: {
    readonly worker: Awaited<ReturnType<Coordinator["authenticateWorker"]>>;
    readonly assignmentId: string;
    readonly attemptId: string;
    readonly generation: number;
    readonly eventId: string;
    readonly payload: string;
  },
) =>
  c.appendEvents(args.worker, args.assignmentId, {
    attemptId: args.attemptId,
    generation: args.generation,
    events: [
      {
        eventId: args.eventId,
        type: "agent.started",
        at: "2026-01-01T00:00:00.000Z",
        data: { payload: args.payload },
      },
    ],
  });

const clientCoordinatorFor = async () => {
  const tableName = `kado-pools-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });

  return { coordinator, client };
};

const interceptFirstCommand = (
  client: DynamoDBDocumentClient,
  commandName: string,
  onHit: () => Promise<void>,
): void => {
  let triggered = false;

  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName !== commandName || triggered) {
        return next(args);
      }

      triggered = true;
      await onHit();

      return next(args);
    },
    { step: "initialize", name: `race-${commandName}` },
  );
};

const coordinatorFor = async () => (await clientCoordinatorFor()).coordinator;

const claimAny = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const versions = { protocol: PROTOCOL_VERSION, worker: "test", adapters: {} };

describe("routing work to pools", () => {
  it("gives each pool only its owners' work and leaves the rest to laptops", async () => {
    const c = await coordinatorFor();
    await c.pools.put("mercury", settings({ mode: "on-demand" }));
    await c.pools.put("openhi", settings({ mode: "dedicated" }));
    // An enterprise: several organizations share one pool.
    await c.pools.assignOwner("mercuryco", "mercury");
    await c.pools.assignOwner("Mercury-Labs", "mercury");
    await c.pools.assignOwner("openhi-foundation", "openhi");

    const task = (repository: string, deliveryId: string) =>
      c.createTask({
        source: { kind: "operator", deliveryId },
        title: deliveryId,
        instructions: "{}",
        repository,
      });
    await task("mercuryco/web", "m1");
    await task("mercury-labs/api", "m2");
    await task("openhi-foundation/openhi", "o1");
    await task("someone-else/thing", "x1");
    expect(await c.pools.queuedCount("mercury")).toBe(2);
    expect(await c.pools.queuedCount("openhi")).toBe(1);

    const worker = async (poolId: string) => {
      const { token } = await c.pools.enrollSlot(poolId, 1, versions);
      return c.authenticateWorker(token);
    };
    const mercury = await worker("mercury");
    const openhi = await worker("openhi");
    const { code } = await c.createGrant();
    const laptop = await c.authenticateWorker(
      (
        await c.enroll({
          grant: code,
          machineName: "laptop",
          platform: "darwin",
          versions,
        })
      ).token,
    );

    const drain = async (who: typeof laptop) => {
      const titles: Array<string> = [];
      for (;;) {
        const claim = await c.claim(who, claimAny);
        if (!claim.assignment) return titles.sort();
        titles.push(claim.assignment.title);
      }
    };
    expect(await drain(openhi)).toEqual(["o1"]);
    expect(await drain(laptop)).toEqual(["x1"]);
    expect(await drain(mercury)).toEqual(["m1", "m2"]);
    expect(await c.pools.leasedCount("mercury")).toBe(2);
  });

  it("sends each job to the pool for its size, or the next larger one", async () => {
    const c = await coordinatorFor();
    for (const id of ["acme-small", "acme-large", "acme"]) {
      await c.pools.put(id, settings({ mode: "on-demand" }));
    }
    await c.pools.assignOwner("acme", "acme");
    await c.pools.assignOwner("acme", "acme-small", "small");
    await c.pools.assignOwner("acme", "acme-large", "large");
    expect(await c.pools.getOwner("acme")).toMatchObject({
      poolId: "acme",
      sizes: { small: "acme-small", large: "acme-large" },
    });
    const task = (deliveryId: string, extra: Record<string, unknown>) =>
      c.createTask({
        source: { kind: "operator", deliveryId },
        title: deliveryId,
        instructions: "{}",
        repository: "acme/app",
        ...extra,
      });
    const where = async (
      deliveryId: string,
      extra: Record<string, unknown>,
    ) => {
      const { assignmentId } = await task(deliveryId, extra);
      const a = (await c.getAssignment(assignmentId))!;
      return [a.poolId, a.size];
    };
    // A conversation turn is small; a big change is large.
    expect(await where("chat", { kind: "converse" })).toEqual([
      "acme-small",
      "small",
    ]);
    expect(await where("big", { tier: "large" })).toEqual([
      "acme-large",
      "large",
    ]);
    // No medium pool: the next larger one.
    expect(await where("fix", { tier: "medium" })).toEqual([
      "acme-large",
      "large",
    ]);
    // Without its size pools, everything goes to the default.
    await c.pools.unassignOwner("acme", "large");
    expect(await where("fix-2", { tier: "medium" })).toEqual([
      "acme",
      "medium",
    ]);
    await expect(c.pools.remove("acme-small")).rejects.toThrow(/unassign/);
    expect(taskSize("review", undefined)).toBe("medium");
    expect(taskSize("code", "small")).toBe("small");
    expect(taskSize("code", "tiny")).toBe("small");
    expect(taskSize("code", "huge")).toBe("large");
  });

  it("moves a run past its time limit to the default pool when that's where the next size runs", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand" }));
    await c.pools.put("acme-medium", settings({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme");
    await c.pools.assignOwner("acme", "acme-medium", "medium");
    const { assignmentId } = await c.createTask({
      source: { kind: "operator", deliveryId: "slow-2" },
      title: "slow",
      instructions: "{}",
      repository: "acme/app",
    });
    const { token } = await c.pools.enrollSlot("acme-medium", 1, versions);
    const worker = await c.authenticateWorker(token);
    const claim = await c.claim(worker, claimAny);
    const lease = {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
    };
    await c.start(worker, assignmentId, lease);
    await c.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "time_limit",
    });
    expect(await c.getAssignment(assignmentId)).toMatchObject({
      poolId: "acme",
      size: "large",
    });
  });

  it("moves a run that reached its time limit up to the next size", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme-medium", settings({ mode: "on-demand" }));
    await c.pools.put("acme-large", settings({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme-medium");
    await c.pools.assignOwner("acme", "acme-medium", "medium");
    await c.pools.assignOwner("acme", "acme-large", "large");
    const { assignmentId } = await c.createTask({
      source: { kind: "operator", deliveryId: "slow" },
      title: "slow",
      instructions: "{}",
      repository: "acme/app",
    });
    const { token } = await c.pools.enrollSlot("acme-medium", 1, versions);
    const worker = await c.authenticateWorker(token);
    const claim = await c.claim(worker, claimAny);
    await c.start(worker, assignmentId, {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
    });
    expect(
      await c.reconcile(worker, assignmentId, {
        attemptId: claim.lease!.attemptId,
        handback: "time_limit",
      }),
    ).toMatchObject({ decision: "requeued" });
    expect(await c.getAssignment(assignmentId)).toMatchObject({
      poolId: "acme-large",
      size: "large",
      reason:
        "previous run reached its time limit; continuing from its work on a large machine",
    });
    expect(await c.pools.queuedCount("acme-large")).toBe(1);
  });

  it("tells someone waiting when every machine is busy, and with what", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand", slots: 1 }));
    await c.pools.assignOwner("acme", "acme");
    const create = (deliveryId: string, title: string, kind?: "converse") =>
      c.createTask({
        source: { kind: "operator", deliveryId },
        title,
        instructions: "{}",
        repository: "acme/app",
        ...(kind ? { kind } : {}),
      });
    const first = await create("chat-1", "hello", "converse");
    expect(
      await waitingLine(
        c,
        (await c.getAssignment(first.assignmentId))!,
        await c.listAssignments(),
      ),
    ).toBe("_Starting a machine for this; give me a minute…_");
    await c.requestCancel(first.assignmentId);
    // The pool's one machine takes a migration; a chat turn then waits.
    await create("big", "Migrate to Vitest");
    const { token } = await c.pools.enrollSlot("acme", 1, versions);
    const worker = await c.authenticateWorker(token);
    await c.claim(worker, { ...claimAny });
    const chat = await create("chat-2", "check in here", "converse");
    expect(
      await waitingLine(
        c,
        (await c.getAssignment(chat.assignmentId))!,
        await c.listAssignments(),
      ),
    ).toBe(
      "_Every machine I have here is busy (Migrate to Vitest); I'll answer as soon as one is free…_",
    );
    // Another organization sharing the pool hears it's busy, not with what.
    await c.pools.assignOwner("globex", "acme");
    const theirs = await c.createTask({
      source: { kind: "operator", deliveryId: "chat-3" },
      title: "hi",
      instructions: "{}",
      repository: "globex/site",
      kind: "converse",
    });
    expect(
      await waitingLine(
        c,
        (await c.getAssignment(theirs.assignmentId))!,
        await c.listAssignments(),
      ),
    ).toBe(
      "_Every machine I have here is busy; I'll answer as soon as one is free…_",
    );
  });

  it("keeps a slot for conversations: other work never holds the last one", async () => {
    const c = await coordinatorFor();
    await c.pools.put(
      "acme",
      settings({ mode: "on-demand", slots: 3, conversationSlots: 1 }),
    );
    await c.pools.assignOwner("acme", "acme");
    for (const id of ["code-1", "code-2", "code-3"]) {
      await c.createTask({
        source: { kind: "operator", deliveryId: id },
        title: id,
        instructions: "{}",
        repository: "acme/app",
      });
    }
    const workers = [];
    for (const n of [1, 2, 3]) {
      const { token } = await c.pools.enrollSlot("acme", n, versions);
      workers.push(await c.authenticateWorker(token));
    }
    expect((await c.claim(workers[0], claimAny)).assignment?.title).toBe(
      "code-1",
    );
    expect((await c.claim(workers[1], claimAny)).assignment?.title).toBe(
      "code-2",
    );
    // Two code runs hold every slot not kept for conversations.
    expect((await c.claim(workers[2], claimAny)).assignment).toBeNull();
    expect(await c.pools.queuedCount("acme", "other")).toBe(1);

    // A conversation turn takes the kept slot, past the waiting code run.
    await c.createTask({
      source: { kind: "operator", deliveryId: "chat" },
      title: "create a card in the Fridge",
      instructions: "{}",
      repository: "acme/_conversation",
      kind: "converse",
    });
    expect(await c.pools.queuedCount("acme", "conversations")).toBe(1);
    const claimed = await c.claim(workers[2], claimAny);
    expect(claimed.assignment).toMatchObject({
      kind: "converse",
      title: "create a card in the Fridge",
    });
    expect(await c.pools.leasedCount("acme", "conversations")).toBe(1);
    expect(await c.pools.leasedCount("acme", "other")).toBe(2);

    // Laptops, outside any pool, keep nothing back.
    const { code } = await c.createGrant();
    const laptop = await c.authenticateWorker(
      (
        await c.enroll({
          grant: code,
          machineName: "laptop",
          platform: "darwin",
          versions,
        })
      ).token,
    );
    for (const id of ["l1", "l2"]) {
      await c.createTask({
        source: { kind: "operator", deliveryId: id },
        title: id,
        instructions: "{}",
        repository: "elsewhere/app",
      });
    }
    expect((await c.claim(laptop, claimAny)).assignment?.title).toBe("l1");
  });

  it("finds a conversation behind a full page of code runs it has no room for", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand", slots: 2 }));
    await c.pools.assignOwner("acme", "acme");
    const create = (id: string, kind?: "converse") =>
      c.createTask({
        source: { kind: "operator", deliveryId: id },
        title: id,
        instructions: "{}",
        repository: kind ? "acme/_conversation" : "acme/app",
        ...(kind ? { kind } : {}),
      });
    for (let i = 0; i < 26; i++) await create(`code-${i}`);
    await create("chat", "converse");
    const slotWorker = async (n: number) =>
      c.authenticateWorker(
        (await c.pools.enrollSlot("acme", n, versions)).token,
      );
    const first = await slotWorker(1);
    expect((await c.claim(first, claimAny)).assignment?.title).toBe("code-0");
    const second = await slotWorker(2);
    expect((await c.claim(second, claimAny)).assignment?.title).toBe("chat");
  });

  it("refuses to remove a pool that still serves owners", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme");
    await expect(c.pools.remove("acme")).rejects.toThrow(/unassign/);
    await c.pools.unassignOwner("acme");
    await c.pools.remove("acme");
    expect((await c.pools.get("acme"))?.status).toBe("removing");
    await expect(c.pools.assignOwner("acme", "acme")).rejects.toThrow(
      /no pool/,
    );
  });

  it("omits sizes when unassigning the last size override and clears poolOwners", async () => {
    const c = await coordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand" }));
    await c.pools.put("acme-large", settings({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme");
    await c.pools.assignOwner("acme", "acme-large", "large");
    expect(await c.pools.ownersFor("acme-large")).toEqual(["acme"]);

    await c.pools.unassignOwner("acme", "large");

    const owner = await c.pools.getOwner("acme");
    expect(owner?.sizes).toBeUndefined();
    expect(await c.pools.ownersFor("acme-large")).toEqual([]);
  });

  it("lets one provisioner pass hold the lock at a time", async () => {
    const c = await coordinatorFor();
    const first = await c.acquireLock("pools", 60_000);
    expect(first).toBeDefined();
    expect(await c.acquireLock("pools", 60_000)).toBeUndefined();
    await c.releaseLock("pools", first!);
    expect(await c.acquireLock("pools", 60_000)).toBeDefined();
  });

  it("paginates queuedCount, leasedCount, expireLeases, and describeAssignment past DynamoDB's 1 MB page cap", async () => {
    const { coordinator: c, startKeys, clock } = await pagedCoordinatorFor();
    await c.pools.put(
      "acme",
      settings({ mode: "on-demand", slots: 5, conversationSlots: 0 }),
    );
    await c.pools.assignOwner("acme", "acme");

    const largeInstructions = "x".repeat(300_000);
    for (const i of [0, 1, 2, 3, 4]) {
      await createSizedTask(c, `big-${i}`, largeInstructions);
    }

    startKeys.length = 0;
    expect(await c.pools.queuedCount("acme")).toBe(5);
    expect(startKeys.some(Boolean)).toBe(true);

    const { token } = await c.pools.enrollSlot("acme", 1, versions);
    const worker = await c.authenticateWorker(token);
    const leases = [];
    for (const _ of [0, 1, 2, 3, 4]) {
      leases.push(await claimAndStartNext(c, worker));
    }

    startKeys.length = 0;
    expect(await c.pools.leasedCount("acme")).toBe(5);
    expect(startKeys.some(Boolean)).toBe(true);

    const largeEventPayload = "e".repeat(300_000);
    for (const i of [0, 1, 2, 3, 4]) {
      await appendSizedEvent(c, {
        worker,
        ...leases[0],
        eventId: `evt-${i}`,
        payload: largeEventPayload,
      });
    }

    startKeys.length = 0;
    const described = await c.describeAssignment(leases[0].assignmentId);
    expect(described.attempts).toHaveLength(1);
    expect(described.events).toHaveLength(5);
    expect(startKeys.some(Boolean)).toBe(true);

    clock.nowMs += 120_000;
    startKeys.length = 0;
    expect(await c.expireLeases()).toBe(5);
    expect(startKeys.some(Boolean)).toBe(true);
  });

  it("paginates pendingOutbox across multiple ExclusiveStartKey pages", async () => {
    const { coordinator: c, startKeys, clock } = await pagedCoordinatorFor(2);
    await c.pools.put(
      "acme",
      settings({ mode: "on-demand", slots: 5, conversationSlots: 0 }),
    );
    await c.pools.assignOwner("acme", "acme");

    for (const i of [0, 1, 2, 3, 4]) {
      await createSizedTask(c, `obx-${i}`, "{}");
    }

    const { token } = await c.pools.enrollSlot("acme", 1, versions);
    const worker = await c.authenticateWorker(token);
    for (const _ of [0, 1, 2, 3, 4]) {
      await claimAndStartNext(c, worker);
    }

    clock.nowMs += 120_000;
    expect(await c.expireLeases()).toBe(5);

    startKeys.length = 0;
    const outbox = await c.pendingOutbox();
    expect(outbox).toHaveLength(15);
    expect(startKeys.filter(Boolean).length).toBeGreaterThanOrEqual(7);
  });
});

class FakeCloud implements PoolCloud {
  public image = "img:1";
  public readonly calls: Array<string> = [];
  public readonly secrets = new Map<string, Record<string, SlotIdentity>>();
  public tasks: Array<RunningSlot> = [];
  private nextTask = 0;

  public fingerprint(p: PoolRecord) {
    return `${this.image}/${p.cpu}/${p.memory}`;
  }
  public async listSlots() {
    return [...this.tasks];
  }
  public async ensureAccessPoint(p: PoolRecord) {
    this.calls.push(`access-point:${p.poolId}`);
    return {
      accessPointId: `fsap-${p.poolId}`,
      accessPointArn: `arn:ap:${p.poolId}`,
      toolsAccessPointId: `fsap-${p.poolId}-tools`,
      toolsAccessPointArn: `arn:ap:${p.poolId}-tools`,
    };
  }
  public async readIdentities(arn: string) {
    return this.secrets.get(arn) ?? {};
  }
  public async writeIdentities(
    p: PoolRecord,
    identities: Record<string, SlotIdentity>,
  ) {
    const arn = `arn:secret:${p.poolId}`;
    this.secrets.set(arn, identities);
    this.calls.push(`identities:${Object.keys(identities).join(",")}`);
    return arn;
  }
  public async ensureRole(p: PoolRecord) {
    this.calls.push(`role:${p.poolId}`);
    return `arn:role:${p.poolId}`;
  }
  public async registerTaskDefinition(p: PoolRecord) {
    this.calls.push(`task-definition:${this.image}`);
    return `arn:td:${p.poolId}:${this.image}`;
  }
  public async runTask(_p: PoolRecord, taskDefinitionArn: string, n: number) {
    this.calls.push(`start:${n}`);
    this.tasks.push({
      slot: n,
      taskArn: `task-${++this.nextTask}`,
      taskDefinitionArn,
      stopping: false,
    });
  }
  public async stopTask(taskArn: string) {
    this.calls.push(`stop:${taskArn}`);
    this.tasks = this.tasks.map((t) =>
      t.taskArn === taskArn ? { ...t, stopping: true } : t,
    );
  }
  public async deleteResources(p: PoolRecord) {
    this.calls.push(`delete:${p.poolId}`);
  }
}

describe("provisioning a pool", () => {
  it("builds an on-demand pool, then starts a container only for queued work", async () => {
    const c = await coordinatorFor();
    const cloud = new FakeCloud();
    const provisioner = new Provisioner({
      pools: c.pools,
      revokeWorker: (id) => c.revokeWorker(id),
      localHeadStart: (id) => c.localHeadStart(id),
      queuedImages: (id) => c.queuedImages(id),
      cloud,
    });
    await c.pools.put("acme", settings({ mode: "on-demand", slots: 2 }));
    await c.pools.assignOwner("acme", "acme");

    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual([
      "access-point:acme",
      "identities:1,2",
      "role:acme",
      "task-definition:img:1",
    ]);
    const built = (await c.pools.get("acme"))!;
    expect(Object.keys(built.resources.slotWorkers!)).toEqual(["1", "2"]);
    const slotOne = cloud.secrets.get("arn:secret:acme")!["1"];
    // Tokens live in the secret, never in the pool record.
    expect(JSON.stringify(built)).not.toContain(slotOne.token);
    expect((await c.authenticateWorker(slotOne.token)).poolId).toBe("acme");

    cloud.calls.length = 0;
    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual([]);

    await c.createTask({
      source: { kind: "operator", deliveryId: "d1" },
      title: "t",
      instructions: "{}",
      repository: "acme/app",
    });
    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual(["start:1"]);
    expect((await c.pools.get("acme"))!.resources.running).toBe(0);
  });

  it("starts a container for a waiting conversation while code fills the other slots", async () => {
    const c = await coordinatorFor();
    const cloud = new FakeCloud();
    const provisioner = new Provisioner({
      pools: c.pools,
      revokeWorker: (id) => c.revokeWorker(id),
      localHeadStart: (id) => c.localHeadStart(id),
      queuedImages: (id) => c.queuedImages(id),
      cloud,
    });
    await c.pools.put("acme", settings({ mode: "on-demand", slots: 3 }));
    await c.pools.assignOwner("acme", "acme");
    await provisioner.reconcile("acme");
    for (const id of ["code-1", "code-2", "code-3"]) {
      await c.createTask({
        source: { kind: "operator", deliveryId: id },
        title: id,
        instructions: "{}",
        repository: "acme/app",
      });
    }
    cloud.calls.length = 0;
    await provisioner.reconcile("acme");
    // Code gets two containers; the third slot is kept.
    expect(cloud.calls).toEqual(["start:1", "start:2"]);
    for (const n of [1, 2]) {
      const { token } = await c.pools.enrollSlot("acme", n, versions);
      await c.claim(await c.authenticateWorker(token), claimAny);
    }
    cloud.calls.length = 0;
    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual([]);

    await c.createTask({
      source: { kind: "operator", deliveryId: "chat" },
      title: "what's in Review?",
      instructions: "{}",
      repository: "acme/_conversation",
      kind: "converse",
    });
    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual(["start:3"]);
  });

  it("rolls a dedicated pool onto a new image and removes it cleanly", async () => {
    const c = await coordinatorFor();
    const cloud = new FakeCloud();
    const provisioner = new Provisioner({
      pools: c.pools,
      revokeWorker: (id) => c.revokeWorker(id),
      localHeadStart: (id) => c.localHeadStart(id),
      queuedImages: (id) => c.queuedImages(id),
      cloud,
    });
    await c.pools.put("acme", settings({ mode: "dedicated", slots: 1 }));
    await provisioner.reconcile("acme");
    await provisioner.reconcile("acme");
    expect(cloud.tasks.map((t) => t.slot)).toEqual([1]);

    cloud.image = "img:2";
    cloud.calls.length = 0;
    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual(["task-definition:img:2"]);
    await provisioner.reconcile("acme");
    expect(cloud.calls.at(-1)).toBe("stop:task-1");
    // The drained container leaves; its replacement runs the new image.
    cloud.tasks = cloud.tasks.filter((t) => !t.stopping);
    await provisioner.reconcile("acme");
    expect(cloud.tasks.map((t) => t.taskDefinitionArn)).toEqual([
      "arn:td:acme:img:2",
    ]);

    const slotWorker = (await c.pools.get("acme"))!.resources.slotWorkers!["1"];
    await c.pools.remove("acme");
    await provisioner.reconcile("acme");
    expect(cloud.calls.at(-1)).toMatch(/^stop:/);
    cloud.tasks = [];
    await provisioner.reconcile("acme");
    expect(cloud.calls.at(-1)).toBe("delete:acme");
    expect(await c.pools.get("acme")).toBeUndefined();
    expect((await c.getWorker(slotWorker))?.revokedAt).toBeDefined();
  });

  it("retries setPoolResources on concurrent write without losing resources", async () => {
    const { coordinator: c, client } = await clientCoordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand", slots: 1 }));

    interceptFirstCommand(client, "UpdateItemCommand", async () => {
      await c.pools.setResources("acme", {
        secretArn: "arn:secret:concurrent",
      });
    });

    await c.pools.setResources("acme", { roleArn: "arn:role:mine" });
    expect((await c.pools.get("acme"))?.resources).toEqual({
      secretArn: "arn:secret:concurrent",
      roleArn: "arn:role:mine",
    });
  });

  it("retries assignOwner on concurrent size assignment without losing sizes", async () => {
    const { coordinator: c, client } = await clientCoordinatorFor();
    await c.pools.put("acme", settings({ mode: "on-demand" }));
    await c.pools.put("acme-small", settings({ mode: "on-demand" }));
    await c.pools.put("acme-large", settings({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme");

    interceptFirstCommand(client, "PutItemCommand", async () => {
      await c.pools.assignOwner("acme", "acme-small", "small");
    });

    await c.pools.assignOwner("acme", "acme-large", "large");
    expect((await c.pools.getOwner("acme"))?.sizes).toEqual({
      small: "acme-small",
      large: "acme-large",
    });
  });
});
