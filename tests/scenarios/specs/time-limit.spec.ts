import {
  MAX_TIME_LIMIT_HANDBACKS,
  type DynamoDbLocal,
} from "@kado/coordinator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  enrollWorker,
  makeRepo,
  sharedDynamo,
  startStack,
  type Stack,
} from "../src";

/**
 * A run that reaches its time limit keeps its work: the next run carries on
 * from it, a few times, and then Kado stops and says why.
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

describe("the time limit", () => {
  it("hands back work so far, continues from it, and stops after a few tries", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const { assignmentId } = await stack.queueTask("slow", {
      writeFiles: { "half.txt": "half done\n" },
      delayMs: 30_000,
      costUsd: 0.5,
    });
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
    });
    (laptop.config as { maxRunMs?: number }).maxRunMs = 1_500;
    const c = stack.coordinator.coordinator;

    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "reconciled",
      decision: "requeued",
    });
    const first = (await c.getAssignment(assignmentId))!;
    expect(first).toMatchObject({
      state: "queued",
      timeLimitHandbacks: 1,
      reason: "previous run reached its time limit; continuing from its work",
    });
    expect(first.continueFrom?.map((w) => w.repository)).toEqual(["app"]);

    for (let run = 2; run < MAX_TIME_LIMIT_HANDBACKS; run++) {
      expect(await laptop.worker.runOnce()).toMatchObject({
        decision: "requeued",
      });
    }
    expect(await laptop.worker.runOnce()).toMatchObject({
      decision: "accepted",
    });
    const stopped = (await c.getAssignment(assignmentId))!;
    expect(stopped.state).toBe("failed");
    const { attempts } = await c.describeAssignment(assignmentId);
    // Attempts are listed by id, not time: the one that ended it has a result.
    const last = attempts.find((a) => a.result);
    expect(last?.result?.summary).toContain(
      `ran past its time limit ${MAX_TIME_LIMIT_HANDBACKS} times`,
    );
    // Its work so far stays, as the run's changes, for a draft PR.
    expect(last?.changesRef).toBeDefined();
    expect(last?.result?.summary).toContain(
      "the draft PR has what it got done",
    );
    // Every run cost something, cut short or not, and counts once.
    expect(await c.orgSpend("app")).toMatchObject({
      costUsd: MAX_TIME_LIMIT_HANDBACKS * 0.5,
      runs: MAX_TIME_LIMIT_HANDBACKS,
    });
    expect(stopped.costUsd).toBe(MAX_TIME_LIMIT_HANDBACKS * 0.5);
  }, 120_000);
});
