import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { GuardDenial, LeaseRef } from "@kado/protocol";
import {
  APPROVED_PROMPT,
  defaultOodaLoop,
  DESIGN_OPTIONS_INSTRUCTIONS,
  MAX_DIRECT_BYTES,
  MAX_PHASE_CHECKS,
  PLAN_MARKER,
  PoolSettings,
  PROTOCOL_VERSION,
  StagedDownload,
  planFeedbackPrompt,
  planPending,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import type { TableKey } from "../src/table";
import { isConditionalFailure } from "../src/errors";
import type {
  ArtifactStore,
  DynamoDbLocal,
  OutboxRecord,
  WorkerRecord,
} from "../src";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  Dispatcher,
  MAX_DELIVERY_ATTEMPTS,
  FileArtifactStore,
  key as tableKey,
  LOCAL_AWS_CONFIG,
  MAX_LOST_ATTEMPTS,
  Router,
  startDynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const LEASE_MS = 60_000;

const setup = async () => {
  const tableName = `kado-test-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-10-26T12:00:00.000Z");
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const artifacts: ArtifactStore = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts,
    leaseMs: LEASE_MS,
    now: () => now,
  });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const enrollWorker = async (name = "laptop"): Promise<WorkerRecord> => {
    const { code } = await coordinator.createGrant();
    const { token } = await coordinator.enroll({
      grant: code,
      machineName: name,
      platform: "darwin",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    return coordinator.authenticateWorker(token);
  };
  const queueTask = (deliveryId = "d1", extra = {}) =>
    coordinator.createTask({
      source: { kind: "operator", deliveryId },
      title: "Fix it",
      instructions: "{}",
      repository: "kado",
      ...extra,
    });
  return {
    client,
    artifacts,
    tableName,
    coordinator,
    advance,
    enrollWorker,
    queueTask,
  };
};

const claimAll = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const leaseOf = (
  claim: Awaited<ReturnType<Coordinator["claim"]>>,
): LeaseRef => ({
  attemptId: claim.lease!.attemptId,
  generation: claim.lease!.generation,
});

const noChanges = (lease: LeaseRef, worker: WorkerRecord) => ({
  ...lease,
  outcome: { kind: "no_changes" as const, summary: "done" },
  provenance: {
    agent: "fake",
    workerId: worker.workerId,
    workerVersion: "0.1.0",
  },
});

const guardDenialFixture: GuardDenial = {
  verdict: "deny",
  rule: "scope",
  reason: "blocked by guard",
  action: { tool: "bash", target: "curl example.com" },
};

const STALE_FLAGS = [
  "cancelRequested",
  "guardDenied",
  "outboundAllowed",
  "question",
  "answer",
  "answeredBy",
  "steerable",
] as const;

const expectStaleFlagsCleared = (
  assignment: Awaited<ReturnType<Coordinator["getAssignment"]>>,
) => {
  expect(assignment).toBeDefined();
  for (const flag of STALE_FLAGS) {
    expect(assignment?.[flag]).toBeUndefined();
  }
};

const failClaimRead = (
  client: ReturnType<typeof createDocumentClient>,
  key: z.infer<typeof TableKey>,
  message: string,
) => {
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (
        context.commandName === "GetItemCommand" &&
        "Key" in args.input &&
        isDeepStrictEqual(args.input.Key, key)
      ) {
        throw new Error(message);
      }
      return next(args);
    },
    { step: "initialize", name: "fail-claim-read" },
  );
};

describe("enrollment", () => {
  it("uses each grant once", async () => {
    const { coordinator } = await setup();
    const { code } = await coordinator.createGrant();
    const request = {
      grant: code,
      machineName: "a",
      platform: "linux",
      versions: { protocol: 1, worker: "0.1.0", adapters: {} },
    };
    await coordinator.enroll(request);
    await expect(coordinator.enroll(request)).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it("rejects expired grants", async () => {
    const { coordinator, advance } = await setup();
    const { code } = await coordinator.createGrant(1);
    advance(2 * 60_000);
    await expect(
      coordinator.enroll({
        grant: code,
        machineName: "a",
        platform: "linux",
        versions: { protocol: 1, worker: "0.1.0", adapters: {} },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("stops authenticating a revoked worker", async () => {
    const { coordinator } = await setup();
    const { code } = await coordinator.createGrant();
    const { token, workerId } = await coordinator.enroll({
      grant: code,
      machineName: "a",
      platform: "linux",
      versions: { protocol: 1, worker: "0.1.0", adapters: {} },
    });
    const tampered = token.replace(/.$/, "x");
    expect(tampered).not.toBe(token);
    await expect(
      coordinator.authenticateWorker(tampered),
    ).rejects.toMatchObject({
      code: "unauthorized",
    });
    await coordinator.revokeWorker(workerId);
    await expect(coordinator.authenticateWorker(token)).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(
      coordinator.authenticateWorker(tampered),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("tasks and claims", () => {
  it("creates one task for a duplicate delivery", async () => {
    const { coordinator, queueTask } = await setup();
    const first = await queueTask("same");
    const second = await queueTask("same");
    expect(second).toEqual({ ...first, duplicate: true });
    expect(await coordinator.listAssignments()).toHaveLength(1);
  });

  it("gives one assignment to exactly one of several racing workers", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    await queueTask();
    const workers = await Promise.all(
      ["a", "b", "c", "d"].map((n) => enrollWorker(n)),
    );
    const claims = await Promise.all(
      workers.map((w) => coordinator.claim(w, claimAll)),
    );
    expect(claims.filter((c) => c.assignment)).toHaveLength(1);
    expect(claims.filter((c) => !c.assignment)[0].retryAfterMs).toBeGreaterThan(
      0,
    );
  });

  it("matches repository, capability, and agent profile", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    await queueTask("d1", {
      requiredCapabilities: ["gpu"],
      agentProfile: "claude",
    });
    const worker = await enrollWorker();

    expect((await coordinator.claim(worker, claimAll)).assignment).toBeNull();
    expect(
      (
        await coordinator.claim(worker, {
          capabilities: ["gpu"],
          profiles: [{ id: "p1", agent: "codex", capabilities: [] }],
          repositories: [],
          anyRepository: true,
        })
      ).assignment,
    ).toBeNull();
    expect(
      (
        await coordinator.claim(worker, {
          capabilities: ["gpu"],
          profiles: [{ id: "p2", agent: "claude", capabilities: [] }],
          repositories: ["other-repo"],
          anyRepository: false,
        })
      ).assignment,
    ).toBeNull();
    expect(
      (
        await coordinator.claim(worker, {
          capabilities: [],
          profiles: [{ id: "p2", agent: "claude", capabilities: ["gpu"] }],
          repositories: ["kado"],
          anyRepository: false,
        })
      ).assignment,
    ).not.toBeNull();
  });
});

describe("images", () => {
  it("go to the worker with the assignment, and carry into a resumed run", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const png = Buffer.from("\x89PNG fake");
    const [shot] = await coordinator.keepImages([
      {
        name: "login 500.png",
        from: "the Slack conversation",
        fetch: async () =>
          new Response(png, { headers: { "content-type": "image/png" } }),
      },
    ]);
    expect(shot).toMatchObject({
      name: "login-500.png",
      mimeType: "image/png",
      size: png.length,
      from: "the Slack conversation",
    });
    const { assignmentId } = await queueTask("d-img", {
      attachments: [shot],
    });
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    // The worker learns what they are, not where they're kept.
    expect(claim.assignment?.attachments).toEqual([
      {
        name: "login-500.png",
        mimeType: "image/png",
        size: png.length,
        from: "the Slack conversation",
      },
    ]);
    const download = await coordinator.getAttachment(worker, assignmentId, 0);
    expect(Buffer.from(download.dataBase64, "base64")).toEqual(png);
    await expect(
      coordinator.getAttachment(worker, assignmentId, 1),
    ).rejects.toMatchObject({ code: "not_found" });
    const other = await enrollWorker("other");
    await expect(
      coordinator.getAttachment(other, assignmentId, 0),
    ).rejects.toMatchObject({ code: "not_found" });

    // Stopped to ask, then answered: the next run has the images too.
    const asked = await queueTask("d-img-2", { attachments: [shot] });
    await coordinator.requestCancel(asked.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: asked.assignmentId,
      question: "Which page?",
      hasSession: false,
    });
    expect(await coordinator.answer(asked.taskId, "the login page")).toBe(
      "resumed",
    );
    const next = (await coordinator.getTask(asked.taskId))!.assignmentIds.at(
      -1,
    )!;
    expect((await coordinator.getAssignment(next))?.attachments).toEqual([
      shot,
    ]);
  });
});

const started = async (steering: boolean) => {
  const s = await setup();
  const { assignmentId } = await s.queueTask();
  const worker = await s.enrollWorker();
  const claim = await s.coordinator.claim(worker, claimAll);
  const lease = leaseOf(claim);
  await s.coordinator.start(
    worker,
    assignmentId,
    steering ? { ...lease, steering } : lease,
  );
  return { ...s, assignmentId, worker, lease };
};

describe("steering a running agent", () => {
  const said = { id: "github:1", author: "sam", body: "use the helper" };

  it("passes a message to an agent with hooks on its next heartbeat, once per id", async () => {
    const s = await started(true);
    expect(await s.coordinator.steer(s.assignmentId, said)).toBe("live");
    expect(await s.coordinator.steer(s.assignmentId, said)).toBe("live");
    const beat = await s.coordinator.heartbeat(
      s.worker,
      s.assignmentId,
      s.lease,
    );
    expect(beat.steering).toEqual([
      expect.objectContaining({
        id: "github:1",
        author: "sam",
        body: "use the helper",
      }),
    ]);
  });

  it("queues it as feedback for an agent without hooks, and sends it nowhere mid-run", async () => {
    const s = await started(false);
    expect(await s.coordinator.steer(s.assignmentId, said)).toBe("queued");
    expect(
      (await s.coordinator.heartbeat(s.worker, s.assignmentId, s.lease))
        .steering,
    ).toEqual([]);
    expect(
      (await s.coordinator.getAssignment(s.assignmentId))?.steering,
    ).toEqual([expect.objectContaining({ id: "github:1", queued: true })]);
  });

  it("keeps which messages the agent was handed, for the result", async () => {
    const s = await started(true);
    await s.coordinator.steer(s.assignmentId, said);
    await s.coordinator.reportResult(s.worker, s.assignmentId, {
      ...noChanges(s.lease, s.worker),
      steeringDelivered: ["github:1"],
    });
    expect(
      (await s.coordinator.getAttempt(s.assignmentId, s.lease.attemptId))
        ?.steeringDelivered,
    ).toEqual(["github:1"]);
  });

  it("takes a message while the run is queued, and hands it over at its first beat", async () => {
    const s = await setup();
    const { assignmentId } = await s.queueTask();
    expect(await s.coordinator.steer(assignmentId, said)).toBe("live");
    const worker = await s.enrollWorker();
    const claim = await s.coordinator.claim(worker, claimAll);
    const lease = leaseOf(claim);
    await s.coordinator.start(worker, assignmentId, {
      ...lease,
      steering: true,
    });
    const beat = await s.coordinator.heartbeat(worker, assignmentId, lease);
    expect(beat.steering).toEqual([
      expect.objectContaining({ id: "github:1", body: "use the helper" }),
    ]);
  });

  it("keeps a message over the limit as feedback instead of refusing it", async () => {
    const s = await started(true);
    for (let i = 0; i < 20; i++) {
      expect(
        await s.coordinator.steer(s.assignmentId, { ...said, id: `m${i}` }),
      ).toBe("live");
    }
    expect(
      await s.coordinator.steer(s.assignmentId, { ...said, id: "over" }),
    ).toBe("queued");
    const kept = (await s.coordinator.getAssignment(s.assignmentId))?.steering;
    expect(kept?.at(-1)).toEqual(
      expect.objectContaining({ id: "over", queued: true }),
    );
  });

  it("returns a duplicate by what was stored, not the current state", async () => {
    const s = await setup();
    const { assignmentId } = await s.queueTask();
    expect(await s.coordinator.steer(assignmentId, said)).toBe("live");
    const worker = await s.enrollWorker();
    const claim = await s.coordinator.claim(worker, claimAll);
    await s.coordinator.start(worker, assignmentId, leaseOf(claim));
    expect(await s.coordinator.steer(assignmentId, said)).toBe("live");
  });

  it("keeps messages for a run held for reconciliation, as feedback", async () => {
    const s = await started(true);
    s.advance(LEASE_MS + 1);
    await s.coordinator.expireLeases();
    expect(await s.coordinator.steer(s.assignmentId, said)).toBe("queued");
    expect(
      (await s.coordinator.getAssignment(s.assignmentId))?.steering,
    ).toEqual([expect.objectContaining({ id: "github:1", queued: true })]);
  });

  it("folds messages past the stored cap into one record", async () => {
    const s = await started(true);
    for (let i = 0; i < 100; i++) {
      await s.coordinator.steer(s.assignmentId, { ...said, id: `m${i}` });
    }
    expect(
      await s.coordinator.steer(s.assignmentId, { ...said, id: "x1" }),
    ).toBe("queued");
    expect(
      await s.coordinator.steer(s.assignmentId, { ...said, id: "x2" }),
    ).toBe("queued");
    // A redelivery isn't folded in twice.
    await s.coordinator.steer(s.assignmentId, { ...said, id: "x2" });
    const kept = (await s.coordinator.getAssignment(s.assignmentId))?.steering;
    expect(kept).toHaveLength(101);
    expect(kept?.at(-1)).toEqual(
      expect.objectContaining({
        queued: true,
        author: "later messages",
        folded: ["x1", "x2"],
        body: expect.stringContaining(
          "sam: use the helper\n\nsam: use the helper",
        ),
      }),
    );
  });

  it("takes nothing once the run has finished", async () => {
    const s = await started(true);
    await s.coordinator.requestCancel(s.assignmentId);
    await s.coordinator.reportResult(
      s.worker,
      s.assignmentId,
      noChanges(s.lease, s.worker),
    );
    expect(await s.coordinator.steer(s.assignmentId, said)).toBeUndefined();
  });
});

describe("chargeImages", () => {
  it("counts a run's pictures and refuses past its caps", async () => {
    const { coordinator, queueTask } = await setup();
    const { assignmentId } = await queueTask("d-charge");
    const run = (await coordinator.getAssignment(assignmentId))!;
    const caps = { count: 3, bytes: 1000 };

    expect(
      await coordinator.chargeImages(
        run,
        { count: 2, bytes: 0, costUsd: 0.08 },
        caps,
      ),
    ).toBe(true);
    // Two more would pass the count cap of 3.
    expect(
      await coordinator.chargeImages(
        run,
        { count: 2, bytes: 0, costUsd: 0.08 },
        caps,
      ),
    ).toBe(false);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 1000, costUsd: 0.04 },
        caps,
      ),
    ).toBe(true);
    // At the count cap, and at the size cap.
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 0, costUsd: 0.04 },
        caps,
      ),
    ).toBe(false);
    const after = (await coordinator.getAssignment(assignmentId))!;
    expect(after.imageCount).toBe(3);
    expect(after.imageBytes).toBe(1000);
    expect(after.imageCostUsd).toBeCloseTo(0.12, 4);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 0, bytes: 5, costUsd: 0 },
        caps,
      ),
    ).toBe(false);
  });

  it("rejects a first call that exceeds count or bytes caps", async () => {
    const { coordinator, queueTask } = await setup();
    const { assignmentId } = await queueTask("d-charge-first");
    const run = (await coordinator.getAssignment(assignmentId))!;
    const caps = { count: 3, bytes: 1000 };

    expect(
      await coordinator.chargeImages(
        run,
        { count: 4, bytes: 0, costUsd: 0.16 },
        caps,
      ),
    ).toBe(false);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 1001, costUsd: 0.04 },
        caps,
      ),
    ).toBe(false);

    const after = (await coordinator.getAssignment(assignmentId))!;
    expect(after.imageCount).toBeUndefined();
    expect(after.imageBytes).toBeUndefined();
    expect(after.imageCostUsd).toBeUndefined();
  });

  it("enforces cumulative byte caps across multiple charges", async () => {
    const { coordinator, queueTask } = await setup();
    const { assignmentId } = await queueTask("d-charge-bytes");
    const run = (await coordinator.getAssignment(assignmentId))!;
    const caps = { count: 5, bytes: 1000 };

    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 600, costUsd: 0.04 },
        caps,
      ),
    ).toBe(true);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 500, costUsd: 0.04 },
        caps,
      ),
    ).toBe(false);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 400, costUsd: 0.04 },
        caps,
      ),
    ).toBe(true);
    expect(
      await coordinator.chargeImages(
        run,
        { count: 1, bytes: 1, costUsd: 0.04 },
        caps,
      ),
    ).toBe(false);

    const after = (await coordinator.getAssignment(assignmentId))!;
    expect(after.imageCount).toBe(2);
    expect(after.imageBytes).toBe(1000);
    expect(after.imageCostUsd).toBeCloseTo(0.08, 4);
  });
});

describe("plan approval", () => {
  const planned = { instructions: `Do it.\n\n${PLAN_MARKER}\nPlan first.` };

  it("resumes the saved session with an approval, or asks again on feedback", async () => {
    const { coordinator, queueTask } = await setup();
    const asked = await queueTask("d-plan", planned);
    await coordinator.requestCancel(asked.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: asked.assignmentId,
      question: "Edit a.ts",
      hasSession: true,
      sessionId: "s1",
    });

    // Feedback: the same plan instructions stay, and the agent is told to revise.
    expect(await coordinator.answer(asked.taskId, "cover retries too")).toBe(
      "resumed",
    );
    const revised = await coordinator.getAssignment(
      (await coordinator.getTask(asked.taskId))!.assignmentIds.at(-1)!,
    );
    expect(revised?.instructions).toContain(PLAN_MARKER);
    expect(revised?.resume?.answer).toBe(
      planFeedbackPrompt("cover retries too"),
    );

    // It asks again; "approved" builds it from the same session.
    await coordinator.requestCancel(revised!.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: revised!.assignmentId,
      question: "Edit a.ts and retry.ts",
      hasSession: true,
      sessionId: "s1",
    });
    expect(await coordinator.answer(asked.taskId, "Approved.")).toBe("resumed");
    const build = await coordinator.getAssignment(
      (await coordinator.getTask(asked.taskId))!.assignmentIds.at(-1)!,
    );
    expect(build?.resume).toMatchObject({
      answer: APPROVED_PROMPT,
      sessionId: "s1",
      hasSession: true,
    });
    expect(planPending(build!)).toBe(false);
  });

  it("builds the design option a person picks, and revises on other replies", async () => {
    const { coordinator, queueTask } = await setup();
    const asked = await queueTask("d-design", {
      instructions: `Make a page.\n\n${DESIGN_OPTIONS_INSTRUCTIONS}`,
    });
    await coordinator.requestCancel(asked.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: asked.assignmentId,
      question: "Option A ... Option B ...",
      hasSession: true,
      sessionId: "s1",
    });
    expect(await coordinator.answer(asked.taskId, "make A warmer")).toBe(
      "resumed",
    );
    const revised = await coordinator.getAssignment(
      (await coordinator.getTask(asked.taskId))!.assignmentIds.at(-1)!,
    );
    expect(revised?.resume?.answer).toBe(planFeedbackPrompt("make A warmer"));
    expect(planPending(revised!)).toBe(true);

    await coordinator.requestCancel(revised!.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: revised!.assignmentId,
      question: "Option A (warmer) ... Option B ...",
      hasSession: true,
      sessionId: "s1",
    });
    expect(await coordinator.answer(asked.taskId, "Option B")).toBe("resumed");
    const build = await coordinator.getAssignment(
      (await coordinator.getTask(asked.taskId))!.assignmentIds.at(-1)!,
    );
    expect(build?.resume?.answer).toContain("Build option B");
    expect(planPending(build!)).toBe(false);
  });

  it("answers a plain question as written", async () => {
    const { coordinator, queueTask } = await setup();
    const asked = await queueTask("d-plain");
    await coordinator.requestCancel(asked.assignmentId);
    await coordinator.setTaskWaiting(asked.taskId, {
      assignmentId: asked.assignmentId,
      question: "Which page?",
      hasSession: false,
    });
    await coordinator.answer(asked.taskId, "approved");
    const next = await coordinator.getAssignment(
      (await coordinator.getTask(asked.taskId))!.assignmentIds.at(-1)!,
    );
    expect(next?.resume?.answer).toBe("approved");
  });
});

const enableUploads = (artifacts: ArtifactStore, body: string) => {
  artifacts.presign = async (key, method) => ({
    ref: await artifacts.put(key, Buffer.from(body)),
    url: `https://storage.example/${method}/${key}`,
  });
};

