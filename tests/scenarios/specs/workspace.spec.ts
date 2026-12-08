import { readFile } from "node:fs/promises";
import type { DynamoDbLocal } from "@kado/coordinator";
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
 * One run across repositories: the agent sees them side by side, changes
 * any of them, and each changed one comes back as its own commits.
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

describe("workspaces", () => {
  it("check out related repositories beside the task's and return each one's changes", async () => {
    stack = await startStack(dynamo);
    const app = await makeRepo();
    const lib = await makeRepo();
    const { assignmentId } = await stack.queueTask(
      "ws-1",
      {
        writeFiles: {
          "app/uses-lib.txt": "uses the new helper\n",
          "lib/helper.txt": "the new helper\n",
          "WORKSPACE.notes": "not in any repository\n",
        },
        summary: "changed both",
      },
      {
        workspace: [
          { repository: "lib", baseRef: "main", note: "shared code" },
        ],
      },
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: app.dir },
    });
    laptop.config.repositories.lib = { path: lib.dir };
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });

    const c = stack.coordinator.coordinator;
    const assignment = (await c.getAssignment(assignmentId))!;
    expect(assignment.workspace).toEqual([
      { repository: "lib", baseRef: "main", note: "shared code" },
    ]);
    const attempt = (await c.getAttempt(
      assignmentId,
      assignment.currentAttemptId!,
    ))!;
    const files = async (ref: string) =>
      (
        JSON.parse(await readFile(ref, "utf8")) as {
          files: Array<{ path: string }>;
        }
      ).files.map((f) => f.path);
    expect(await files(attempt.changesRef!)).toEqual(["uses-lib.txt"]);
    expect(attempt.workspaceChanges).toHaveLength(1);
    expect(attempt.workspaceChanges![0]).toMatchObject({ repository: "lib" });
    expect(await files(attempt.workspaceChanges![0].changesRef)).toEqual([
      "helper.txt",
    ]);
  }, 60_000);

  it("keeps every repository's work in progress when a run is handed back", async () => {
    stack = await startStack(dynamo);
    const app = await makeRepo();
    const lib = await makeRepo();
    const { assignmentId } = await stack.queueTask(
      "ws-drain",
      {
        writeFiles: {
          "app/half.txt": "half done\n",
          "lib/half.txt": "half of the helper\n",
        },
        delayMs: 30_000,
        afterHandback: {
          writeFiles: { "app/rest.txt": "the rest\n" },
          summary: "finished it",
        },
      },
      { workspace: [{ repository: "lib", baseRef: "main" }] },
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: app.dir },
    });
    laptop.config.repositories.lib = { path: lib.dir };
    const running = laptop.worker.runOnce();
    await sleep(800);
    await laptop.worker.drain(200);
    expect(await running).toMatchObject({
      kind: "reconciled",
      decision: "requeued",
    });

    const c = stack.coordinator.coordinator;
    const assignment = (await c.getAssignment(assignmentId))!;
    expect(assignment.state).toBe("queued");
    const [attempt] = (await c.describeAssignment(assignmentId)).attempts;
    expect(attempt.partialChangesRef).toBeDefined();
    expect(attempt.partialWorkspace).toHaveLength(1);
    const saved = JSON.parse(
      await readFile(attempt.partialWorkspace![0].changesRef, "utf8"),
    ) as { files: Array<{ path: string }> };
    expect(saved.files.map((f) => f.path)).toEqual(["half.txt"]);

    // The next attempt starts from both repositories' saved work and
    // finishes it, measured from where it all began.
    expect(assignment.continueFrom?.map((w) => w.repository)).toEqual([
      "app",
      "lib",
    ]);
    const next = await enrollWorker(stack, {
      name: "next",
      repo: { path: app.dir },
    });
    next.config.repositories.lib = { path: lib.dir };
    expect(await next.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    const done = (await c.getAssignment(assignmentId))!;
    const finished = (await c.getAttempt(
      assignmentId,
      done.currentAttemptId!,
    ))!;
    const paths = async (ref: string) =>
      (
        JSON.parse(await readFile(ref, "utf8")) as {
          files: Array<{ path: string }>;
        }
      ).files
        .map((f) => f.path)
        .sort();
    expect(await paths(finished.changesRef!)).toEqual(["half.txt", "rest.txt"]);
    expect(await paths(finished.workspaceChanges![0].changesRef)).toEqual([
      "half.txt",
    ]);
  }, 60_000);
});
