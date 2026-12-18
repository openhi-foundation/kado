import { describe, expect, it } from "bun:test";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  gflWorkflow,
  resolveVersion,
  type WorkflowRunRecord,
} from "@kado/protocol";
import { DynamoWorkflowRunStore } from "../src/workflows/store";

const validRecord = (): WorkflowRunRecord => {
  const workflow = resolveVersion(
    {
      name: "design-brief",
      current: "1",
      versions: [
        {
          version: "1",
          workflow: gflWorkflow({
            key: "design-brief",
            result: { kind: "code" },
            steps: [{ id: "1", title: "Build", kind: "task" }],
          }),
        },
      ],
    },
    "1",
  );
  if (!workflow) {
    throw new Error("failed to resolve test workflow");
  }
  return {
    key: "card-1|design-brief|1",
    card: "card-1",
    workflow,
    inputs: {},
    startStep: "1",
    step: "1",
    columns: { "1": "In Progress" },
    externalRunId: "ext-1",
    version: "1",
    status: "running",
    sequence: -1,
    artifacts: [],
    evidence: [],
    events: [],
    effects: [],
    resumes: 0,
  };
};

const fakeClient = (handler: (command: unknown) => unknown) =>
  ({
    send: async (command: unknown) => handler(command),
  }) as unknown as DynamoDBDocumentClient;

describe("DynamoWorkflowRunStore", () => {
  it("returns undefined on missing record and parses real resolveVersion() records", async () => {
    const missing = new DynamoWorkflowRunStore(
      fakeClient(() => ({})),
      "tbl",
    );
    expect(await missing.get("card-1|design-brief|1")).toBeUndefined();

    const record = validRecord();
    const present = new DynamoWorkflowRunStore(
      fakeClient(() => ({ Item: { record } })),
      "tbl",
    );
    expect(await present.get("card-1|design-brief|1")).toEqual(record);

    const listed = new DynamoWorkflowRunStore(
      fakeClient(() => ({ Items: [{ record }] })),
      "tbl",
    );
    expect(await listed.list("card-1")).toEqual([record]);
    expect(await listed.open()).toEqual([record]);
  });

  it("rejects malformed records on get, list, and open", async () => {
    const malformed = { key: "card-1|design-brief|1", status: "not-a-status" };

    const onGet = new DynamoWorkflowRunStore(
      fakeClient(() => ({ Item: { record: malformed } })),
      "tbl",
    );
    await expect(onGet.get("card-1|design-brief|1")).rejects.toThrow(
      /Malformed workflow run record/,
    );

    const onList = new DynamoWorkflowRunStore(
      fakeClient(() => ({ Items: [{ record: malformed }] })),
      "tbl",
    );
    await expect(onList.list("card-1")).rejects.toThrow(
      /Malformed workflow run record/,
    );

    const onOpen = new DynamoWorkflowRunStore(
      fakeClient(() => ({ Items: [{ record: malformed }] })),
      "tbl",
    );
    await expect(onOpen.open()).rejects.toThrow(
      /Malformed workflow run record/,
    );
  });
});