describe("bodies too big for the API", () => {
  it("go through storage, for the worker that ran the assignment", async () => {
    const { artifacts, coordinator, enrollWorker, queueTask } = await setup();

    // A local coordinator's store can't hand out links: everything inline.
    const { assignmentId } = await queueTask("d-big");
    const worker = await enrollWorker();
    await coordinator.claim(worker, claimAll);
    await expect(
      coordinator.uploadSlot(worker, assignmentId),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await coordinator.stageDownload(assignmentId, { a: 1 })).toEqual({
      a: 1,
    });

    // With one that can: a slot under this assignment, and big responses
    // left in storage.
    enableUploads(artifacts, "{}");
    const slot = await coordinator.uploadSlot(worker, assignmentId);
    expect(slot.ref).toContain(`uploads/${assignmentId}/`);
    expect(await coordinator.readUpload(assignmentId, slot.ref)).toBe("{}");
    await expect(
      coordinator.readUpload("asg_other", slot.ref),
    ).rejects.toMatchObject({ code: "bad_request" });
    const other = await enrollWorker("other");
    await expect(
      coordinator.uploadSlot(other, assignmentId),
    ).rejects.toMatchObject({ code: "not_found" });
    const staged = StagedDownload.parse(
      await coordinator.stageDownload(assignmentId, {
        big: "x".repeat(MAX_DIRECT_BYTES + 1),
      }),
    );
    expect(staged.$download).toContain(`GET/downloads/${assignmentId}/`);
  });

  it("rejects superseded historical workers from reading a later worker's upload", async () => {
    const { artifacts, coordinator, enrollWorker, queueTask, advance } =
      await setup();

    const { assignmentId } = await queueTask("d-big-stale");
    const workerA = await enrollWorker("worker-a");
    const workerB = await enrollWorker("worker-b");

    await coordinator.claim(workerA, claimAll);
    advance(LEASE_MS + 1);
    await coordinator.expireLeases();

    await coordinator.claim(workerB, claimAll);
    enableUploads(artifacts, '{"secret":true}');
    const slot = await coordinator.uploadSlot(workerB, assignmentId);
    const getSpy = spyOn(artifacts, "get");

    try {
      await expect(
        coordinator.readUpload(assignmentId, slot.ref, workerA),
      ).rejects.toMatchObject({ code: "stale_owner" });
      expect(getSpy).not.toHaveBeenCalled();
      expect(
        await coordinator.readUpload(assignmentId, slot.ref, workerB),
      ).toBe('{"secret":true}');
    } finally {
      getSpy.mockRestore();
    }
  });
});

