import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardSettings,
  PROTOCOL_VERSION,
  ReconcileRequest,
  ResultRequest,
  type LeaseRef,
  type RateLookup,
  type Usage,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  BUDGET_HOLD,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  holdLine,
  LOCAL_AWS_CONFIG,
  monthOf,
  nextMonthStart,
  Router,
  sendBudgetNotices,
  startDynamoDbLocal,
  type DynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const claimAll = {
  capabilities: [],
  profiles: [],
  repositories: [],
  anyRepository: true,
};

const setup = async (defaultMonthlyCapUsd?: number, rates?: RateLookup) => {
  const tableName = `kado-budget-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-11-20T12:00:00.000Z");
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
    now: () => now,
    ...(defaultMonthlyCapUsd !== undefined ? { defaultMonthlyCapUsd } : {}),
    ...(rates ? { rates } : {}),
  });
  const { code } = await coordinator.createGrant();
  const { token } = await coordinator.enroll({
    grant: code,
    machineName: "cloud",
    platform: "linux",
    versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
  });
  const worker = await coordinator.authenticateWorker(token);
  let deliveries = 0;
  // A second between arrivals, so the queue's order is the order queued.
  const tick = () => {
    now = new Date(now.getTime() + 1000);
  };
  const queue = (
    repository: string,
    extra: Partial<Parameters<Coordinator["createTask"]>[0]> = {},
  ) => {
    tick();
    return coordinator.createTask({
      source: { kind: "operator", deliveryId: `d${++deliveries}` },
      title: "Fix it",
      instructions: "{}",
      repository,
      ...extra,
    });
  };
  const result = (lease: LeaseRef, usage?: Usage) => ({
    ...lease,
    outcome: { kind: "no_changes" as const, summary: "done" },
    provenance: {
      agent: "fake",
      workerId: worker.workerId,
      workerVersion: "0",
    },
    ...(usage ? { usage } : {}),
  });
  /** Queue a run for `repository`, claim it and finish it at this cost. */
  const run = async (repository: string, costUsd?: number) => {
    const { assignmentId } = await queue(repository);
    const claim = await coordinator.claim(worker, claimAll);
    expect(claim.assignment?.assignmentId).toBe(assignmentId);
    const lease = {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
    };
    await coordinator.reportResult(
      worker,
      assignmentId,
      result(lease, costUsd === undefined ? undefined : { costUsd }),
    );
    return { assignmentId, lease };
  };
  return {
    coordinator,
    client,
    worker,
    queue,
    run,
    result,
    tick,
    setNow: (at: string) => {
      now = new Date(at);
    },
  };
};

const router = (coordinator: Coordinator) =>
  new Router({ coordinator, adminToken: async () => "admin-secret" });

const admin = (
  coordinator: Coordinator,
  method: string,
  path: string,
  body?: unknown,
) =>
  router(coordinator).handle({
    method,
    path,
    headers: { authorization: "Bearer admin-secret" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const interceptFirstPut = (
  client: DynamoDBDocumentClient,
  onHit: () => Promise<void>,
): void => {
  let triggered = false;

  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName !== "PutItemCommand" || triggered) {
        return next(args);
      }

      triggered = true;
      await onHit();

      return next(args);
    },
    { step: "initialize", name: "race-first-put" },
  );
};

const SONNET = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

describe("spend at the provider's rates", () => {
  it("prices a run's tokens by kind, over the agent's own figure", async () => {
    const s = await setup(100, async () => SONNET);
    const { assignmentId } = await s.queue("acme/app");
    const claim = await s.coordinator.claim(s.worker, claimAll);
    await s.coordinator.reportResult(
      s.worker,
      assignmentId,
      s.result(
        {
          attemptId: claim.lease!.attemptId,
          generation: claim.lease!.generation,
        },
        {
          costUsd: 1,
          byModel: [
            {
              model: "claude-sonnet-4-5",
              inputTokens: 1_000_000,
              outputTokens: 1_000_000,
              cacheReadTokens: 1_000_000,
              cacheWriteTokens: 1_000_000,
            },
          ],
        },
      ),
    );
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 22.05,
      runs: 1,
    });
  });

  it("counts a model call that isn't a run for the org it served", async () => {
    const s = await setup(100, async () => SONNET);
    await s.coordinator.countModelCall("acme", "routing", {
      inputTokens: 1_000_000,
      outputTokens: 0,
      byModel: [
        {
          model: "claude-sonnet-4-5",
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
    });
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 3,
      runs: 0,
    });
  });
});

describe("reconciling with the provider's bill", () => {
  it("adds a bill more than 5% above Kado's count to the orgs that spent, in proportion", async () => {
    const s = await setup();
    await s.run("acme/app", 60);
    await s.run("globex/site", 40);
    s.setNow("2026-11-21T09:00:00.000Z");
    const gaps = await s.coordinator.reconcileSpend(async (month) => {
      expect(month).toBe("2026-11");
      return 130;
    });
    expect(gaps).toMatchObject([
      { month: "2026-11", kadoUsd: 100, billUsd: 130, exceeded: true },
    ]);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 78,
      reconciledUsd: 18,
    });
    expect(await s.coordinator.orgSpend("globex")).toMatchObject({
      costUsd: 52,
      reconciledUsd: 12,
    });
  });

  it("reports a gap past 5% for the next check-in, and none within it", async () => {
    const s = await setup();
    await s.run("acme/app", 100);
    s.setNow("2026-11-21T09:00:00.000Z");
    expect(await s.coordinator.spendGap()).toBeUndefined();
    await s.coordinator.reconcileSpend(async () => 130);
    expect(await s.coordinator.spendGap()).toMatchObject({
      month: "2026-11",
      kadoUsd: 100,
      billUsd: 130,
      useUsd: 130,
    });
    s.setNow("2026-11-21T11:00:00.000Z");
    await s.coordinator.reconcileSpend(async () => 100);
    expect(await s.coordinator.spendGap()).toBeUndefined();
  });

  it("asks the provider at most once an hour", async () => {
    const s = await setup();
    await s.run("acme/app", 100);
    s.setNow("2026-11-21T09:00:00.000Z");
    let calls = 0;
    const bill = async () => (calls++, 100);
    await s.coordinator.reconcileSpend(bill);
    s.setNow("2026-11-21T09:30:00.000Z");
    expect(await s.coordinator.reconcileSpend(bill)).toEqual([]);
    expect(calls).toBe(1);
    s.setNow("2026-11-21T10:01:00.000Z");
    await s.coordinator.reconcileSpend(bill);
    expect(calls).toBe(2);
  });

  it("takes back what it added once the bill and the count agree, so a late day doesn't inflate the month", async () => {
    const s = await setup(1000);
    await s.run("acme/app", 100);
    s.setNow("2026-11-21T09:00:00.000Z");
    await s.coordinator.reconcileSpend(async () => 130);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 130,
    });
    // More runs land, and the bill, now counting them, is below Kado's total.
    await s.run("acme/app", 30);
    s.setNow("2026-11-21T10:30:00.000Z");
    await s.coordinator.reconcileSpend(async () => 130);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 130,
    });
    expect(
      (await s.coordinator.orgSpend("acme")).reconciledUsd,
    ).toBeUndefined();
  });

  it("holds new work once the bill puts an org at its cap", async () => {
    const s = await setup();
    await s.run("acme/app", 60);
    expect(await s.coordinator.budgetReached("acme")).toBeUndefined();
    s.setNow("2026-11-21T09:00:00.000Z");
    await s.coordinator.reconcileSpend(async () => 120);
    expect(await s.coordinator.budgetReached("acme")).toMatchObject({
      costUsd: 120,
    });
  });

  it("leaves spend alone within 5% of the bill", async () => {
    const s = await setup();
    await s.run("acme/app", 100);
    s.setNow("2026-11-21T09:00:00.000Z");
    expect(await s.coordinator.reconcileSpend(async () => 104)).toMatchObject([
      { exceeded: false },
    ]);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 100,
    });
  });

  it("keeps its own figure when it counted more than the bill", async () => {
    const s = await setup();
    await s.run("acme/app", 150);
    s.setNow("2026-11-21T09:00:00.000Z");
    expect(await s.coordinator.reconcileSpend(async () => 20)).toMatchObject([
      { exceeded: true, useUsd: 150 },
    ]);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 150,
    });
  });
});

describe("monthly spend", () => {
  it("adds up each organization's runs for the month", async () => {
    const s = await setup();
    await s.run("acme/app", 1.25);
    await s.run("acme/api", 2.5);
    // A conversation counts for its organization.
    await s.run("acme/_conversation", 0.25);
    await s.run("globex/site", 4);
    // A run that couldn't say what it cost is still a run.
    await s.run("globex/site");
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      org: "acme",
      month: "2026-11",
      costUsd: 4,
      runs: 3,
      capUsd: 100,
      defaultCap: true,
      percent: 4,
    });
    expect(await s.coordinator.orgSpend("Globex")).toMatchObject({
      costUsd: 4,
      runs: 2,
    });
    // A new month starts from nothing.
    s.setNow("2026-12-01T00:00:01.000Z");
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      month: "2026-12",
      costUsd: 0,
      runs: 0,
    });
  });

  it("counts a run once however often its result arrives", async () => {
    const s = await setup();
    const { assignmentId, lease } = await s.run("acme/app", 3);
    // The worker retries the upload, then reconciles the same result.
    const again = s.result(lease, { costUsd: 3 });
    expect(
      await s.coordinator.reportResult(s.worker, assignmentId, again),
    ).toMatchObject({ duplicate: true });
    const { attemptId: _a, generation: _g, ...rest } = again;
    expect(
      await s.coordinator.reconcile(s.worker, assignmentId, {
        attemptId: lease.attemptId,
        result: rest,
      }),
    ).toMatchObject({ decision: "already_final" });
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 3,
      runs: 1,
    });
    const attempt = await s.coordinator.getAttempt(
      assignmentId,
      lease.attemptId,
    );
    expect(attempt?.usage).toEqual({ costUsd: 3 });
    expect((await s.coordinator.getAssignment(assignmentId))?.costUsd).toBe(3);
  });

  it("counts what a run handed back at its time limit had cost", async () => {
    const s = await setup();
    const { assignmentId } = await s.queue("acme/app");
    const claim = await s.coordinator.claim(s.worker, claimAll);
    const request = {
      attemptId: claim.lease!.attemptId,
      handback: "time_limit" as const,
      usage: { costUsd: 7.5, estimated: true },
    };
    expect(
      await s.coordinator.reconcile(s.worker, assignmentId, request),
    ).toMatchObject({ decision: "requeued" });
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 7.5,
      runs: 1,
    });
  });

  it("finishes older workers' results that say nothing about usage", async () => {
    const s = await setup();
    const { assignmentId } = await s.queue("acme/app");
    const claim = await s.coordinator.claim(s.worker, claimAll);
    const old = ResultRequest.parse({
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
      outcome: { kind: "no_changes", summary: "done" },
      provenance: { agent: "fake", workerId: "w", workerVersion: "0" },
    });
    expect(old.usage).toBeUndefined();
    expect(
      ReconcileRequest.parse({ attemptId: "att_1", handback: "shutdown" })
        .usage,
    ).toBeUndefined();
    expect(
      await s.coordinator.reportResult(s.worker, assignmentId, old),
    ).toMatchObject({ state: "succeeded", duplicate: false });
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 0,
      runs: 1,
    });
  });

  it("refuses usage that isn't a sane number", () => {
    const base = {
      attemptId: "att_1",
      generation: 1,
      outcome: { kind: "no_changes", summary: "done" },
      provenance: { agent: "fake", workerId: "w", workerVersion: "0" },
    };
    expect(() =>
      ResultRequest.parse({ ...base, usage: { costUsd: -1 } }),
    ).toThrow();
    expect(() =>
      ResultRequest.parse({ ...base, usage: { inputTokens: 1.5 } }),
    ).toThrow();
    expect(() =>
      ResultRequest.parse({ ...base, usage: { costUsd: 1e9 } }),
    ).toThrow();
  });
});

describe("the monthly cap", () => {
  it("holds new work at the cap and still answers conversations, on the smallest tier", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 10);
    await s.run("acme/app", 10);
    // Queued while under the cap, before the run that reached it finished.
    const waiting = await s.queue("acme/app", { tier: "large" });
    // An earlier hold isn't needed for another organization.
    const other = await s.queue("globex/site");
    const talk = await s.queue("acme/_conversation", {
      kind: "converse",
      tier: "medium",
      model: "opus",
    });

    const first = await s.coordinator.claim(s.worker, claimAll);
    // The code run is held, the next organization's work goes.
    expect(first.assignment?.assignmentId).toBe(other.assignmentId);
    const second = await s.coordinator.claim(s.worker, claimAll);
    expect(second.assignment).toMatchObject({
      assignmentId: talk.assignmentId,
      tier: "small",
    });
    expect(second.assignment?.model).toBeUndefined();
    // Nothing left to claim, and nothing for a pool to scale up for.
    expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
      null,
    );
    const held = await s.coordinator.getAssignment(waiting.assignmentId);
    expect(held).toMatchObject({ state: "queued" });
    expect(held?.heldAt).toBeDefined();

    // Work that arrives at the cap waits off the queue from the start.
    const late = await s.queue("acme/app");
    expect(
      (await s.coordinator.getAssignment(late.assignmentId))?.heldAt,
    ).toBeDefined();
    expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
      null,
    );

    // Raising the cap lets it all go, oldest first.
    await s.coordinator.setMonthlyCap("acme", 50);
    const released = await s.coordinator.claim(s.worker, claimAll);
    expect(released.assignment).toMatchObject({
      assignmentId: waiting.assignmentId,
      tier: "large",
    });
    expect(
      (await s.coordinator.getAssignment(late.assignmentId))?.heldAt,
    ).toBeUndefined();
  });

  it("lets held work go when the month turns", async () => {
    const s = await setup(5);
    await s.run("acme/app", 6);
    const { assignmentId } = await s.queue("acme/app");
    expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
      null,
    );
    // Still November: the sweep leaves it.
    expect(await s.coordinator.releaseHeld()).toBe(0);
    s.setNow("2026-12-01T00:01:00.000Z");
    expect(await s.coordinator.releaseHeld()).toBe(1);
    expect(
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
    ).toBe(assignmentId);
  });

  it("releases many held tasks iteratively once the month turns", async () => {
    const s = await setup(5);
    await s.run("acme/app", 6);
    const queued = await Promise.all(
      Array.from({ length: 15 }, () => s.queue("acme/app")),
    );
    expect(await s.coordinator.releaseHeld()).toBe(0);
    s.setNow("2026-12-01T00:01:00.000Z");
    expect(await s.coordinator.releaseHeld()).toBe(15);
    expect(
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
    ).toBe(queued[0].assignmentId);
  });

  it("clamps lock wait polling to the remaining deadline", async () => {
    const s = await setup();
    const owner = await s.coordinator.acquireLock("clamp-test", 60_000);
    expect(owner).toBeDefined();
    expect(
      await s.coordinator.acquireLock("clamp-test", 60_000, 40),
    ).toBeUndefined();
    await s.coordinator.releaseLock("clamp-test", owner!);
    expect(
      await s.coordinator.acquireLock("clamp-test", 60_000, 40),
    ).toBeDefined();
  });

  it("uses the installation's default until an organization has its own", async () => {
    const s = await setup(250);
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      capUsd: 250,
      defaultCap: true,
    });
    const set = await admin(s.coordinator, "PUT", "/v1/admin/orgs/acme/cap", {
      usd: 40,
    });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({
      org: "acme",
      capUsd: 40,
      defaultCap: false,
    });
    // Working hours set later keep the cap.
    const hours = await admin(
      s.coordinator,
      "GET",
      "/v1/admin/orgs/acme/settings",
    );
    await admin(s.coordinator, "PUT", "/v1/admin/orgs/acme/settings", {
      ...(hours.body as object),
      start: "08:00",
    });
    expect((await s.coordinator.getOrgSettings("acme")).monthlyCapUsd).toBe(40);
    expect(
      (
        await admin(s.coordinator, "PUT", "/v1/admin/orgs/acme/cap", {
          usd: -1,
        })
      ).status,
    ).toBe(400);
  });

  it("shows each organization's month through the admin API", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 20);
    await s.run("acme/app", 15);
    await s.run("globex/site", 1);
    const all = await admin(s.coordinator, "GET", "/v1/admin/spend");
    expect(all.status).toBe(200);
    expect((all.body as { spend: Array<unknown> }).spend).toEqual([
      {
        org: "acme",
        month: "2026-11",
        costUsd: 15,
        runs: 1,
        capUsd: 20,
        defaultCap: false,
        percent: 75,
      },
      {
        org: "globex",
        month: "2026-11",
        costUsd: 1,
        runs: 1,
        capUsd: 100,
        defaultCap: true,
        percent: 1,
      },
    ]);
    const one = await admin(s.coordinator, "GET", "/v1/admin/orgs/acme/spend");
    expect(one.body).toMatchObject({ org: "acme", percent: 75 });
  });
});

describe("cap notices", () => {
  const issueSource = (deliveryId: string, issueNumber: number) => ({
    kind: "github",
    deliveryId,
    context: { owner: "acme", repo: "app", issueNumber, installationId: 1 },
  });

  it("warn at 80% and tell at the cap, once each a month, in the check-in channels", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 10);
    const meta = { projectId: "P", fieldId: "F", options: {} };
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({ checkin: { team: "T1", channel: "C1" } }),
      meta,
    );
    // Two boards checking in in the same channel hear it once.
    await s.coordinator.putBoard(
      "acme/2",
      BoardSettings.parse({ checkin: { team: "T1", channel: "C1" } }),
      meta,
    );
    await s.coordinator.putBoard(
      "acme/3",
      BoardSettings.parse({ checkin: { team: "T1", channel: "C2" } }),
      meta,
    );
    const posts: Array<{ channel: string; text: string }> = [];
    const post = async (_team: string, channel: string, text: string) => {
      posts.push({ channel, text });
      return true;
    };
    const quiet = () => undefined;

    await s.run("acme/app", 5);
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(0);
    await s.run("acme/app", 3.5);
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(1);
    expect(posts.map((p) => p.channel)).toEqual(["C1", "C2"]);
    expect(posts[0].text).toContain("$8.50 of its $10 Kado budget");
    expect(posts[0].text).toContain("(85%)");
    // Again: nothing new.
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(0);

    await s.run("acme/app", 2);
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(1);
    expect(posts).toHaveLength(4);
    expect(posts[2].text).toContain(
      "acme has used its $10 Kado budget for November",
    );
    expect(posts[2].text).toContain("December 1");
    // Raised and reached again in the same month: no second notice.
    await s.coordinator.setMonthlyCap("acme", 12);
    await s.run("acme/app", 3);
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(0);

    // Next month, the notices come again.
    s.setNow("2026-12-02T10:00:00.000Z");
    await s.coordinator.setMonthlyCap("acme", 1);
    await s.run("acme/app", 2);
    expect(await sendBudgetNotices(s.coordinator, post, quiet)).toBe(1);
    expect(posts.at(-1)?.text).toContain("for December");
    expect(posts.at(-1)?.text).toContain("January 1");
  });

  it("put the hold line on each held issue once", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 1);
    // Queued under the cap, then the cap is reached.
    s.tick();
    const before = await s.coordinator.createTask({
      source: issueSource("gh1", 3),
      title: "Fix it",
      instructions: "{}",
      repository: "acme/app",
    });
    // Also queued under the cap: held when a claim finds it.
    s.tick();
    const queued = await s.coordinator.createTask({
      source: issueSource("gh2", 4),
      title: "Fix that",
      instructions: "{}",
      repository: "acme/app",
    });
    const claim = await s.coordinator.claim(s.worker, claimAll);
    expect(claim.assignment?.assignmentId).toBe(before.assignmentId);
    await s.coordinator.reportResult(
      s.worker,
      before.assignmentId,
      s.result(
        {
          attemptId: claim.lease!.attemptId,
          generation: claim.lease!.generation,
        },
        { costUsd: 2 },
      ),
    );
    // Arriving at the cap: held from the start.
    const other = await s.coordinator.createTask({
      source: issueSource("gh3", 5),
      title: "And this",
      instructions: "{}",
      repository: "acme/app",
    });
    // Claims find nothing, again and again; the lines don't repeat.
    for (let i = 0; i < 3; i++) {
      expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
        null,
      );
    }
    const holds = (await s.coordinator.pendingOutbox()).filter(
      (r) => r.reason === BUDGET_HOLD,
    );
    expect(holds.map((r) => r.assignmentId).sort()).toEqual(
      [queued.assignmentId, other.assignmentId].sort(),
    );
    const month = monthOf(new Date("2026-11-20T12:00:00.000Z"));
    expect(holds[0].detail?.hold).toBe(
      holdLine({ org: "acme", capUsd: 1, month }),
    );
    expect(holds[0].detail?.hold).toBe(
      `Holding: acme has used its $1 Kado budget for November. I'll start when the cap is raised or on ${nextMonthStart(month)}.`,
    );
  });
});

