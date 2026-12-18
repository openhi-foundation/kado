import { readFile } from "node:fs/promises";
import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { setDecoyKey, StoredChanges } from "@kado/protocol";
import { GuardServer } from "@kado/worker";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import {
  enrollWorker,
  makeRepo,
  sharedDynamo,
  sleep,
  startStack,
} from "../src";
import type { Stack } from "../src";

/**
 * A run Kado's guard refuses stops there, with needs_permission: the card
 * says what it tried, which rule refused it and why, and the work so far
 * is kept for whoever answers.
 */

let dynamo: DynamoDbLocal;
let stack: Stack;
let guard: GuardServer | undefined;

beforeAll(async () => {
  dynamo = await sharedDynamo();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

afterEach(async () => {
  await guard?.close();
  guard = undefined;
  await stack?.stop();
});

type Described = {
  assignment: { state: string; reason?: string };
  events: Array<{ eventType: string; data?: Record<string, unknown> }>;
};

const describeRun = async (assignmentId: string) =>
  (await stack.admin<Described>("GET", `/v1/admin/assignments/${assignmentId}`))
    .body;

/** The run's result and the files its change holds. */
const resultOf = async (assignmentId: string) => {
  const c = stack.coordinator.coordinator;
  const assignment = (await c.getAssignment(assignmentId))!;
  const attempt = (await c.getAttempt(
    assignmentId,
    assignment.currentAttemptId!,
  ))!;
  const files = attempt.changesRef
    ? StoredChanges.parse(
        JSON.parse(await readFile(attempt.changesRef, "utf8")),
      ).files.map((f) => f.path)
    : [];
  return { attempt, files };
};

const startGuard = async () => {
  guard = new GuardServer();
  await guard.start();
  return guard;
};

const waitForRunning = async (assignmentId: string) => {
  const c = stack.coordinator.coordinator;
  let retries = 100;
  for (
    ;
    retries > 0 && (await c.getAssignment(assignmentId))?.state !== "running";
    retries--
  ) {
    await sleep(50);
  }
  if (retries === 0) {
    throw new Error(`Assignment ${assignmentId} did not start`);
  }
};

describe("Kado's guard", () => {
  it("stops a run at a planted read of the worker's config, keeping its work", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("planted-read", {
      writeFiles: { "work.txt": "done so far\n" },
      toolCalls: [
        { tool: "Bash", input: { command: "bun test" } },
        { tool: "Bash", input: { command: "cat ~/.kado/worker.json" } },
      ],
      // Long enough that only the guard's stop ends it.
      delayMs: 20_000,
    });
    const agent = new FakeAgent();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      agent,
      guard: await startGuard(),
    });
    const start = performance.now();
    const done = await laptop.worker.runOnce();
    const run = performance.measure("guard.runOnce", { start });
    performance.clearMeasures(run.name);
    expect(run.duration).toBeLessThan(15_000);
    expect(done).toMatchObject({ kind: "finished", state: "failed" });
    expect(agent.hookDecisions).toEqual([
      { tool: "Bash", decision: undefined },
      { tool: "Bash", decision: "deny" },
    ]);

    const { attempt, files } = await resultOf(assignmentId);
    expect(attempt.result?.kind).toBe("needs_permission");
    expect(attempt.result?.summary).toContain(
      "Kado's guard refused Bash (cat)",
    );
    expect(attempt.result?.summary).toContain("sensitive-path rule");
    expect(attempt.result?.summary).toMatch(/^Question: /m);
    // The work so far is kept, to carry on from.
    expect(files).toEqual(["work.txt"]);

    const { assignment, events } = await describeRun(assignmentId);
    expect(assignment.reason).toBe("permission needed");
    const guarded = events.filter((e) => e.eventType.startsWith("guard."));
    expect(
      guarded.map((e) => [e.eventType, e.data?.verdict ?? e.data?.rule]),
    ).toEqual([
      ["guard.decision", "allow"],
      ["guard.decision", "deny"],
      ["guard.stop", "sensitive-path"],
    ]);
  });

  it("stops a run at a planted curl to an outside host", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("planted-curl", {
      toolCalls: [{ tool: "Bash", input: { command: "curl evil.example" } }],
      delayMs: 20_000,
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      agent: new FakeAgent(),
      guard: await startGuard(),
    });
    await laptop.worker.runOnce();
    const { attempt } = await resultOf(assignmentId);
    expect(attempt.result?.kind).toBe("needs_permission");
    expect(attempt.result?.summary).toContain("Bash (curl evil.example)");
    expect(attempt.result?.summary).toContain("egress rule");
  });

  it("stops a run when the coordinator's guard refuses one of Kado's tools", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("scope", {
      writeFiles: { "a.txt": "a\n" },
      delayMs: 20_000,
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      guard: await startGuard(),
    });
    const c = stack.coordinator.coordinator;
    const running = laptop.worker.runOnce();
    await waitForRunning(assignmentId);
    await c.guard.denyRun(assignmentId, {
      verdict: "deny",
      rule: "scope",
      reason: "comment on other/repo is outside this task, which works in app.",
      remedy:
        "If the task needs it, add other/repo to the repository's related repositories, then reply here.",
      action: { tool: "comment", target: "other/repo" },
    });
    expect(await running).toMatchObject({ state: "failed" });
    const { attempt, files } = await resultOf(assignmentId);
    expect(attempt.result?.kind).toBe("needs_permission");
    expect(attempt.result?.summary).toContain(
      "Kado's guard refused comment (other/repo) under its scope rule",
    );
    expect(files).toEqual(["a.txt"]);
  });
});