describe("ownership", () => {
  it("requeues a claim that expired before starting and fences the old owner", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");
    const claim = await coordinator.claim(a, claimAll);

    advance(LEASE_MS + 1);
    expect(await coordinator.expireLeases()).toBe(1);
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "queued",
    );

    await expect(
      coordinator.start(a, assignmentId, leaseOf(claim)),
    ).rejects.toMatchObject({ code: "stale_owner", state: "queued" });

    const second = await coordinator.claim(b, claimAll);
    expect(second.lease!.generation).toBe(claim.lease!.generation + 2);
    expect(
      await coordinator.reconcile(a, assignmentId, {
        attemptId: claim.lease!.attemptId,
      }),
    ).toEqual({ decision: "superseded", state: "claimed" });
  });

  it("holds started work for reconciliation instead of failing it", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));

    advance(LEASE_MS + 1);
    await coordinator.expireLeases();
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "reconciliation_required",
    );

    await expect(
      coordinator.heartbeat(worker, assignmentId, leaseOf(claim)),
    ).rejects.toMatchObject({ code: "stale_owner" });
    await expect(
      coordinator.reportResult(
        worker,
        assignmentId,
        noChanges(leaseOf(claim), worker),
      ),
    ).rejects.toMatchObject({ code: "stale_owner" });

    const {
      attemptId: _a,
      generation: _g,
      ...finished
    } = noChanges(leaseOf(claim), worker);
    expect(
      await coordinator.reconcile(worker, assignmentId, {
        attemptId: claim.lease!.attemptId,
        result: finished,
      }),
    ).toEqual({ decision: "accepted", state: "succeeded" });
  });

  it("requeues unfinished work when the worker reconciles without a result", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));
    advance(LEASE_MS + 1);
    await coordinator.expireLeases();

    expect(
      await coordinator.reconcile(worker, assignmentId, {
        attemptId: claim.lease!.attemptId,
      }),
    ).toEqual({ decision: "requeued", state: "queued" });
    const next = await coordinator.claim(worker, claimAll);
    expect(next.assignment?.assignmentId).toBe(assignmentId);
  });

  it("stops retrying work whose machine keeps dying, and says why", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const lose = async () => {
      const claim = await coordinator.claim(worker, claimAll);
      expect(claim.assignment?.assignmentId).toBe(assignmentId);
      await coordinator.start(worker, assignmentId, leaseOf(claim));
      advance(LEASE_MS + 1);
      await coordinator.expireLeases();
      return coordinator.reconcile(worker, assignmentId, {
        attemptId: claim.lease!.attemptId,
      });
    };

    for (let lost = 1; lost < MAX_LOST_ATTEMPTS; lost++) {
      expect(await lose()).toEqual({ decision: "requeued", state: "queued" });
      const assignment = await coordinator.getAssignment(assignmentId);
      expect(assignment?.lostAttempts).toBe(lost);
      expect(assignment?.reason).toContain(
        `${lost} of ${MAX_LOST_ATTEMPTS} tries`,
      );
    }
    expect(await lose()).toEqual({ decision: "accepted", state: "failed" });
    expect((await coordinator.claim(worker, claimAll)).assignment).toBeFalsy();
  });

  it("doesn't count a shutdown handback as a lost run", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    for (let i = 0; i < MAX_LOST_ATTEMPTS + 1; i++) {
      const claim = await coordinator.claim(worker, claimAll);
      await coordinator.start(worker, assignmentId, leaseOf(claim));
      expect(
        await coordinator.reconcile(worker, assignmentId, {
          attemptId: claim.lease!.attemptId,
          handback: "shutdown",
        }),
      ).toEqual({ decision: "requeued", state: "queued" });
    }
    expect(
      (await coordinator.getAssignment(assignmentId))?.lostAttempts,
    ).toBeUndefined();
  });

  it("lets an operator reassign work whose worker never returns", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));
    await expect(coordinator.requeue(assignmentId)).rejects.toMatchObject({
      code: "conflict",
    });
    advance(LEASE_MS + 1);
    await coordinator.expireLeases();
    await coordinator.requeue(assignmentId);
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "queued",
    );
  });

  it("keeps a heartbeating worker's lease alive", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));
    for (let i = 0; i < 3; i++) {
      advance(LEASE_MS / 2);
      await coordinator.heartbeat(worker, assignmentId, leaseOf(claim));
      expect(await coordinator.expireLeases()).toBe(0);
    }
  });

  it("clears stale per-attempt control flags on partial-reconcile handback", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { taskId, assignmentId } = await queueTask("d-stale-handback");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");
    const claim = await coordinator.claim(a, claimAll);
    await coordinator.start(a, assignmentId, {
      ...leaseOf(claim),
      steering: true,
    });
    await coordinator.wait(a, assignmentId, {
      ...leaseOf(claim),
      question: "Which target?",
    });
    await coordinator.answer(taskId, "staging", "kay");
    const [outbox] = await coordinator.pendingOutbox();
    await coordinator.guard.allowOutbound(outbox, "fp-handback");

    expect(
      await coordinator.reconcile(a, assignmentId, {
        attemptId: claim.lease!.attemptId,
        handback: "shutdown",
      }),
    ).toEqual({ decision: "requeued", state: "queued" });

    expectStaleFlagsCleared(await coordinator.getAssignment(assignmentId));

    const next = await coordinator.claim(b, claimAll);
    expect(next.assignment).toMatchObject({ assignmentId });
    await coordinator.start(b, assignmentId, leaseOf(next));
    const beat = await coordinator.heartbeat(b, assignmentId, leaseOf(next));
    expect(beat.cancelRequested).toBe(false);
    expect(beat.denied).toBeUndefined();
    expect(beat.answer).toBeUndefined();
    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      steerable: false,
    });
  });

  it("clears stale per-attempt control flags on operator requeue", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { taskId, assignmentId } = await queueTask("d-stale-requeue");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");
    const claim = await coordinator.claim(a, claimAll);
    await coordinator.start(a, assignmentId, {
      ...leaseOf(claim),
      steering: true,
    });
    await coordinator.wait(a, assignmentId, {
      ...leaseOf(claim),
      question: "Need decision?",
    });
    await coordinator.answer(taskId, "yes", "kay");
    await coordinator.guard.denyRun(assignmentId, guardDenialFixture);
    const [outbox] = await coordinator.pendingOutbox();
    await coordinator.guard.allowOutbound(outbox, "fp-requeue");
    await coordinator.requestCancel(assignmentId);

    advance(LEASE_MS + 1);
    await coordinator.expireLeases();
    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      state: "reconciliation_required",
    });

    await coordinator.requeue(assignmentId);
    const requeued = await coordinator.getAssignment(assignmentId);
    expect(requeued).toMatchObject({ state: "queued" });
    expectStaleFlagsCleared(requeued);

    const next = await coordinator.claim(b, claimAll);
    await coordinator.start(b, assignmentId, leaseOf(next));
    const beat = await coordinator.heartbeat(b, assignmentId, leaseOf(next));
    expect(beat.cancelRequested).toBe(false);
    expect(beat.denied).toBeUndefined();
    expect(beat.answer).toBeUndefined();
  });

  it("clears stale per-attempt control flags on Sr Engineer takeover", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    await coordinator.pools.put(
      "kado-pool",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 0,
        localHeadStartMs: 60_000,
      }),
    );
    await coordinator.pools.assignOwner("acme", "kado-pool");
    const jrBase = await enrollWorker("jr");
    await coordinator.joinPool(jrBase.workerId, "kado-pool", {
      levels: ["small"],
      local: true,
    });
    const jr = (await coordinator.getWorker(jrBase.workerId))!;
    const sr = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("kado-pool", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );

    const { taskId, assignmentId } = await queueTask("d-stale-takeover", {
      repository: "acme/web",
      tier: "small",
    });
    const claim = await coordinator.claim(jr, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: false,
      localModel: { available: true, agent: "opencode", model: "qwen3.8:27b" },
      container: { available: true, runtime: "docker", version: "27.3.1" },
    });
    expect(claim.assignment).toMatchObject({ assignmentId });

    await coordinator.start(jr, assignmentId, {
      ...leaseOf(claim),
      steering: true,
    });
    await coordinator.wait(jr, assignmentId, {
      ...leaseOf(claim),
      question: "Which API?",
    });
    await coordinator.answer(taskId, "v2", "kay");
    await coordinator.guard.denyRun(assignmentId, guardDenialFixture);
    const [outbox] = await coordinator.pendingOutbox();
    await coordinator.guard.allowOutbound(outbox, "fp-takeover");
    await coordinator.requestCancel(assignmentId);

    const res = await coordinator.reportResult(jr, assignmentId, {
      ...leaseOf(claim),
      outcome: { kind: "agent_failed", summary: "ran out of context" },
      provenance: {
        agent: "opencode",
        workerId: jr.workerId,
        workerVersion: "0.1.0",
        role: "jr-engineer",
        model: "qwen3.8:27b",
      },
    });
    expect(res.state).toBe("failed");

    const finished = await coordinator.getAssignment(assignmentId);
    expect(finished?.state).toBe("failed");
    expect(finished?.seniorOnly).toBeUndefined();

    const srClaim = await coordinator.claim(sr, {
      capabilities: [],
      profiles: [{ id: "claude", agent: "claude", capabilities: ["coding"] }],
      repositories: [],
      anyRepository: true,
    });
    expect(srClaim.assignment).toBeNull();
  });

  it("clears stale per-attempt control flags on ordinary Jr failure takeover without stops", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    await coordinator.pools.put(
      "kado-pool",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 0,
        localHeadStartMs: 60_000,
      }),
    );
    await coordinator.pools.assignOwner("acme", "kado-pool");
    const jrBase = await enrollWorker("jr");
    await coordinator.joinPool(jrBase.workerId, "kado-pool", {
      levels: ["small"],
      local: true,
    });
    const jr = (await coordinator.getWorker(jrBase.workerId))!;
    const sr = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("kado-pool", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );
    const { taskId, assignmentId } = await queueTask("d-takeover-ordinary", {
      repository: "acme/web",
      tier: "small",
    });
    const claim = await coordinator.claim(jr, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: false,
      localModel: { available: true, agent: "opencode", model: "qwen3.8:27b" },
      container: { available: true, runtime: "docker", version: "27.3.1" },
    });
    await coordinator.start(jr, assignmentId, {
      ...leaseOf(claim),
      steering: true,
    });
    await coordinator.wait(jr, assignmentId, {
      ...leaseOf(claim),
      question: "Which API?",
    });
    await coordinator.answer(taskId, "v2", "kay");
    const [outbox] = await coordinator.pendingOutbox();
    await coordinator.guard.allowOutbound(outbox, "fp-takeover");

    const res = await coordinator.reportResult(jr, assignmentId, {
      ...leaseOf(claim),
      outcome: { kind: "agent_failed", summary: "ran out of context" },
      provenance: {
        agent: "opencode",
        workerId: jr.workerId,
        workerVersion: "0.1.0",
        role: "jr-engineer",
        model: "qwen3.8:27b",
      },
    });
    expect(res.state).toBe("queued");

    const queued = await coordinator.getAssignment(assignmentId);
    expect(queued).toMatchObject({ seniorOnly: true });
    expectStaleFlagsCleared(queued);

    const srClaim = await coordinator.claim(sr, {
      capabilities: [],
      profiles: [{ id: "claude", agent: "claude", capabilities: ["coding"] }],
      repositories: [],
      anyRepository: true,
    });
    expect(srClaim.assignment).toMatchObject({ assignmentId });
    await coordinator.start(sr, assignmentId, leaseOf(srClaim));
    const beat = await coordinator.heartbeat(
      sr,
      assignmentId,
      leaseOf(srClaim),
    );
    expect(beat.cancelRequested).toBe(false);
    expect(beat.denied).toBeUndefined();
    expect(beat.answer).toBeUndefined();
  });

  it("recovers cleanly when a stop arrives mid-flight during Jr takeover", async () => {
    const { client, coordinator, enrollWorker, queueTask } = await setup();
    await coordinator.pools.put(
      "kado-pool",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 0,
        localHeadStartMs: 60_000,
      }),
    );
    await coordinator.pools.assignOwner("acme", "kado-pool");
    const jrBase = await enrollWorker("jr");
    await coordinator.joinPool(jrBase.workerId, "kado-pool", {
      levels: ["small"],
      local: true,
    });
    const jr = (await coordinator.getWorker(jrBase.workerId))!;
    const sr = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("kado-pool", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );
    const { assignmentId } = await queueTask("d-takeover-midflight-stop", {
      repository: "acme/web",
      tier: "small",
    });
    const claim = await coordinator.claim(jr, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: false,
      localModel: { available: true, agent: "opencode", model: "qwen3.8:27b" },
      container: { available: true, runtime: "docker", version: "27.3.1" },
    });
    await coordinator.start(jr, assignmentId, leaseOf(claim));

    let injected = false;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        if (
          !injected &&
          (context.commandName === "TransactWriteCommand" ||
            context.commandName === "TransactWriteItemsCommand") &&
          JSON.stringify(args.input).includes("a Sr Engineer is taking over")
        ) {
          injected = true;
          await coordinator.requestCancel(assignmentId);
        }

        return next(args);
      },
      { step: "initialize", name: "inject-midflight-stop" },
    );

    const res = await coordinator.reportResult(jr, assignmentId, {
      ...leaseOf(claim),
      outcome: { kind: "agent_failed", summary: "stopped mid-run" },
      provenance: {
        agent: "opencode",
        workerId: jr.workerId,
        workerVersion: "0.1.0",
        role: "jr-engineer",
        model: "qwen3.8:27b",
      },
    });
    expect(injected).toBe(true);
    expect(res.state).toBe("failed");

    const srClaim = await coordinator.claim(sr, {
      capabilities: [],
      profiles: [{ id: "claude", agent: "claude", capabilities: ["coding"] }],
      repositories: [],
      anyRepository: true,
    });
    expect(srClaim.assignment).toBeNull();
  });

  it("rejects mid-flight guardDenied on changes outcome with forbidden and uploads takeover artifacts once", async () => {
    const { artifacts, client, coordinator, enrollWorker, queueTask } =
      await setup();

    await coordinator.pools.put(
      "kado-pool",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 0,
        localHeadStartMs: 60_000,
      }),
    );
    await coordinator.pools.assignOwner("acme", "kado-pool");
    const jrBase = await enrollWorker("jr");
    await coordinator.joinPool(jrBase.workerId, "kado-pool", {
      levels: ["small"],
      local: true,
    });
    const jr = (await coordinator.getWorker(jrBase.workerId))!;

    // Case 1: mid-flight guardDenied on a "changes" outcome throws forbidden (403).
    const { assignmentId: blockedId } = await queueTask("d-midflight-guard", {
      repository: "acme/web",
      tier: "small",
    });
    const claim1 = await coordinator.claim(jr, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: false,
      localModel: { available: true, agent: "opencode", model: "qwen3.8:27b" },
      container: { available: true, runtime: "docker", version: "27.3.1" },
    });
    await coordinator.start(jr, blockedId, leaseOf(claim1));

    let injectedGuard = false;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        if (
          !injectedGuard &&
          (context.commandName === "TransactWriteCommand" ||
            context.commandName === "TransactWriteItemsCommand") &&
          JSON.stringify(args.input).includes(blockedId)
        ) {
          injectedGuard = true;
          await coordinator.guard.denyRun(blockedId, guardDenialFixture);
        }

        return next(args);
      },
      { step: "initialize", name: "inject-midflight-guard" },
    );

    await expect(
      coordinator.reportResult(jr, blockedId, {
        ...leaseOf(claim1),
        outcome: { kind: "changes", summary: "done" },
        provenance: {
          agent: "opencode",
          workerId: jr.workerId,
          workerVersion: "0.1.0",
          role: "jr-engineer",
          model: "qwen3.8:27b",
        },
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(injectedGuard).toBe(true);

    // Case 2: takeover retry after mid-flight stop uploads commits once.
    const { assignmentId: retryId } = await queueTask("d-takeover-single-put", {
      repository: "acme/web",
      tier: "small",
    });
    const claim2 = await coordinator.claim(jr, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: false,
      localModel: { available: true, agent: "opencode", model: "qwen3.8:27b" },
      container: { available: true, runtime: "docker", version: "27.3.1" },
    });
    await coordinator.start(jr, retryId, leaseOf(claim2));

    const putSpy = spyOn(artifacts, "put");
    let injectedCancel = false;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        if (
          !injectedCancel &&
          (context.commandName === "TransactWriteCommand" ||
            context.commandName === "TransactWriteItemsCommand") &&
          JSON.stringify(args.input).includes(retryId)
        ) {
          injectedCancel = true;
          await coordinator.requestCancel(retryId);
        }

        return next(args);
      },
      { step: "initialize", name: "inject-midflight-cancel-put" },
    );

    try {
      const res = await coordinator.reportResult(jr, retryId, {
        ...leaseOf(claim2),
        outcome: { kind: "agent_failed", summary: "stopped mid-run" },
        commits: {
          branch: "fix/branch",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          bundleBase64: Buffer.from("bundle").toString("base64"),
          message: "fix",
          files: [
            {
              path: "a.txt",
              mode: "100644",
              contentBase64: Buffer.from("x").toString("base64"),
            },
          ],
        },
        provenance: {
          agent: "opencode",
          workerId: jr.workerId,
          workerVersion: "0.1.0",
          role: "jr-engineer",
          model: "qwen3.8:27b",
        },
      });
      expect(injectedCancel).toBe(true);
      expect(res.state).toBe("failed");
      expect(putSpy).toHaveBeenCalledTimes(2);
    } finally {
      putSpy.mockRestore();
    }
  });

  it("clears stale per-attempt control flags when a claimed lease expires", async () => {
    const { client, tableName, coordinator, enrollWorker, queueTask, advance } =
      await setup();
    const { assignmentId } = await queueTask("d-stale-expiry");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");
    await coordinator.claim(a, claimAll);

    await coordinator.guard.denyRun(assignmentId, guardDenialFixture);
    const [outbox] = await coordinator.pendingOutbox();
    await coordinator.guard.allowOutbound(outbox, "fp-expiry");
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: tableKey.assignment(assignmentId),
        UpdateExpression:
          "SET question = :q, answer = :a, answeredBy = :by, steerable = :s",
        ExpressionAttributeValues: {
          ":q": "stale?",
          ":a": "stale-answer",
          ":by": "kay",
          ":s": true,
        },
      }),
    );

    advance(LEASE_MS + 1);
    expect(await coordinator.expireLeases()).toBe(1);

    const expired = await coordinator.getAssignment(assignmentId);
    expect(expired).toMatchObject({ state: "queued" });
    expectStaleFlagsCleared(expired);

    const next = await coordinator.claim(b, claimAll);
    expect(next.assignment).toMatchObject({ assignmentId });
    await coordinator.start(b, assignmentId, leaseOf(next));
    const beat = await coordinator.heartbeat(b, assignmentId, leaseOf(next));
    expect(beat.cancelRequested).toBe(false);
    expect(beat.denied).toBeUndefined();
    expect(beat.answer).toBeUndefined();
  });
});

