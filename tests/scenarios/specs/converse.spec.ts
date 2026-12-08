import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { enrollWorker, sharedDynamo, startStack, type Stack } from "../src";

/**
 * A conversation turn runs on whatever answers the workspace: here a laptop
 * that opted in, with no checkout, the model it maps to the turn's tier,
 * and only Kado's tools.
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

describe("conversation turns", () => {
  it("run on an opted-in laptop with the tier's model and no checkout", async () => {
    stack = await startStack(dynamo);
    const c = stack.coordinator.coordinator;
    const { assignmentId } = await c.createTask({
      kind: "converse",
      source: { kind: "operator", deliveryId: "turn-1" },
      title: "which boards do we have?",
      instructions: JSON.stringify({ summary: "You follow acme/1." }),
      repository: "acme/_conversation",
      tier: "small",
    });
    const agent = new FakeAgent();
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      conversationsFor: ["acme"],
      models: { fake: { small: "tiny-model", standard: "mid-model" } },
      agent,
    });
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0].model).toBe("tiny-model");
    expect(agent.runs[0].allowedTools).toEqual([
      "Bash(kado-assistant:*)",
      "Bash(kado-notes:*)",
    ]);
    expect(agent.runs[0].disallowedTools).toContain("Edit");
    expect(agent.runs[0].workdir).toContain("scratch");
    const assignment = (await c.getAssignment(assignmentId))!;
    const attempt = (await c.getAttempt(
      assignmentId,
      assignment.currentAttemptId!,
    ))!;
    expect(attempt.result?.summary).toBe("You follow acme/1.");
  }, 60_000);
});
