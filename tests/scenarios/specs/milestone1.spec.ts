import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { DynamoDbLocal } from "@kado/coordinator";
import { ApiError } from "@kado/worker";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  crashAt,
  enrollWorker,
  makeRepo,
  sharedDynamo,
  SimulatedCrash,
  sleep,
  startStack,
  type Stack,
} from "../src";

/**
 * Milestone 1 exit: a fresh installation queues work while no laptop is
 * attached, delivers it after enrollment, records a fake-agent result, and
 * survives worker and coordinator restarts without duplicate claims.
 * Revocation and stale-owner rejection are demonstrated.
 */

let dynamo: DynamoDbLocal;
let stack: Stack;

beforeAll(async () => {
  dynamo = await sharedDynamo();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

afterEach(async () => {
  await stack?.stop();
});

type Described = {
  assignment: { state: string; reason?: string };
  attempts: Array<{
    attemptId: string;
    headSha?: string;
    commitsRef?: string;
    abandonedAt?: string;
    finishedAt?: string;
  }>;
  events: Array<{ eventType: string }>;
};

const describe1 = async (assignmentId: string) =>
  (await stack.admin<Described>("GET", `/v1/admin/assignments/${assignmentId}`))
    .body;

describe("milestone 1", () => {
  it("queues work while no laptop is attached and delivers it after enrollment", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("first", {
      writeFiles: { "src/hello.txt": "hi\n" },
      summary: "added hello",
    });

    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    expect(await laptop.worker.runOnce()).toEqual({
      kind: "finished",
      assignmentId,
      state: "succeeded",
    });

    const { assignment, attempts, events } = await describe1(assignmentId);
    expect(assignment.state).toBe("succeeded");
    expect(attempts).toHaveLength(1);
    expect(events.map((e) => e.eventType)).toEqual([
      "agent.started",
      "agent.file_written",
    ]);

    // The coordinator holds the commits as a bundle the source repository
    // can verify; the worker pushed nothing.
    const bundle = attempts[0].commitsRef!;
    expect(existsSync(bundle)).toBe(true);
    const verify = execFileSync("git", ["bundle", "verify", bundle], {
      cwd: repo.dir,
      encoding: "utf8",
    });
    expect(verify).toContain(attempts[0].headSha!);
    expect(repo.git("branch", "--list", "kado/*")).toContain("kado/");
    expect(repo.git("rev-list", "--count", "main")).toBe("1");

    // Nothing left to claim.
    expect((await laptop.worker.runOnce()).kind).toBe("idle");
  });

  it("fails a run whose base branch is gone, saying so, instead of retrying it", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask(
      "no-develop",
      { writeFiles: { "a.txt": "a\n" }, summary: "added a" },
      { baseRef: "develop" },
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      assignmentId,
      state: "failed",
    });
    const { assignment, attempts } = await describe1(assignmentId);
    expect(assignment.state).toBe("failed");
    expect(attempts).toHaveLength(1);
    const summary = (
      await stack.admin<{ attempts: Array<{ result?: { summary?: string } }> }>(
        "GET",
        `/v1/admin/assignments/${assignmentId}`,
      )
    ).body.attempts[0].result?.summary;
    expect(summary).toContain(
      "Couldn't set up the workspace for app at develop",
    );
    expect(summary).toContain("develop");
    expect((await laptop.worker.runOnce()).kind).toBe("idle");
  });

  it("creates one assignment for a duplicate delivery", async () => {
    stack = await startStack(dynamo);
    const first = await stack.queueTask("dup", {});
    const second = await stack.queueTask("dup", {});
    expect(second).toEqual({ ...first, duplicate: true });
  });

  it("gives one assignment to exactly one of two laptops", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    await stack.queueTask("race", { delayMs: 200 });
    const a = await enrollWorker(stack, {
      name: "a",
      repo: { path: repo.dir },
    });
    const b = await enrollWorker(stack, {
      name: "b",
      repo: { path: repo.dir },
    });
    const results = await Promise.all([a.worker.runOnce(), b.worker.runOnce()]);
    expect(results.map((r) => r.kind).sort()).toEqual(["finished", "idle"]);
  });

  it("reports a result that finished just before the worker was killed", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("crash-late", {
      writeFiles: { "a.txt": "a" },
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      afterStep: crashAt("result_ready"),
    });
    await expect(laptop.worker.runOnce()).rejects.toBeInstanceOf(
      SimulatedCrash,
    );
    expect((await describe1(assignmentId)).assignment.state).toBe("running");

    const restarted = laptop.restart();
    expect(await restarted.worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "accepted" },
    ]);
    const { assignment, attempts } = await describe1(assignmentId);
    expect(assignment.state).toBe("succeeded");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].headSha).toMatch(/^[0-9a-f]{40}$/);
    // Reconciling again changes nothing.
    expect(await restarted.worker.reconcilePending()).toEqual([]);
  });

  it("holds work for a laptop that disappeared, then hands it on when it returns", async () => {
    stack = await startStack(dynamo, { leaseMs: 1_500 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("sleepy", {
      writeFiles: { "b.txt": "b" },
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      afterStep: crashAt("agent_finished"),
    });
    await expect(laptop.worker.runOnce()).rejects.toBeInstanceOf(
      SimulatedCrash,
    );

    await sleep(1_800);
    await stack.coordinator.recover();
    const held = await describe1(assignmentId);
    expect(held.assignment.state).toBe("reconciliation_required");

    // Nobody else can take it while it waits for the laptop.
    const desktop = await enrollWorker(stack, {
      name: "desktop",
      repo: { path: repo.dir },
    });
    expect((await desktop.worker.runOnce()).kind).toBe("idle");

    // The laptop wakes up, sees it never finished, and gives the work back.
    expect(await laptop.restart().worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "requeued" },
    ]);
    expect(await desktop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });

    const { attempts } = await describe1(assignmentId);
    expect(attempts).toHaveLength(2);
    expect(attempts.filter((a) => a.abandonedAt)).toHaveLength(1);
    expect(attempts.filter((a) => a.finishedAt)).toHaveLength(1);
  });

  it("rejects a stale owner after an operator reassigned its work", async () => {
    stack = await startStack(dynamo, { leaseMs: 1_500 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("stale", {});
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      afterStep: crashAt("started"),
    });
    await expect(laptop.worker.runOnce()).rejects.toBeInstanceOf(
      SimulatedCrash,
    );
    await sleep(1_800);
    await stack.coordinator.recover();
    expect(
      (
        await stack.admin(
          "POST",
          `/v1/admin/assignments/${assignmentId}/requeue`,
        )
      ).status,
    ).toBe(200);

    const desktop = await enrollWorker(stack, {
      name: "desktop",
      repo: { path: repo.dir },
    });
    expect(await desktop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });

    expect(await laptop.restart().worker.reconcilePending()).toEqual([
      { kind: "reconciled", assignmentId, decision: "already_final" },
    ]);
    expect((await describe1(assignmentId)).assignment.state).toBe("succeeded");
  });

  it("keeps working across a coordinator restart", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    await stack.restartCoordinator();
    const { assignmentId } = await stack.queueTask("after-restart", {});
    expect(await laptop.worker.runOnce()).toEqual({
      kind: "finished",
      assignmentId,
      state: "succeeded",
    });
  });

  it("stops a revoked laptop", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    await stack.admin(
      "POST",
      `/v1/admin/workers/${laptop.config.workerId}/revoke`,
    );
    await stack.queueTask("after-revoke", {});
    const error = await laptop.worker.runOnce().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
  });

  it("ignores validation commands left in an older laptop config", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("old config", {
      writeFiles: { "c.txt": "c" },
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir, validate: ["exit 1"] } as never,
    });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "succeeded" });
    expect((await describe1(assignmentId)).assignment.reason).toBe(
      "changes produced",
    );
  });

  it("refuses work for a repository this computer does not have", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    await stack.queueTask("elsewhere", {}, { repository: "other" });
    expect((await laptop.worker.runOnce()).kind).toBe("idle");
  });

  it("cancels running work when asked", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("cancel-me", {
      delayMs: 30_000,
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    const running = laptop.worker.runOnce();
    await sleep(300);
    await stack.admin("POST", `/v1/admin/assignments/${assignmentId}/cancel`);
    expect(await running).toMatchObject({
      kind: "finished",
      state: "canceled",
    });
  });

  it("tells an outdated worker which side to upgrade", async () => {
    stack = await startStack(dynamo);
    const response = await fetch(new URL("/v1/claim", stack.coordinator.url), {
      method: "POST",
      headers: {
        "kado-protocol-version": "0",
        authorization: "Bearer kwt_x.y",
      },
      body: "{}",
    });
    expect(response.status).toBe(426);
    expect(JSON.stringify(await response.json())).toContain(
      "upgrade the worker",
    );
  });
});