describe("the Lead's share of the monthly cap", () => {
  const sonnet = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 0,
    byModel: [
      {
        model: "claude-sonnet-4-5",
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
  });

  it("counts its calls toward the org's spend and toward its own share", async () => {
    const s = await setup(100, async () => SONNET);
    await s.coordinator.countLeadCall("acme", sonnet(1_000_000));
    expect(await s.coordinator.orgSpend("acme")).toMatchObject({
      costUsd: 3,
      runs: 0,
    });
    // 30% of $100 by default.
    expect(await s.coordinator.leadSpend("acme")).toEqual({
      spentUsd: 3,
      budgetUsd: 30,
      near: false,
      over: false,
    });
  });

  it("is near its share at 80% of it, and over it at the share", async () => {
    const s = await setup(100, async () => SONNET);
    // $24 of $30.
    await s.coordinator.countLeadCall("acme", sonnet(8_000_000));
    expect(await s.coordinator.leadSpend("acme")).toMatchObject({
      spentUsd: 24,
      near: true,
      over: false,
    });
    await s.coordinator.countLeadCall("acme", sonnet(2_000_000));
    expect(await s.coordinator.leadSpend("acme")).toMatchObject({
      spentUsd: 30,
      near: true,
      over: true,
    });
  });

  it("follows the org's own share and cap, and a run's spend isn't the Lead's", async () => {
    const s = await setup(100, async () => SONNET);
    await s.coordinator.putOrgSettings("acme", {
      ...(await s.coordinator.getOrgSettings("acme")),
      monthlyCapUsd: 20,
      leadShare: 0.5,
    });
    await s.run("acme/app", 5);
    expect(await s.coordinator.leadSpend("acme")).toEqual({
      spentUsd: 0,
      budgetUsd: 10,
      near: false,
      over: false,
    });
  });

  it("counts stalls by kind for the month, and keeps urgent work for the check-in", async () => {
    const s = await setup();
    expect(await s.coordinator.countLeadStall("acme", "gave_up:x")).toBe(1);
    expect(await s.coordinator.countLeadStall("acme", "gave_up:x")).toBe(2);
    expect(await s.coordinator.countLeadStall("acme", "gave_up:y")).toBe(1);
    const { taskId } = await s.queue("acme/app");
    expect(await s.coordinator.listStalledTasks()).toEqual([]);
    await s.coordinator.noteUrgent(taskId, {
      kind: "gave_up",
      assignmentId: "asg_1",
      reason: "bun: not found",
      at: "2026-11-20T12:00:00.000Z",
    });
    expect(
      (await s.coordinator.listStalledTasks()).map((t) => t.taskId),
    ).toEqual([taskId]);
    expect((await s.coordinator.getTask(taskId))?.urgent?.kind).toBe("gave_up");
    await s.coordinator.noteUrgent(taskId, undefined);
    expect((await s.coordinator.getTask(taskId))?.urgent).toBeUndefined();
  });

  it("releases held work for a seeded Kado org when called with a connected GitHub org", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "mercury", name: "Mercury" });
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "github", accountId: "acme" },
      "admin",
    );
    await s.coordinator.connectKadoOrg(
      "mercury",
      { provider: "github", accountId: "globex" },
      "admin",
    );
    await s.coordinator.setMonthlyCap("mercury", 5);
    await s.run("acme/app", 6);

    const first = await s.queue("acme/app");
    const second = await s.queue("globex/site");
    expect((await s.coordinator.claim(s.worker, claimAll)).assignment).toBe(
      null,
    );

    s.setNow("2026-12-01T00:01:00.000Z");
    expect(await s.coordinator.releaseHeld("acme")).toBe(2);
    expect([
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
      (await s.coordinator.claim(s.worker, claimAll)).assignment?.assignmentId,
    ]).toEqual([first.assignmentId, second.assignmentId]);
  });

  it("retries setMonthlyCap on concurrent settings update without losing fields", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 10);
    const current = await s.coordinator.getOrgSettings("acme");

    interceptFirstPut(s.client, async () => {
      await s.coordinator.putOrgSettings("acme", {
        ...current,
        start: "06:30",
      });
    });

    const spend = await s.coordinator.setMonthlyCap("acme", 42);
    expect(spend.capUsd).toBe(42);
    expect(await s.coordinator.getOrgSettings("acme")).toMatchObject({
      monthlyCapUsd: 42,
      start: "06:30",
    });
  });
});
