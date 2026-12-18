import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { PoolSettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  type DynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const tableName = `kado-supersede-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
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
  });
  await coordinator.pools.put(
    "acme",
    PoolSettings.parse({ mode: "on-demand" }),
  );
  await coordinator.pools.assignOwner("acme", "acme");
  const { taskId, assignmentId } = await coordinator.createTask({
    source: { kind: "github", deliveryId: "d1" },
    title: "Fix it",
    instructions: "Fix it.",
    repository: "acme/app",
  });
  const pause = () =>
    client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: `ASG#${assignmentId}`, sk: "ASG" },
        UpdateExpression: "SET #s = :w",
        ExpressionAttributeNames: { "#s": "state" },
        ExpressionAttributeValues: { ":w": "waiting_for_input" },
      }),
    );
  return { coordinator, client, tableName, taskId, assignmentId, pause };
};

const bumpGenerationOnce = (s: {
  readonly client: ReturnType<typeof createDocumentClient>;
  readonly tableName: string;
  readonly assignmentId: string;
}) => {
  let done = false;

  return async () => {
    if (done) {
      return;
    }

    done = true;
    await s.client.send(
      new UpdateCommand({
        TableName: s.tableName,
        Key: { pk: `ASG#${s.assignmentId}`, sk: "ASG" },
        UpdateExpression: "SET generation = :g",
        ExpressionAttributeValues: { ":g": 99 },
      }),
    );
  };
};

describe("superseding a paused task", () => {
  it("cancels the waiting run and clears the wait so nothing resumes it", async () => {
    const s = await setup();
    await s.pause();
    expect(await s.coordinator.supersede(s.taskId)).toBe(true);
    const run = (await s.coordinator.getAssignment(s.assignmentId))!;
    expect(run.state).toBe("canceled");
    expect(run.reason).toBe("superseded");
    expect(await s.coordinator.answer(s.taskId, "carry on")).toBeUndefined();
  });

  it("does nothing for a run that is working", async () => {
    const s = await setup();
    expect(await s.coordinator.supersede(s.taskId)).toBe(false);
    expect((await s.coordinator.getAssignment(s.assignmentId))!.state).toBe(
      "queued",
    );
  });

  it("clears task.waiting atomically alongside canceling the paused run", async () => {
    const s = await setup();
    await s.pause();
    await s.coordinator.setTaskWaiting(s.taskId, {
      assignmentId: s.assignmentId,
      question: "Which way?",
      hasSession: false,
    });

    expect(await s.coordinator.supersede(s.taskId)).toBe(true);

    const run = await s.coordinator.getAssignment(s.assignmentId);
    const task = await s.coordinator.getTask(s.taskId);

    expect(run?.state).toBe("canceled");
    expect(task?.waiting).toBeUndefined();
  });

  it("leaves task.waiting intact when the cancel transaction conflicts", async () => {
    const s = await setup();
    await s.pause();
    await s.coordinator.setTaskWaiting(s.taskId, {
      assignmentId: s.assignmentId,
      question: "Which way?",
      hasSession: false,
    });

    const bump = bumpGenerationOnce(s);
    const orig = s.coordinator.activeAssignment.bind(s.coordinator);

    s.coordinator.activeAssignment = async (task) => {
      const active = await orig(task);
      await bump();

      return active;
    };

    await expect(s.coordinator.supersede(s.taskId)).rejects.toMatchObject({
      code: "conflict",
    });

    const task = await s.coordinator.getTask(s.taskId);
    const run = await s.coordinator.getAssignment(s.assignmentId);

    expect(task?.waiting?.assignmentId).toBe(s.assignmentId);
    expect(run?.state).toBe("waiting_for_input");
  });
});