describe("results", () => {
  it("records a result once and treats a retried upload as a duplicate", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));

    const result = noChanges(leaseOf(claim), worker);
    expect(
      await coordinator.reportResult(worker, assignmentId, result),
    ).toEqual({
      state: "succeeded",
      duplicate: false,
    });
    expect(
      await coordinator.reportResult(worker, assignmentId, result),
    ).toEqual({
      state: "succeeded",
      duplicate: true,
    });
  });

  it("fails changes the agent did not finish and stores the bundle", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));

    const response = await coordinator.reportResult(worker, assignmentId, {
      ...leaseOf(claim),
      outcome: {
        kind: "agent_failed",
        summary: "edited",
      },
      commits: {
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        branch: "kado/x",
        bundleBase64: Buffer.from("bundle").toString("base64"),
        message: "edit",
        files: [{ path: "a.txt", mode: "100644", contentBase64: "YQ==" }],
      },
      provenance: {
        agent: "fake",
        workerId: worker.workerId,
        workerVersion: "0.1.0",
      },
    });
    expect(response.state).toBe("failed");
    const { attempts } = await coordinator.describeAssignment(assignmentId);
    expect(attempts[0]).toMatchObject({ headSha: "b".repeat(40) });
  });

  it("records commits without a branch or bundle", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));

    const response = await coordinator.reportResult(worker, assignmentId, {
      ...leaseOf(claim),
      outcome: { kind: "changes", summary: "done" },
      commits: {
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        message: "edit",
        files: [{ path: "a.txt", mode: "100644", contentBase64: "YQ==" }],
      },
      provenance: {
        agent: "fake",
        workerId: worker.workerId,
        workerVersion: "0.1.0",
      },
    });

    expect(response).toEqual({ state: "succeeded", duplicate: false });
    const { attempts } = await coordinator.describeAssignment(assignmentId);
    expect(attempts[0]).toMatchObject({
      headSha: "b".repeat(40),
      branch: null,
      commitsRef: null,
      changesRef: expect.any(String),
    });
  });

  it("deduplicates events by id", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    const event = { eventId: "e1", type: "agent.started", at: "t", data: {} };
    const request = { ...leaseOf(claim), events: [event] };
    expect(
      await coordinator.appendEvents(worker, assignmentId, request),
    ).toEqual({
      accepted: 1,
      duplicates: 0,
    });
    expect(
      await coordinator.appendEvents(worker, assignmentId, request),
    ).toEqual({
      accepted: 0,
      duplicates: 1,
    });
  });
});

