import { readFile } from "node:fs/promises";
import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { StoredChanges } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  enrollWorker,
  makeRepo,
  sharedDynamo,
  startStack,
  type Stack,
} from "../src";

/**
 * Screenshots from where the work was asked for reach the agent as files it
 * can open, outside the workspace, so they're never committed.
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

describe("images", () => {
  it("are downloaded for the agent, and left out of the changes", async () => {
    stack = await startStack(dynamo);
    const repo = await makeRepo();
    const attachments = await stack.coordinator.coordinator.keepImages([
      {
        name: "login-500.png",
        from: "the Slack conversation",
        fetch: async () =>
          new Response("fake png", {
            headers: { "content-type": "image/png" },
          }),
      },
    ]);
    // Images come from Slack or GitHub, never the admin API.
    const { assignmentId } = await stack.coordinator.coordinator.createTask({
      source: { kind: "operator", deliveryId: "img-1" },
      title: "Fix the login page",
      instructions: JSON.stringify({
        writeFiles: { "fix.txt": "fixed\n" },
        summary: "fixed it",
      }),
      repository: "app",
      baseRef: "main",
      attachments,
    });
    const agent = new FakeAgent();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      agent,
    });
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    expect(agent.runs[0].images).toEqual([
      { from: "the Slack conversation", content: "fake png" },
    ]);
    const c = stack.coordinator.coordinator;
    const assignment = (await c.getAssignment(assignmentId))!;
    const attempt = (await c.getAttempt(
      assignmentId,
      assignment.currentAttemptId!,
    ))!;
    const changes = StoredChanges.parse(
      JSON.parse(await readFile(attempt.changesRef!, "utf8")),
    );
    expect(changes.files.map((f) => f.path)).toEqual(["fix.txt"]);
  }, 60_000);
});
