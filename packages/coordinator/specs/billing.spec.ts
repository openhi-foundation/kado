import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
} from "../src";
import type { DynamoDbLocal } from "../src";
import { costExplorerBill, creditExclusion } from "../src/billing";
import { dayGap } from "../src/budget";

describe("costExplorerBill", () => {
  const group = (service: string, amount: string) => ({
    Keys: [service],
    Metrics: { UnblendedCost: { Amount: amount } },
  });
  const client = (estimated: boolean, requests: Array<any> = []) =>
    ({
      send: async (command: any) => {
        requests.push(command.input);
        return {
          ResultsByTime: [
            {
              Estimated: estimated,
              Groups: [
                group("Claude Sonnet 4.5 (Amazon Bedrock Edition)", "12.5"),
                group("Claude Haiku 4.5 (Amazon Bedrock Edition)", "2"),
                // Not Claude: the image model, and other services.
                group("Amazon Bedrock", "40"),
                group("Amazon Nova Canvas (Amazon Bedrock Edition)", "9"),
                group("Amazon Elastic Compute Cloud - Compute", "100"),
              ],
            },
          ],
        };
      },
    }) as any;
  const now = () => new Date("2026-11-20T10:00:00Z");

  it("adds the Claude models' Bedrock charges, month to date, and nothing else", async () => {
    const requests: Array<any> = [];
    expect(
      await costExplorerBill(client(false, requests), now)("2026-11"),
    ).toBe(14.5);
    expect(requests[0].TimePeriod).toEqual({
      Start: "2026-11-01",
      End: "2026-11-21",
    });
  });

  it("accepts the estimate Cost Explorer gives for the open month", async () => {
    expect(await costExplorerBill(client(true), now)("2026-11")).toBe(14.5);
  });

  it("ends a finished month at its last day", async () => {
    const requests: Array<any> = [];
    await costExplorerBill(
      client(false, requests),
      () => new Date("2026-12-02T01:00:00Z"),
    )("2026-11");
    expect(requests[0].TimePeriod).toEqual({
      Start: "2026-11-01",
      End: "2026-12-01",
    });
  });

  it("queries gross spend, excluding credit records", async () => {
    const requests: Array<any> = [];
    await costExplorerBill(client(false, requests), now)("2026-11");
    expect(requests[0].Filter).toEqual({
      Not: { Dimensions: { Key: "RECORD_TYPE", Values: ["Credit"] } },
    });
  });

  it("reports no mismatch for a credit-covered account when Kado tracked the gross", async () => {
    const gross = 14.5;
    const covered = {
      send: async (command: any) => {
        // Net of credits the Claude lines are $0; gross they are the usage.
        const excludesCredit =
          JSON.stringify(command.input.Filter) ===
          JSON.stringify(creditExclusion);
        return {
          ResultsByTime: [
            {
              Estimated: false,
              Groups: [
                group(
                  "Claude Sonnet 4.5 (Amazon Bedrock Edition)",
                  excludesCredit ? String(gross) : "0",
                ),
              ],
            },
          ],
        };
      },
    } as any;
    const bill = (await costExplorerBill(covered, now)("2026-11"))!;
    expect(bill).toBe(gross);
    expect(dayGap(gross, bill).exceeded).toBe(false);
  });
});

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const attachLockContentionSignal = (
  client: ReturnType<typeof createDocumentClient>,
  onContended: () => void,
) => {
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        if (
          context.commandName === "PutItemCommand" &&
          error instanceof Error &&
          error.name === "ConditionalCheckFailedException"
        ) {
          onContended();
        }

        throw error;
      }
    },
    { step: "initialize", name: "lock-contention-signal" },
  );
};

const setupReconcileCoordinator = async () => {
  const tableName = `kado-billing-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const now = new Date("2026-11-21T09:00:00.000Z");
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
    now: () => now,
  });

  await coordinator.countModelCall("acme", "test", { costUsd: 100 });

  return { coordinator, client };
};

describe("reconcileMonth lock serialization", () => {
  it("serializes concurrent reconcileSpend calls per month so the provider bill is only checked once", async () => {
    const { coordinator, client } = await setupReconcileCoordinator();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const contended = Promise.withResolvers<void>();
    attachLockContentionSignal(client, () => contended.resolve());
    let billCalls = 0;

    const bill = async () => {
      billCalls += 1;
      entered.resolve();
      await release.promise;

      return 130;
    };

    const first = coordinator.reconcileSpend(bill);
    await entered.promise;

    const second = coordinator.reconcileSpend(bill);
    await contended.promise;
    expect(billCalls).toBe(1);

    release.resolve();
    const [firstGaps, secondGaps] = await Promise.all([first, second]);

    expect(billCalls).toBe(1);
    expect(firstGaps).toMatchObject([
      { month: "2026-11", kadoUsd: 100, billUsd: 130, exceeded: true },
    ]);
    expect(secondGaps).toEqual([]);
    expect(await coordinator.orgSpend("acme")).toMatchObject({ costUsd: 130 });
  });

  it("releases the month lock if reconciliation throws so a concurrent caller can proceed", async () => {
    const { coordinator, client } = await setupReconcileCoordinator();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const contended = Promise.withResolvers<void>();
    attachLockContentionSignal(client, () => contended.resolve());

    const first = coordinator.reconcileSpend(async () => {
      entered.resolve();
      await release.promise;
      throw new Error("cost explorer down");
    });

    await entered.promise;
    const second = coordinator.reconcileSpend(async () => 130);
    await contended.promise;
    release.resolve();

    await expect(first).rejects.toThrow(/cost explorer down/);
    expect(await second).toMatchObject([
      { month: "2026-11", kadoUsd: 100, billUsd: 130, exceeded: true },
    ]);
  });
});