describe("cancellation", () => {
  it("cancels queued work at once and asks running work to stop", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const queued = await queueTask("q");
    expect(await coordinator.requestCancel(queued.assignmentId)).toBe(
      "canceled",
    );

    const running = await queueTask("r");
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, running.assignmentId, leaseOf(claim));
    expect(await coordinator.requestCancel(running.assignmentId)).toBe(
      "running",
    );
    const beat = await coordinator.heartbeat(
      worker,
      running.assignmentId,
      leaseOf(claim),
    );
    expect(beat.cancelRequested).toBe(true);
  });

  it("finalizes as canceled with outbox event when a claimed lease expires with cancelRequested", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask("d-cancel-expiry");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");
    await coordinator.claim(a, claimAll);

    expect(await coordinator.requestCancel(assignmentId)).toBe("claimed");

    advance(LEASE_MS + 1);
    expect(await coordinator.expireLeases()).toBe(1);

    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      state: "canceled",
      reason: "canceled",
    });

    const outbox = await coordinator.pendingOutbox();
    const canceledEvents = outbox.filter(
      (r) => r.assignmentId === assignmentId && r.state === "canceled",
    );
    expect(canceledEvents).toHaveLength(1);
    expect(canceledEvents[0]).toMatchObject({ reason: "canceled" });

    expect((await coordinator.claim(b, claimAll)).assignment).toBeNull();
  });

  it("finalizes as canceled with outbox event on direct handback when cancelRequested is true", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask("d-cancel-handback-direct");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");

    const claim = await coordinator.claim(a, claimAll);
    await coordinator.start(a, assignmentId, leaseOf(claim));
    expect(await coordinator.requestCancel(assignmentId)).toBe("running");

    expect(
      await coordinator.reconcile(a, assignmentId, {
        attemptId: claim.lease!.attemptId,
        handback: "shutdown",
      }),
    ).toEqual({ decision: "accepted", state: "canceled" });

    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      state: "canceled",
      reason: "canceled",
    });

    const outbox = await coordinator.pendingOutbox();
    expect(
      outbox.filter(
        (r) =>
          r.assignmentId === assignmentId &&
          r.state === "canceled" &&
          r.reason === "canceled",
      ),
    ).toHaveLength(1);

    expect((await coordinator.claim(b, claimAll)).assignment).toBeNull();
  });

  it("finalizes as canceled with outbox event on post-expiry handback when cancelRequested is true", async () => {
    const { coordinator, enrollWorker, queueTask, advance } = await setup();
    const { assignmentId } = await queueTask("d-cancel-handback-expiry");
    const a = await enrollWorker("a");
    const b = await enrollWorker("b");

    const claim = await coordinator.claim(a, claimAll);
    await coordinator.start(a, assignmentId, leaseOf(claim));
    expect(await coordinator.requestCancel(assignmentId)).toBe("running");

    advance(LEASE_MS + 1);
    expect(await coordinator.expireLeases()).toBe(1);
    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      state: "reconciliation_required",
    });

    expect(
      await coordinator.reconcile(a, assignmentId, {
        attemptId: claim.lease!.attemptId,
      }),
    ).toEqual({ decision: "accepted", state: "canceled" });

    expect(await coordinator.getAssignment(assignmentId)).toMatchObject({
      state: "canceled",
      reason: "canceled",
    });

    const outbox = await coordinator.pendingOutbox();
    expect(
      outbox.filter(
        (r) =>
          r.assignmentId === assignmentId &&
          r.state === "canceled" &&
          r.reason === "canceled",
      ),
    ).toHaveLength(1);

    expect((await coordinator.claim(b, claimAll)).assignment).toBeNull();
  });
});

