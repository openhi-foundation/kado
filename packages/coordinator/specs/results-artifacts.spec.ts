import { describe, expect, it } from "bun:test";
import type { CoordinatorContext } from "../src/substrate/middleware/context";
import { putCommitPair } from "../src/coordinator/domains/results/bundles";
import { buildAttemptResultUpdate } from "../src/coordinator/domains/results/finish-updates";

const artifactContext = (
  put: (key: string, body: Buffer) => Promise<string>,
): CoordinatorContext =>
  ({ artifacts: { put } }) as unknown as CoordinatorContext;

const change = {
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  message: "Change",
  files: [],
};

describe("branch-less commit uploads", () => {
  it("does not store an empty bundle when none was sent", async () => {
    const keys: Array<string> = [];
    const uploaded = await putCommitPair(
      artifactContext(async (key) => {
        keys.push(key);
        return `ref:${key}`;
      }),
      { bundle: "bundles/a.bundle", changes: "changes/a.json" },
      change,
    );

    expect(keys).toEqual(["changes/a.json"]);
    expect(uploaded).toEqual({ changesRef: "ref:changes/a.json" });
  });

  it("stores a null branch in the attempt result update", () => {
    const update = buildAttemptResultUpdate({} as CoordinatorContext, {
      assignment: { assignmentId: "asg_1" } as never,
      result: {
        attemptId: "att_1",
        outcome: { kind: "changes", summary: "done" },
        commits: change,
        provenance: {
          agent: "fake",
          workerId: "wrk_1",
          workerVersion: "0.0.0",
        },
      },
      uploaded: { changesRef: "changes", workspaceChanges: [] },
      screenshots: [],
      now: "2026-12-17T00:00:00.000Z",
    });

    expect(update.Update.ExpressionAttributeValues).toMatchObject({
      ":branch": null,
      ":ref": null,
    });
  });
});
