import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_STATES, BoardSettings, OrgSettings } from "@kado/protocol";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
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

/** Persisted settings may carry keys the schema retired; reads strip them. */

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const tableName = `kado-stored-settings-${++tables}`;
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
  const put = (Item: Record<string, unknown>) =>
    client.send(new PutCommand({ TableName: tableName, Item }));
  return { coordinator, put, client, tableName };
};

const goodColumns = { [BOARD_STATES[0]]: "Todo" };
const project = { projectId: "P", fieldId: "F", options: {} };

describe("OrgSettings read from DynamoDB", () => {
  it("strips unknown keys and keeps the known ones", async () => {
    const { coordinator, put } = await setup();
    await put({
      pk: "ORG#acme",
      sk: "SETTINGS",
      type: "org_settings",
      settings: { timeZone: "Europe/Lisbon", retiredKnob: 3 },
    });
    const settings = await coordinator.getOrgSettings("acme");
    expect(settings.timeZone).toBe("Europe/Lisbon");
    expect("retiredKnob" in settings).toBe(false);
  });

  it("returns the defaults for a row with no settings", async () => {
    const { coordinator, put } = await setup();
    await put({ pk: "ORG#acme", sk: "SETTINGS", type: "org_settings" });
    expect(await coordinator.getOrgSettings("acme")).toEqual(
      OrgSettings.parse({}),
    );
  });

  it("strips unknown keys inside nested objects", async () => {
    const { coordinator, put } = await setup();
    await put({
      pk: "ORG#acme",
      sk: "SETTINGS",
      type: "org_settings",
      settings: { images: { maxPerRun: 2, retiredKnob: 1 } },
    });
    const settings = await coordinator.getOrgSettings("acme");
    expect(settings.images).toEqual({ maxPerRun: 2 });
  });

  it("updates a row holding a retired key and drops the key on write", async () => {
    const { coordinator, put, client, tableName } = await setup();
    await put({
      pk: "ORG#acme",
      sk: "SETTINGS",
      type: "org_settings",
      settings: { timeZone: "Europe/Lisbon", retiredKnob: 3 },
    });
    await coordinator.setMonthlyCap("acme", 50);
    const settings = await coordinator.getOrgSettings("acme");
    expect(settings.monthlyCapUsd).toBe(50);
    expect(settings.timeZone).toBe("Europe/Lisbon");
    const { Item: row } = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: "ORG#acme", sk: "SETTINGS" },
      }),
    );
    expect(row?.settings).toBeDefined();
    expect(row?.settings).not.toHaveProperty("retiredKnob");
  });

  it("still fails on an invalid known key", async () => {
    const { coordinator, put } = await setup();
    await put({
      pk: "ORG#acme",
      sk: "SETTINGS",
      type: "org_settings",
      settings: { timeZone: "Mars/Olympus" },
    });
    await expect(coordinator.getOrgSettings("acme")).rejects.toThrow();
  });

  it("is still strict for writes", () => {
    expect(() => OrgSettings.parse({ retiredKnob: 1 })).toThrow();
    expect(() =>
      OrgSettings.parse({ images: { maxPerRun: 1, retiredKnob: 1 } }),
    ).toThrow();
  });
});

describe("BoardSettings read from DynamoDB", () => {
  it("strips unknown keys", async () => {
    const { coordinator, put } = await setup();
    await coordinator.putBoard("acme/1", BoardSettings.parse({}), project);
    await put({
      pk: "BOARD#acme/1",
      sk: "BOARD",
      type: "board",
      board: "acme/1",
      settings: { ...BoardSettings.parse({}), retiredKnob: true },
      project,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const [record] = await coordinator.listBoards();
    expect(record.settings).toEqual(BoardSettings.parse({}));
    expect("retiredKnob" in record.settings).toBe(false);
  });

  it("strips unknown keys inside nested objects", async () => {
    const { coordinator, put } = await setup();
    await put({
      pk: "BOARD#acme/1",
      sk: "BOARD",
      type: "board",
      board: "acme/1",
      settings: {
        issues: { sprint: "current", retiredKnob: 1 },
        checkin: { team: "T1", channel: "C1", retiredKnob: 1 },
        plans: { labels: ["security"], retiredKnob: 1 },
        workflow: { name: "flow", columns: {}, retiredKnob: 1 },
      },
      project,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const [record] = await coordinator.listBoards();
    const { issues, checkin, plans, workflow } = record.settings;
    expect(issues.sprint).toBe("current");
    expect("retiredKnob" in issues).toBe(false);
    expect(checkin).toEqual({ team: "T1", channel: "C1", enabled: true });
    expect(plans).toEqual({ labels: ["security"] });
    expect(workflow).toEqual({ name: "flow", columns: {} });
  });

  it("strips unknown column states", async () => {
    const { coordinator, put } = await setup();
    await put({
      pk: "BOARD#acme/1",
      sk: "BOARD",
      type: "board",
      board: "acme/1",
      settings: { columns: { retiredState: "Gone", ...goodColumns } },
      project,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const [record] = await coordinator.listBoards();
    expect(record.board).toBe("acme/1");
    expect("retiredState" in record.settings.columns).toBe(false);
    expect(record.settings.columns).toEqual(goodColumns);
    expect(() =>
      BoardSettings.parse({ columns: { retiredState: "Gone" } }),
    ).toThrow();
  });

  it("skips a board with invalid known keys and lists the rest", async () => {
    const { coordinator, put } = await setup();
    const row = (board: string, settings: unknown) => ({
      pk: `BOARD#${board}`,
      sk: "BOARD",
      type: "board",
      board,
      settings,
      project,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await put(row("acme/1", BoardSettings.parse({})));
    await put(row("acme/2", { columns: "nope" }));
    const records = await coordinator.listBoards();
    expect(records.map((r) => r.board)).toEqual(["acme/1"]);
  });

  it("is still strict for writes", () => {
    expect(() => BoardSettings.parse({ retiredKnob: 1 })).toThrow();
    for (const nested of [
      { issues: { retiredKnob: 1 } },
      { checkin: { team: "T1", channel: "C1", retiredKnob: 1 } },
      { plans: { retiredKnob: 1 } },
      { workflow: { name: "flow", retiredKnob: 1 } },
    ]) {
      expect(() => BoardSettings.parse(nested)).toThrow();
    }
  });
});