describe("outbox", () => {
  it("records status changes with the transition and delivers each once", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const { assignmentId } = await queueTask();
    const worker = await enrollWorker();
    const claim = await coordinator.claim(worker, claimAll);
    await coordinator.start(worker, assignmentId, leaseOf(claim));
    await coordinator.reportResult(
      worker,
      assignmentId,
      noChanges(leaseOf(claim), worker),
    );

    const delivered: Array<OutboxRecord> = [];
    const dispatcher = new Dispatcher(coordinator, [
      { kind: "operator", deliver: async (r) => void delivered.push(r) },
    ]);
    const pending = await coordinator.pendingOutbox();
    expect(pending.map((r) => r.state).toSorted()).toEqual([
      "queued",
      "running",
      "succeeded",
    ]);

    expect((await dispatcher.dispatch(pending)).delivered).toBe(3);
    // A redelivered stream record is not marked twice.
    expect((await dispatcher.dispatch(pending)).delivered).toBe(0);
    expect(await coordinator.pendingOutbox()).toHaveLength(0);
  });

  it("keeps a failed delivery pending for the redrive", async () => {
    const { coordinator, queueTask } = await setup();
    await queueTask();
    const dispatcher = new Dispatcher(coordinator, [
      {
        kind: "operator",
        deliver: async () => {
          throw new Error("slack is down");
        },
      },
    ]);
    const result = await dispatcher.redrive(0);
    expect(result.failed).toHaveLength(1);
    expect(await coordinator.pendingOutbox()).toHaveLength(1);
  });

  it("parks a delivery that keeps failing or timing out, so it stops costing calls", async () => {
    const { coordinator, queueTask } = await setup();
    await queueTask();
    let tries = 0;
    const dispatcher = new Dispatcher(coordinator, [
      {
        kind: "operator",
        deliver: async () => {
          tries++;
          throw new Error("rate limited");
        },
      },
    ]);
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS - 1; i++) {
      expect((await dispatcher.redrive(0)).failed).toHaveLength(1);
    }
    // A try that timed out never reported, but still counts.
    const [record] = await coordinator.pendingOutbox();
    await coordinator.startDelivery(record.outboxId);

    const last = await dispatcher.redrive(0);
    expect(last.failed).toHaveLength(0);
    expect(tries).toBe(MAX_DELIVERY_ATTEMPTS - 1);
    expect(await coordinator.pendingOutbox()).toHaveLength(0);
  });
});

const routerFor = (coordinator: Coordinator) =>
  new Router({ coordinator, adminToken: async () => "admin-secret" });

