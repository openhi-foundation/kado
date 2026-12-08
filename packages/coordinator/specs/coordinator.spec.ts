import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVED_PROMPT,
  DESIGN_OPTIONS_INSTRUCTIONS,
  MAX_DIRECT_BYTES,
  PLAN_MARKER,
  PROTOCOL_VERSION,
  planFeedbackPrompt,
  planPending,
  type LeaseRef,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  Dispatcher,
  MAX_DELIVERY_ATTEMPTS,
  FileArtifactStore,
  type ArtifactStore,
  LOCAL_AWS_CONFIG,
  MAX_LOST_ATTEMPTS,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type OutboxRecord,
  type WorkerRecord,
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
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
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
  return { coordinator, advance, enrollWorker, queueTask };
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
    await coordinator.revokeWorker(workerId);
    await expect(coordinator.authenticateWorker(token)).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(
      coordinator.authenticateWorker(token.replace(/.$/, "x")),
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

describe("steering a running agent", () => {
  const started = async (steering: boolean) => {
    const s = await setup();
    const { assignmentId } = await s.queueTask();
    const worker = await s.enrollWorker();
    const claim = await s.coordinator.claim(worker, claimAll);
    await s.coordinator.start(worker, assignmentId, {
      ...leaseOf(claim),
      ...(steering ? { steering } : {}),
    });
    return { ...s, assignmentId, worker, lease: leaseOf(claim) };
  };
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

describe("bodies too big for the API", () => {
  it("go through storage, for the worker that ran the assignment", async () => {
    const { coordinator, enrollWorker, queueTask } = await setup();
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
    const store = coordinator as unknown as {
      artifacts: {
        presign?: (key: string, method: string) => Promise<unknown>;
        put: (key: string, body: Buffer) => Promise<string>;
      };
    };
    const put = store.artifacts.put.bind(store.artifacts);
    store.artifacts.presign = async (key: string, method: string) => ({
      ref: await put(key, Buffer.from("{}")),
      url: `https://storage.example/${method}/${key}`,
    });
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
    const staged = (await coordinator.stageDownload(assignmentId, {
      big: "x".repeat(MAX_DIRECT_BYTES + 1),
    })) as { $download: string };
    expect(staged.$download).toContain(`GET/downloads/${assignmentId}/`);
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
    expect(pending.map((r) => r.state).sort()).toEqual([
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
    await coordinator.startDelivery(record!.outboxId);
    const last = await dispatcher.redrive(0);
    expect(last.failed).toHaveLength(0);
    expect(tries).toBe(MAX_DELIVERY_ATTEMPTS - 1);
    expect(await coordinator.pendingOutbox()).toHaveLength(0);
  });
});

describe("router", () => {
  const routerFor = (coordinator: Coordinator) =>
    new Router({ coordinator, adminToken: async () => "admin-secret" });

  it("reads a worker's body from storage when it sent where it put it", async () => {
    const { coordinator, queueTask } = await setup();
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
    const store = (coordinator as unknown as { artifacts: ArtifactStore })
      .artifacts;
    const lease = leaseOf(claim);
    const ref = await store.put(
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
