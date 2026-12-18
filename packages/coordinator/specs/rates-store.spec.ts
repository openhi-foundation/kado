import type { TokenRates } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createDocumentClient,
  createTable,
  DynamoRatesStore,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  type DynamoDbLocal,
} from "../src";

let dynamo: DynamoDbLocal;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const SONNET: TokenRates = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};
const OPUS: TokenRates = {
  input: 15,
  output: 75,
  cacheRead: 1.5,
  cacheWrite: 18.75,
};

let tables = 0;

const open = async () => {
  const tableName = `kado-rates-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  return {
    a: new DynamoRatesStore(client, tableName),
    b: new DynamoRatesStore(client, tableName),
  };
};

describe("DynamoRatesStore", () => {
  it("loads nothing for a region never saved, then round trips", async () => {
    const { a } = await open();
    expect(await a.load("us-east-1")).toBeUndefined();
    await a.save("us-east-1", "us.anthropic.claude-sonnet-4-5-v1:0", SONNET);
    expect(await a.load("us-east-1")).toEqual({
      "us.anthropic.claude-sonnet-4-5-v1:0": SONNET,
    });
    expect(await a.load("eu-west-1")).toBeUndefined();
  });

  it("keeps a model another store saved", async () => {
    const { a, b } = await open();
    await a.save("us-east-1", "sonnet", SONNET);
    await b.save("us-east-1", "opus", OPUS);
    await a.save("us-east-1", "sonnet", { ...SONNET, input: 4 });
    expect(await b.load("us-east-1")).toEqual({
      sonnet: { ...SONNET, input: 4 },
      opus: OPUS,
    });
  });
});