describe("router", () => {
  it("reads a worker's body from storage when it sent where it put it", async () => {
    const { artifacts, coordinator, queueTask } = await setup();

    const { code } = await coordinator.createGrant();
    const { token } = await coordinator.enroll({
      grant: code,
      machineName: "big",
      platform: "linux",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    const worker = await coordinator.authenticateWorker(token);
    const { assignmentId } = await queueTask("d-ref");
    const claim = await coordinator.claim(worker, claimAll);

    const lease = leaseOf(claim);
    const ref = await artifacts.put(
      `uploads/${assignmentId}/up_1.json`,
      Buffer.from(JSON.stringify({ ...lease })),
    );
    const response = await routerFor(coordinator).handle({
      method: "POST",
      path: `/v1/assignments/${assignmentId}/start`,
      headers: {
        authorization: `Bearer ${token}`,
        "Kado-Protocol-Version": String(PROTOCOL_VERSION),
      },
      body: JSON.stringify({ $upload: ref }),
    });
    expect(response.status).toBe(200);
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "running",
    );

    // Foreign worker cannot resolve $upload for another worker's assignment.
    const { code: otherCode } = await coordinator.createGrant();
    const { token: otherToken } = await coordinator.enroll({
      grant: otherCode,
      machineName: "other-laptop",
      platform: "linux",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    const getSpy = spyOn(artifacts, "get");

    try {
      const foreign = await routerFor(coordinator).handle({
        method: "POST",
        path: `/v1/assignments/${assignmentId}/start`,
        headers: {
          authorization: `Bearer ${otherToken}`,
          "Kado-Protocol-Version": String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({ $upload: ref }),
      });
      expect(foreign.status).toBe(409);
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
    }
  });

  it("answers health without auth", async () => {
    const { coordinator } = await setup();
    const response = await routerFor(coordinator).handle({
      method: "GET",
      path: "/v1/health",
      headers: {},
    });
    expect(response.status).toBe(200);
  });

  it("refuses incompatible protocol versions with a clear message", async () => {
    const { coordinator } = await setup();
    const response = await routerFor(coordinator).handle({
      method: "POST",
      path: "/v1/claim",
      headers: { "Kado-Protocol-Version": "99", authorization: "Bearer x" },
      body: "{}",
    });
    expect(response.status).toBe(426);
    expect(JSON.stringify(response.body)).toContain("upgrade the coordinator");
  });

  it("requires the operator token for admin routes", async () => {
    const { coordinator } = await setup();
    const router = routerFor(coordinator);
    const denied = await router.handle({
      method: "GET",
      path: "/v1/admin/workers",
      headers: { authorization: "Bearer wrong" },
    });
    expect(denied.status).toBe(401);
    const allowed = await router.handle({
      method: "GET",
      path: "/v1/admin/workers",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(allowed.status).toBe(200);
  });

  it("rejects malformed bodies", async () => {
    const { coordinator } = await setup();
    const response = await routerFor(coordinator).handle({
      method: "POST",
      path: "/v1/admin/tasks",
      headers: { authorization: "Bearer admin-secret" },
      body: JSON.stringify({ title: "" }),
    });
    expect(response.status).toBe(400);
  });

  it("reports unknown ingress sources as not found", async () => {
    const { coordinator } = await setup();
    const response = await routerFor(coordinator).handle({
      method: "POST",
      path: "/v1/ingress/github",
      headers: {},
      body: "{}",
    });
    expect(response.status).toBe(404);
  });
});

const makeVerifyChecks = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    name: `${prefix}-${i}`,
    command: "true",
    mode: "required" as const,
    runIn: "worker" as const,
  }));

describe("claim deduplication and fault safety", () => {
  it("fetches orgSettings at most once and repository at most once per claim", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const worker = await enrollWorker("dedup-laptop");
    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      qa: { origins: ["https://staging.example.com"], browserForBuilds: true },
    });
    await queueTask("d-dedup", { repository: "acme/app" });

    const orgSpy = spyOn(coordinator, "getOrgSettings");
    const repoSpy = spyOn(coordinator, "getRepository");
    try {
      const claim = await coordinator.claim(worker, {
        ...claimAll,
        capabilities: ["centralHooks"],
      });
      expect(claim.assignment?.agentLoop?.name).toBe("ooda-loop");
      expect(claim.assignment?.browser).toBe(true);
      expect(orgSpy).toHaveBeenCalledTimes(1);
      expect(repoSpy).toHaveBeenCalledTimes(1);
    } finally {
      orgSpy.mockRestore();
      repoSpy.mockRestore();
    }
  });

  it("refuses to claim before committing a lease if repository or loop resolution fails (S-07)", async () => {
    const { client, coordinator, enrollWorker, queueTask } = await setup();

    const worker = await enrollWorker("fault-laptop");
    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    const { assignmentId } = await queueTask("d-fault", {
      repository: "acme/app",
    });

    failClaimRead(
      client,
      tableKey.repository("acme/app"),
      "transient dynamodb read failure",
    );
    await expect(
      coordinator.claim(worker, {
        ...claimAll,
        capabilities: ["centralHooks"],
      }),
    ).rejects.toThrow("transient dynamodb read failure");
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "queued",
    );
  });

  it("requires centralHooks capability when assignment resolves an agentLoop or hook rules (S-07)", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const legacyWorker = await enrollWorker("legacy-laptop");
    const wave2Worker = await enrollWorker("wave2-laptop");

    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await queueTask("d-guarded", { repository: "acme/app" });

    // Pre-Wave-2 worker without centralHooks cannot claim guarded task.
    expect(
      (await coordinator.claim(legacyWorker, claimAll)).assignment,
    ).toBeNull();

    // Pre-Wave-2 worker can still claim unguarded org task.
    await queueTask("d-unguarded", { repository: "plain/app" });
    const unguardedClaim = await coordinator.claim(legacyWorker, claimAll);
    expect(unguardedClaim.assignment?.repository).toBe("plain/app");

    // Wave-2 worker with centralHooks claims the guarded task.
    const guardedClaim = await coordinator.claim(wave2Worker, {
      ...claimAll,
      capabilities: ["centralHooks"],
    });
    expect(guardedClaim.assignment?.repository).toBe("acme/app");
    expect(guardedClaim.assignment?.agentLoop?.name).toBe("ooda-loop");
  });

  it("scopes centralHooks check to picked.agent on multi-profile workers and re-picks capable profiles", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const multiWorker = await enrollWorker("multi-profile-laptop");

    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await coordinator.putOrgModels(
      "acme",
      [
        "models:",
        "  - name: ergo-first",
        "    size: medium",
        "    cost: paid",
        "    agent: opencode",
        "  - name: sonnet-second",
        "    size: medium",
        "    cost: paid",
        "    agent: claude",
        "settings:",
        "  defaults:",
        "    medium: ergo-first",
      ].join("\n"),
    );

    const multiProfileReq = {
      capabilities: [],
      profiles: [
        { id: "opencode", agent: "opencode", capabilities: ["coding"] },
        {
          id: "claude",
          agent: "claude",
          capabilities: ["coding", "centralHooks"],
        },
      ],
      repositories: [],
      anyRepository: true,
    };

    const pinned = await queueTask("d-ergo-pinned", {
      repository: "acme/app",
      agentProfile: "opencode",
    });

    // Multi-profile worker must not lease an opencode-pinned centralHooks task.
    expect(await coordinator.claim(multiWorker, multiProfileReq)).toMatchObject(
      { assignment: null },
    );
    expect(await coordinator.getAssignment(pinned.assignmentId)).toMatchObject({
      state: "queued",
    });

    // Unpinned task skips opencode (no centralHooks) and re-picks claude.
    const unpinned = await queueTask("d-unpinned-repick", {
      repository: "acme/app",
    });
    const repicked = await coordinator.claim(multiWorker, multiProfileReq);
    expect(repicked).toMatchObject({
      assignment: {
        taskId: unpinned.taskId,
        role: { agent: "claude", modelName: "sonnet-second" },
      },
    });
    expect(await coordinator.getAssignment(pinned.assignmentId)).toMatchObject({
      state: "queued",
    });
  });

  it("skips per-candidate loop/hook baseline drift in claim() without head-of-line blocking healthy tasks", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const worker = await enrollWorker("hol-laptop");
    const orgLoop = defaultOodaLoop();
    const orgVerifyCount = Math.floor(MAX_PHASE_CHECKS / 2) + 2;
    const repoOverflowCount = MAX_PHASE_CHECKS - orgVerifyCount + 2;

    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      defaultAgentLoop: {
        ...orgLoop,
        phases: orgLoop.phases.map((p) =>
          p.phase === "verify"
            ? { ...p, checks: makeVerifyChecks("org", orgVerifyCount) }
            : p,
        ),
      },
    });
    await coordinator.putRepository("acme/drifted", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      phaseOverrides: {
        verify: { addChecks: makeVerifyChecks("repo", repoOverflowCount) },
      },
    });
    await coordinator.putRepository("acme/healthy", {
      branch: "{type}/{slug}-{id}",
      notes: "",
    });

    const drifted = await queueTask("d-hol-drifted", {
      repository: "acme/drifted",
    });

    // Drifted repo #1 is skipped without throwing or leasing.
    expect(
      await coordinator.claim(worker, {
        ...claimAll,
        capabilities: ["centralHooks"],
      }),
    ).toMatchObject({ assignment: null });
    expect(await coordinator.getAssignment(drifted.assignmentId)).toMatchObject(
      {
        state: "queued",
      },
    );

    // Healthy repo #2 queued behind drifted repo #1 is still claimed cleanly.
    const healthy = await queueTask("d-hol-healthy", {
      repository: "acme/healthy",
    });
    expect(
      await coordinator.claim(worker, {
        ...claimAll,
        capabilities: ["centralHooks"],
      }),
    ).toMatchObject({
      assignment: {
        assignmentId: healthy.assignmentId,
        repository: "acme/healthy",
      },
    });
    expect(await coordinator.getAssignment(drifted.assignmentId)).toMatchObject(
      {
        state: "queued",
      },
    );
  });

  it("allows scripted non-known anyAgent profiles only when every advertised profile supports centralHooks", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const worker = await enrollWorker("scripted-any-agent");

    await coordinator.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    const task = await queueTask("d-fake-any-agent", {
      repository: "acme/app",
    });

    expect(
      await coordinator.claim(worker, {
        capabilities: [],
        profiles: [{ id: "fake", agent: "fake", capabilities: ["coding"] }],
        repositories: [],
        anyRepository: true,
      }),
    ).toMatchObject({ assignment: null });

    expect(
      await coordinator.claim(worker, {
        capabilities: [],
        profiles: [
          { id: "fake-old", agent: "fake-old", capabilities: ["coding"] },
          {
            id: "fake-new",
            agent: "fake-new",
            capabilities: ["coding", "centralHooks"],
          },
        ],
        repositories: [],
        anyRepository: true,
      }),
    ).toMatchObject({ assignment: null });

    expect(
      await coordinator.claim(worker, {
        capabilities: [],
        profiles: [
          {
            id: "fake",
            agent: "fake",
            capabilities: ["coding", "centralHooks"],
          },
        ],
        repositories: [],
        anyRepository: true,
      }),
    ).toMatchObject({
      assignment: {
        taskId: task.taskId,
        agentLoop: { name: "ooda-loop" },
      },
    });
  });
});

