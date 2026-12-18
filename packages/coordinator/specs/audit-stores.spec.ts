import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
} from "../src";
import type { DynamoDbLocal } from "../src";
import type { AuditEvent, AuditHook } from "../src/regulated";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const SECRET_PROMPT = "super-secret-prompt-body-that-must-never-be-audited";

const ALLOWED_KEYS = new Set([
  "action",
  "at",
  "operation",
  "outcome",
  "owner",
  "protectedData",
  "subject",
  "store",
]);

const CLAIM_ALL = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const setup = async (audit?: AuditHook, protectedData?: boolean) => {
  const tableName = `kado-audit-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const now = new Date("2026-12-16T00:00:00.000Z");
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-audit-art-")),
    ),
    now: () => now,
    audit,
    protectedData,
  });

  return { coordinator, tableName };
};

const registerWorker = async (coordinator: Coordinator) => {
  const { code } = await coordinator.createGrant();
  const { token } = await coordinator.enroll({
    grant: code,
    machineName: "audit-worker",
    platform: "linux",
    versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
  });

  return coordinator.authenticateWorker(token);
};

const runTaskLeaseBudgetOps = async (
  coordinator: Coordinator,
  worker: Awaited<ReturnType<typeof registerWorker>>,
) => {
  const created = await coordinator.createTask({
    source: { kind: "github", deliveryId: "del-1" },
    repository: "acme/app",
    title: SECRET_PROMPT,
    instructions: SECRET_PROMPT,
    baseRef: "main",
  });

  await coordinator.getTask(created.taskId);
  await coordinator.listTasks();
  await coordinator.setTaskReply(
    created.taskId,
    "statusCommentId",
    SECRET_PROMPT,
  );
  await coordinator.setTaskWaiting(created.taskId, {
    assignmentId: created.assignmentId,
    question: SECRET_PROMPT,
    hasSession: false,
  });
  await coordinator.setTaskStatusRest(created.taskId, SECRET_PROMPT);
  await coordinator.guard.noteGuardStop(created.taskId, {
    rule: "egress",
    assignmentId: created.assignmentId,
  });
  await coordinator.taskForConversation("conv-1");

  const claimed = await coordinator.claim(worker, CLAIM_ALL);
  expect(claimed.assignment?.assignmentId).toBe(created.assignmentId);
  const lease = claimed.lease!;
  await coordinator.start(worker, created.assignmentId, lease);
  await coordinator.heartbeat(worker, created.assignmentId, lease);
  await coordinator.wait(worker, created.assignmentId, {
    ...lease,
    question: SECRET_PROMPT,
  });
  await coordinator.answered(worker, created.assignmentId, lease);
  await coordinator.pools.leasedCount("default");

  await coordinator.setMonthlyCap("acme", 250);
  await coordinator.countModelCall("acme", SECRET_PROMPT, {
    inputTokens: 1,
    outputTokens: 1,
  });
  await coordinator.countLeadCall("acme", { inputTokens: 1, outputTokens: 1 });
  await coordinator.orgSpend("acme");
  await coordinator.leadSpend("acme");
  await coordinator.dueBudgetNotices();

  return created;
};

describe("Coordinator store audit hooks (#338)", () => {
  test("emits id-only AuditEvents across real DynamoDB tasks, leases, and budgets", async () => {
    const events: Array<AuditEvent> = [];
    const { coordinator } = await setup((event) => {
      events.push(event);
    }, true);
    const worker = await registerWorker(coordinator);
    const created = await runTaskLeaseBudgetOps(coordinator, worker);

    const byOp = new Map(events.map((e) => [e.operation, e]));
    expect(byOp.get("createTask")).toMatchObject({
      store: "tasks",
      action: "write",
      owner: "acme",
      subject: created.taskId,
      outcome: "allowed",
      protectedData: true,
    });
    expect(byOp.get("answered")).toMatchObject({
      store: "leases",
      action: "write",
      subject: created.assignmentId,
    });
    expect(byOp.get("dueBudgetNotices")).toMatchObject({
      store: "budgets",
      action: "write",
    });
    expect(events.map((e) => e.operation)).toEqual(
      expect.arrayContaining([
        "getTask",
        "setTaskStatusRest",
        "noteGuardStop",
        "taskForConversation",
        "claim",
        "start",
        "heartbeat",
        "wait",
        "setMonthlyCap",
      ]),
    );
    expect(
      events.every((e) => Object.keys(e).every((k) => ALLOWED_KEYS.has(k))),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain(SECRET_PROMPT);
  });

  test("defaults protectedData to false when omitted", async () => {
    const events: Array<AuditEvent> = [];
    const { coordinator } = await setup((event) => {
      events.push(event);
    });

    await coordinator.orgSpend("acme");
    expect(events[0]?.protectedData).toBe(false);
  });

  test("stops task, lease, and budget mutations when the audit hook throws", async () => {
    let fail = false;
    const { coordinator } = await setup(() => {
      if (fail) {
        throw new Error("audit sink unavailable");
      }
    }, true);

    const worker = await registerWorker(coordinator);
    await coordinator.setMonthlyCap("acme", 200);
    const created = await coordinator.createTask({
      source: { kind: "github", deliveryId: "del-2" },
      repository: "acme/app",
      title: "Fix bug",
      instructions: "Fix the bug",
      baseRef: "main",
    });

    fail = true;
    await expect(
      coordinator.createTask({
        source: { kind: "github", deliveryId: "del-3" },
        repository: "acme/app",
        title: "Blocked task",
        instructions: "Should not be stored",
        baseRef: "main",
      }),
    ).rejects.toThrow("audit sink unavailable");
    await expect(coordinator.claim(worker, CLAIM_ALL)).rejects.toThrow(
      "audit sink unavailable",
    );
    await expect(
      coordinator.setTaskReply(created.taskId, "statusCommentId", "blocked"),
    ).rejects.toThrow("audit sink unavailable");
    await expect(coordinator.setMonthlyCap("acme", 10)).rejects.toThrow(
      "audit sink unavailable",
    );
    await expect(coordinator.dueBudgetNotices()).rejects.toThrow(
      "audit sink unavailable",
    );

    fail = false;
    const tasks = await coordinator.listTasks();
    expect(tasks.map((t) => t.taskId)).toEqual([created.taskId]);
    const loaded = await coordinator.getTask(created.taskId);
    expect(loaded?.statusCommentId).toBeUndefined();
    const spend = await coordinator.orgSpend("acme");
    expect(spend.capUsd).toBe(200);
    const assignment = await coordinator.getAssignment(created.assignmentId);
    expect(assignment?.state).toBe("queued");
    expect(await coordinator.pools.leasedCount("default")).toBe(0);
  });
});
