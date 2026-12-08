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

const coordinatorFor = async () => {
  const tableName = `kado-pools-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  return new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });
};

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
    await c.putPool("mercury", settings({ mode: "on-demand" }));
    await c.putPool("openhi", settings({ mode: "dedicated" }));
    // An enterprise: several organizations share one pool.
    await c.assignOwner("mercuryco", "mercury");
    await c.assignOwner("Mercury-Labs", "mercury");
    await c.assignOwner("openhi-foundation", "openhi");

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
    expect(await c.queuedCount("mercury")).toBe(2);
    expect(await c.queuedCount("openhi")).toBe(1);

    const worker = async (poolId: string) => {
      const { token } = await c.enrollSlot(poolId, 1, versions);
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
    expect(await c.leasedCount("mercury")).toBe(2);
  });

  it("sends each job to the pool for its size, or the next larger one", async () => {
    const c = await coordinatorFor();
    for (const id of ["acme-small", "acme-large", "acme"]) {
      await c.putPool(id, settings({ mode: "on-demand" }));
    }
    await c.assignOwner("acme", "acme");
    await c.assignOwner("acme", "acme-small", "small");
    await c.assignOwner("acme", "acme-large", "large");
    expect(await c.getOwner("acme")).toMatchObject({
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
    expect(await where("fix", { tier: "standard" })).toEqual([
      "acme-large",
      "large",
    ]);
    // Without its size pools, everything goes to the default.
    await c.unassignOwner("acme", "large");
    expect(await where("fix-2", { tier: "standard" })).toEqual([
      "acme",
      "medium",
    ]);
    await expect(c.removePool("acme-small")).rejects.toThrow(/unassign/);
    expect(taskSize("review", undefined)).toBe("medium");
    expect(taskSize("code", "small")).toBe("small");
  });

  it("moves a run past its time limit to the default pool when that's where the next size runs", async () => {
    const c = await coordinatorFor();
    await c.putPool("acme", settings({ mode: "on-demand" }));
    await c.putPool("acme-medium", settings({ mode: "on-demand" }));
    await c.assignOwner("acme", "acme");
    await c.assignOwner("acme", "acme-medium", "medium");
    const { assignmentId } = await c.createTask({
      source: { kind: "operator", deliveryId: "slow-2" },
      title: "slow",
      instructions: "{}",
      repository: "acme/app",
    });
    const { token } = await c.enrollSlot("acme-medium", 1, versions);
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
    await c.putPool("acme-medium", settings({ mode: "on-demand" }));
    await c.putPool("acme-large", settings({ mode: "on-demand" }));
    await c.assignOwner("acme", "acme-medium");
    await c.assignOwner("acme", "acme-medium", "medium");
    await c.assignOwner("acme", "acme-large", "large");
    const { assignmentId } = await c.createTask({
      source: { kind: "operator", deliveryId: "slow" },
      title: "slow",
      instructions: "{}",
      repository: "acme/app",
    });
    const { token } = await c.enrollSlot("acme-medium", 1, versions);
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
    expect(await c.queuedCount("acme-large")).toBe(1);
  });

  it("tells someone waiting when every machine is busy, and with what", async () => {
    const c = await coordinatorFor();
    await c.putPool("acme", settings({ mode: "on-demand", slots: 1 }));
    await c.assignOwner("acme", "acme");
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
    const { token } = await c.enrollSlot("acme", 1, versions);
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
    await c.assignOwner("globex", "acme");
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
    await c.putPool(
      "acme",
      settings({ mode: "on-demand", slots: 3, conversationSlots: 1 }),
    );
    await c.assignOwner("acme", "acme");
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
      const { token } = await c.enrollSlot("acme", n, versions);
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
    expect(await c.queuedCount("acme", "other")).toBe(1);

    // A conversation turn takes the kept slot, past the waiting code run.
    await c.createTask({
      source: { kind: "operator", deliveryId: "chat" },
      title: "create a card in the Fridge",
      instructions: "{}",
      repository: "acme/_conversation",
      kind: "converse",
    });
    expect(await c.queuedCount("acme", "conversations")).toBe(1);
    const claimed = await c.claim(workers[2], claimAny);
    expect(claimed.assignment).toMatchObject({
      kind: "converse",
      title: "create a card in the Fridge",
    });
    expect(await c.leasedCount("acme", "conversations")).toBe(1);
    expect(await c.leasedCount("acme", "other")).toBe(2);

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
    await c.putPool("acme", settings({ mode: "on-demand", slots: 2 }));
    await c.assignOwner("acme", "acme");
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
      c.authenticateWorker((await c.enrollSlot("acme", n, versions)).token);
    const first = await slotWorker(1);
    expect((await c.claim(first, claimAny)).assignment?.title).toBe("code-0");
    const second = await slotWorker(2);
    expect((await c.claim(second, claimAny)).assignment?.title).toBe("chat");
  });

  it("refuses to remove a pool that still serves owners", async () => {
    const c = await coordinatorFor();
    await c.putPool("acme", settings({ mode: "on-demand" }));
    await c.assignOwner("acme", "acme");
    await expect(c.removePool("acme")).rejects.toThrow(/unassign/);
    await c.unassignOwner("acme");
    await c.removePool("acme");
    expect((await c.getPool("acme"))?.status).toBe("removing");
    await expect(c.assignOwner("acme", "acme")).rejects.toThrow(/no pool/);
  });

  it("lets one provisioner pass hold the lock at a time", async () => {
    const c = await coordinatorFor();
    const first = await c.acquireLock("pools", 60_000);
    expect(first).toBeDefined();
    expect(await c.acquireLock("pools", 60_000)).toBeUndefined();
    await c.releaseLock("pools", first!);
    expect(await c.acquireLock("pools", 60_000)).toBeDefined();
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
    const provisioner = new Provisioner({ coordinator: c, cloud });
    await c.putPool("acme", settings({ mode: "on-demand", slots: 2 }));
    await c.assignOwner("acme", "acme");

    await provisioner.reconcile("acme");
    expect(cloud.calls).toEqual([
      "access-point:acme",
      "identities:1,2",
      "role:acme",
      "task-definition:img:1",
    ]);
    const built = (await c.getPool("acme"))!;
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
    expect((await c.getPool("acme"))!.resources.running).toBe(0);
  });

  it("starts a container for a waiting conversation while code fills the other slots", async () => {
    const c = await coordinatorFor();
    const cloud = new FakeCloud();
    const provisioner = new Provisioner({ coordinator: c, cloud });
    await c.putPool("acme", settings({ mode: "on-demand", slots: 3 }));
    await c.assignOwner("acme", "acme");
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
      const { token } = await c.enrollSlot("acme", n, versions);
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
    const provisioner = new Provisioner({ coordinator: c, cloud });
    await c.putPool("acme", settings({ mode: "dedicated", slots: 1 }));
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

    const slotWorker = (await c.getPool("acme"))!.resources.slotWorkers!["1"];
    await c.removePool("acme");
    await provisioner.reconcile("acme");
    expect(cloud.calls.at(-1)).toMatch(/^stop:/);
    cloud.tasks = [];
    await provisioner.reconcile("acme");
    expect(cloud.calls.at(-1)).toBe("delete:acme");
    expect(await c.getPool("acme")).toBeUndefined();
    expect((await c.getWorker(slotWorker))?.revokedAt).toBeDefined();
  });
});