describe("saved sessions", () => {
  it("round-trips optional phaseId and cycle and handles omitted fields", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
    const worker = await enrollWorker("session-laptop");

    const withPhase = await queueTask("d-session-with-phase");
    const claim1 = await coordinator.claim(worker, claimAll);
    await coordinator.putSession(worker, withPhase.assignmentId, {
      ...leaseOf(claim1),
      agent: "claude",
      sessionId: "sess-1",
      files: [{ path: "s.jsonl", gzipBase64: "H4sI" }],
      phaseId: "implement",
      cycle: 2,
    });
    const withPhaseAssignment = await coordinator.getAssignment(
      withPhase.assignmentId,
    );
    assert(withPhaseAssignment, "expected withPhase assignment");

    expect(await coordinator.sessionOf(withPhaseAssignment)).toEqual({
      agent: "claude",
      sessionId: "sess-1",
      files: [{ path: "s.jsonl", gzipBase64: "H4sI" }],
      phaseId: "implement",
      cycle: 2,
    });

    await coordinator.start(worker, withPhase.assignmentId, leaseOf(claim1));
    await coordinator.reportResult(
      worker,
      withPhase.assignmentId,
      noChanges(leaseOf(claim1), worker),
    );
    await coordinator.setTaskWaiting(withPhase.taskId, {
      assignmentId: withPhase.assignmentId,
      question: "Continue?",
      hasSession: true,
      sessionId: "sess-1",
    });
    expect(await coordinator.answer(withPhase.taskId, "yes")).toBe("resumed");
    const resumed = await coordinator.claim(worker, claimAll);
    const resumedAssignmentId = resumed.assignment?.assignmentId;
    assert(resumedAssignmentId, "expected resumed assignment");

    expect(await coordinator.getSession(worker, resumedAssignmentId)).toEqual({
      agent: "claude",
      sessionId: "sess-1",
      files: [{ path: "s.jsonl", gzipBase64: "H4sI" }],
      phaseId: "implement",
      cycle: 2,
    });

    const legacy = await queueTask("d-session-legacy");
    const claimLegacy = await coordinator.claim(worker, claimAll);
    await coordinator.putSession(worker, legacy.assignmentId, {
      ...leaseOf(claimLegacy),
      agent: "codex",
      sessionId: "sess-legacy",
      files: [{ path: "rollout.jsonl", gzipBase64: "H4sI" }],
    });
    const legacyAssignment = await coordinator.getAssignment(
      legacy.assignmentId,
    );
    assert(legacyAssignment, "expected legacy assignment");

    expect(await coordinator.sessionOf(legacyAssignment)).toEqual({
      agent: "codex",
      sessionId: "sess-legacy",
      files: [{ path: "rollout.jsonl", gzipBase64: "H4sI" }],
    });
  });
});

describe("claim queue pagination and conversation slots", () => {
  it("claims a queued converse item past 25 mismatched code items when only conversation slots are free", async () => {
    const { coordinator, queueTask, advance } = await setup();
    await coordinator.pools.put(
      "acme",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 1,
      }),
    );
    await coordinator.pools.assignOwner("acme", "acme");

    const w1 = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("acme", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );
    const w2 = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("acme", 2, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );

    await queueTask("held-code", {
      repository: "acme/app",
      title: "held-code",
    });
    expect((await coordinator.claim(w1, claimAll)).assignment?.title).toBe(
      "held-code",
    );

    advance(1);
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        queueTask(`mismatch-${i}`, {
          repository: "acme/app",
          title: `mismatch-${i}`,
          requiredCapabilities: ["gpu"],
        }),
      ),
    );

    advance(1);
    await queueTask("chat-after-25", {
      repository: "acme/_conversation",
      title: "chat-after-25",
      kind: "converse",
    });

    const claimed = await coordinator.claim(w2, claimAll);
    expect(claimed.assignment).toMatchObject({
      kind: "converse",
      title: "chat-after-25",
    });
  });

  it("claims a queued converse item past 25 mismatched code items when all slots are free", async () => {
    const { coordinator, queueTask, advance } = await setup();
    await coordinator.pools.put(
      "acme",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 1,
      }),
    );
    await coordinator.pools.assignOwner("acme", "acme");

    const worker = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("acme", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );

    await Promise.all(
      Array.from({ length: 26 }, (_, i) =>
        queueTask(`open-mismatch-${i}`, {
          repository: "acme/app",
          title: `open-mismatch-${i}`,
          requiredCapabilities: ["gpu"],
        }),
      ),
    );

    advance(1);
    await queueTask("chat-open-slots", {
      repository: "acme/_conversation",
      title: "chat-open-slots",
      kind: "converse",
    });

    const claimed = await coordinator.claim(worker, claimAll);
    expect(claimed.assignment).toMatchObject({
      kind: "converse",
      title: "chat-open-slots",
    });
  });

  it("handles FilterExpression empty pages with LastEvaluatedKey in fetchConversationsPast", async () => {
    const { client, coordinator, queueTask, advance } = await setup();
    await coordinator.pools.put(
      "acme",
      PoolSettings.parse({
        mode: "on-demand",
        slots: 2,
        conversationSlots: 1,
      }),
    );
    await coordinator.pools.assignOwner("acme", "acme");

    const w1 = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("acme", 1, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );
    const w2 = await coordinator.authenticateWorker(
      (
        await coordinator.pools.enrollSlot("acme", 2, {
          protocol: PROTOCOL_VERSION,
          worker: "0.1.0",
          adapters: {},
        })
      ).token,
    );

    await queueTask("held-slot", {
      repository: "acme/app",
      title: "held-slot",
    });
    expect((await coordinator.claim(w1, claimAll)).assignment?.title).toBe(
      "held-slot",
    );

    advance(1);
    await Promise.all(
      Array.from({ length: 130 }, (_, i) =>
        queueTask(`filter-code-${i}`, {
          repository: "acme/app",
          title: `filter-code-${i}`,
        }),
      ),
    );

    advance(1);
    await queueTask("chat-after-empty-page", {
      repository: "acme/_conversation",
      title: "chat-after-empty-page",
      kind: "converse",
    });

    const sendSpy = spyOn(client, "send");
    try {
      const claimed = await coordinator.claim(w2, claimAll);
      expect(claimed.assignment).toMatchObject({
        kind: "converse",
        title: "chat-after-empty-page",
      });

      const pageSchema = z.object({
        Items: z.array(z.unknown()),
        LastEvaluatedKey: z.record(z.string(), z.unknown()),
      });
      const responses = await Promise.all(
        sendSpy.mock.results.map((result) => Promise.resolve(result.value)),
      );
      const emptyFilteredPages = responses.filter((res) => {
        const parsed = pageSchema.safeParse(res);
        return parsed.success && parsed.data.Items.length === 0;
      });
      expect(emptyFilteredPages.length).toBeGreaterThanOrEqual(1);
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("leaves assignment queued with no attempt when account lookup fails before claim commit", async () => {
    const { client, tableName, coordinator, enrollWorker, queueTask } =
      await setup();
    const { assignmentId } = await queueTask("d-claim-lookup-fail");
    const worker = await enrollWorker("w");

    const coldCoordinator = new Coordinator({
      client,
      tableName,
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-cold-")),
      ),
    });

    failClaimRead(
      client,
      tableKey.account("github", "kado"),
      "simulated account lookup failure",
    );
    await expect(coldCoordinator.claim(worker, claimAll)).rejects.toThrow(
      "simulated account lookup failure",
    );

    const described = await coordinator.describeAssignment(assignmentId);
    expect(described.assignment.state).toBe("queued");
    expect(described.assignment.generation).toBe(0);
    expect(described.assignment.leaseOwner).toBeUndefined();
    expect(described.attempts).toEqual([]);
  });

  it("isConditionalFailure only accepts ConditionalCheckFailed reasons on TransactionCanceledException", () => {
    expect(
      isConditionalFailure(
        Object.assign(new Error("cond"), {
          name: "ConditionalCheckFailedException",
        }),
      ),
    ).toBe(true);

    expect(
      isConditionalFailure(
        Object.assign(new Error("tx-cond"), {
          name: "TransactionCanceledException",
          CancellationReasons: [
            { Code: "None" },
            { Code: "ConditionalCheckFailed" },
          ],
        }),
      ),
    ).toBe(true);

    expect(
      isConditionalFailure(
        Object.assign(new Error("tx-throttle"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ThrottlingError" }],
        }),
      ),
    ).toBe(false);

    expect(
      isConditionalFailure(
        Object.assign(new Error("tx-validation"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ValidationError" }],
        }),
      ),
    ).toBe(false);

    expect(
      isConditionalFailure(
        Object.assign(new Error("tx-empty"), {
          name: "TransactionCanceledException",
          CancellationReasons: [],
        }),
      ),
    ).toBe(false);

    expect(
      isConditionalFailure(
        Object.assign(new Error("tx-missing"), {
          name: "TransactionCanceledException",
        }),
      ),
    ).toBe(false);
  });
});
