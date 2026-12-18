import { readFile } from "node:fs/promises";
import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { StoredChanges } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  enrollWorker,
  makeRepo,
  sharedDynamo,
  sleep,
  startStack,
  type Stack,
} from "../src";

/**
 * An agent that stops to ask a question loses as little as possible: an
 * answer while its machine waits goes straight back into the same session,
 * and a later answer continues the saved work, and the saved session, on
 * whichever machine claims it.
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

const script = {
  writeFiles: { "before.txt": "written before asking\n" },
  ask: "Which color should the button be?",
  afterAnswer: {
    writeFiles: { "after.txt": "written after the answer\n" },
    summary: "made the button",
  },
};

/** The files an attempt's changes hold, from the local stack's artifacts. */
const changedFiles = async (assignmentId: string) => {
  const c = stack.coordinator.coordinator;
  const assignment = (await c.getAssignment(assignmentId))!;
  const attempt = (await c.getAttempt(
    assignmentId,
    assignment.currentAttemptId!,
  ))!;
  const changes = StoredChanges.parse(
    JSON.parse(await readFile(attempt.changesRef!, "utf8")),
  );
  return { attempt, files: changes.files.map((f) => f.path).sort() };
};

const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error("timed out");
};

describe("questions", () => {
  it("takes an answer while the machine waits, in the same run", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { taskId, assignmentId } = await stack.queueTask("ask-live", script);
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      questionHoldMs: 20_000,
    });
    const c = stack.coordinator.coordinator;

    const running = laptop.worker.runOnce();
    await until(
      async () =>
        (await c.getAssignment(assignmentId))?.state === "waiting_for_input",
    );
    expect((await c.getAssignment(assignmentId))?.question).toBe(
      "Which color should the button be?",
    );
    expect(await c.answer(taskId, "blue", "kay")).toBe("live");
    // Whoever answered gets the reply when the run finishes.
    expect((await c.getAssignment(assignmentId))?.answeredBy).toBe("kay");
    expect(await running).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });

    const { attempt, files } = await changedFiles(assignmentId);
    expect(files).toEqual(["after.txt", "before.txt"]);
    expect(attempt.result?.summary).toContain("(answer: blue, resumed)");
  }, 60_000);

  it("saves the work when nobody answers, and the answer continues it with the session", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const { taskId, assignmentId } = await stack.queueTask("ask-later", script);
    const c = stack.coordinator.coordinator;
    const first = await enrollWorker(stack, {
      name: "first",
      repo: { path: repo.dir },
      questionHoldMs: 1_000,
    });
    expect(await first.worker.runOnce()).toMatchObject({ state: "succeeded" });
    const asked = (await c.getAssignment(assignmentId))!;
    expect(asked.reason).toBe("waiting for an answer");
    expect(asked.sessionRef).toBeDefined();
    const saved = await changedFiles(assignmentId);
    expect(saved.files).toEqual(["before.txt"]);
    expect(saved.attempt.result?.kind).toBe("needs_input");

    // What delivery does for a GitHub or Slack task: keep the work where
    // the next machine can start from it, and note the question.
    await c.setTaskWaiting(taskId, {
      assignmentId,
      question: script.ask,
      fromSha: saved.attempt.headSha ?? undefined,
      diffBase: saved.attempt.baseSha ?? undefined,
      agent: "fake",
      sessionId: "fake-session",
      hasSession: true,
    });
    expect(await c.answer(taskId, "green", "kay")).toBe("resumed");
    expect(await c.answer(taskId, "green again")).toBeUndefined();

    const agent = new FakeAgent();
    const second = await enrollWorker(stack, {
      name: "second",
      repo: { path: repo.dir },
      agent,
    });
    const continued = await second.worker.runOnce();
    expect(continued).toMatchObject({ kind: "finished", state: "succeeded" });
    expect(agent.imported).toEqual(["fake-session"]);
    const next = (await c.getTask(taskId))!.assignmentIds.at(-1)!;
    expect((await c.getAssignment(next))?.source.context?.answeredBy).toBe(
      "kay",
    );
    const { attempt, files } = await changedFiles(next);
    // Measured from the original base: both halves of the work.
    expect(files).toEqual(["after.txt", "before.txt"]);
    expect(attempt.baseSha).toBe(saved.attempt.baseSha);
    expect(attempt.result?.summary).toContain("(answer: green, resumed)");
  }, 60_000);
});
