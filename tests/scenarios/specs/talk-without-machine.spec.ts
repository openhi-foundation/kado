import {
  conversationOf,
  CoordinatorTurns,
  IngressProcessor,
  IntegrationRegistry,
  SlackIntegration,
  SlackReplies,
  type ChatModel,
  type DynamoDbLocal,
  type Proposals,
  type SlackApi,
  type SlackInstall,
  type Tool,
} from "@kado/coordinator";
import { PoolSettings } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { sharedDynamo, startStack, type Stack } from "../src";

/**
 * A Slack turn that needs only Kado's own tools is answered in the
 * coordinator while it processes the event: no machine starts, nothing
 * waits in the pool's queue, and the thread has its answer at once.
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

describe("talking with Kado without a machine", () => {
  it("opens an issue asked for in Slack, with no worker anywhere", async () => {
    stack = await startStack(dynamo, {
      rates: async () => ({
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
      }),
    });
    const c = stack.coordinator.coordinator;
    await c.putSlackWorkspace("T1", { owners: ["acme"] });
    // The organization has a pool, but no machine has started in it.
    await c.pools.put("acme", PoolSettings.parse({ mode: "on-demand" }));
    await c.pools.assignOwner("acme", "acme");

    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    let ts = 0;
    const api = {
      call: async (
        method: string,
        _token: string,
        args: Record<string, unknown>,
      ) => {
        calls.push({ method, args });
        if (method === "users.info") {
          return { user: { id: "U1", team_id: "T1", real_name: "Alice" } };
        }
        if (method === "chat.postMessage") return { ts: `9.${++ts}` };
        return {};
      },
    } as unknown as SlackApi;
    const install: SlackInstall = {
      team: "T1",
      botToken: "xoxb-test",
      botUserId: "UBOT",
      installedAt: "2026-11-01T00:00:00.000Z",
    };
    const installs = { get: async () => install, put: async () => undefined };

    const opened: Array<string> = [];
    const tools: Array<Tool> = [
      {
        spec: {
          name: "create_issue",
          description: "Open an issue.",
          inputSchema: { type: "object" },
        },
        run: async (input) => {
          opened.push(`${String(input.repository)}: ${String(input.title)}`);
          return {
            done: "Opened acme/app#7 (https://example.com/acme/app/issues/7)",
          };
        },
      },
    ];
    // The model calls the tool, then answers.
    const replies = [
      {
        message: {
          role: "assistant" as const,
          content: [
            {
              toolUse: {
                toolUseId: "t1",
                name: "create_issue",
                input: { repository: "acme/app", title: "Export to CSV" },
              },
            },
          ],
        },
        stopReason: "tool_use",
        usage: { inputTokens: 2_000, outputTokens: 50 },
      },
      {
        message: {
          role: "assistant" as const,
          content: [{ text: "Opened acme/app#7, Export to CSV." }],
        },
        stopReason: "end_turn",
        usage: { inputTokens: 2_500, outputTokens: 40 },
      },
    ];
    const model: ChatModel = {
      modelId: "us.anthropic.claude-sonnet-5-5",
      converse: async () => replies.shift()!,
    };
    const router: ChatModel = {
      converse: async () => ({
        message: {
          role: "assistant",
          content: [
            { text: '{"intent":"talk","tier":"small","machine":false}' },
          ],
        },
        stopReason: "end_turn",
      }),
    };
    const turns = new CoordinatorTurns({
      coordinator: c,
      tools,
      model: async () => model,
      system: async () => "You are Kado.",
    });
    const slack = new SlackIntegration(
      { signingSecret: "s", clientId: "c", clientSecret: "s" },
      installs,
      c,
      new SlackReplies(c, installs, api),
      undefined,
      api,
      () => undefined,
      () => new Date(),
      undefined,
      undefined,
      {
        proposals: {} as Proposals,
        router: async () => router,
        instructions: async () => "",
        answer: (args) => turns.answer(args),
      },
    );

    // The event goes through ingress as it would from the queue.
    const processed = await new IngressProcessor(
      c,
      new IntegrationRegistry([slack]),
    ).process([
      {
        messageId: "m1",
        body: JSON.stringify({
          source: "slack",
          deliveryId: "Ev1",
          receivedAt: "2026-11-11T12:00:00.000Z",
          payload: {
            type: "event_callback",
            event_id: "Ev1",
            team_id: "T1",
            event: {
              type: "app_mention",
              user: "U1",
              text: "<@UBOT> create an issue in acme/app to export to CSV",
              channel: "C1",
              ts: "100.1",
            },
          },
        }),
      },
    ]);
    expect(processed.batchItemFailures).toEqual([]);

    expect(opened).toEqual(["acme/app: Export to CSV"]);
    // Nothing for a machine: no task, no queue, no container to start.
    expect(await c.listAssignments()).toEqual([]);
    expect(await c.pools.queuedCount("acme")).toBe(0);
    // The thread's working line became the answer.
    expect(
      calls.find((call) => call.method === "chat.update")?.args,
    ).toMatchObject({
      channel: "C1",
      ts: "9.1",
      text: "Opened <https://github.com/acme/app/issues/7|acme/app#7>, Export to CSV.",
    });
    const chat = await c.getChat(
      conversationOf({ team: "T1", channel: "C1", threadTs: "100.1" }),
    );
    expect(chat?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    // The turn counts toward the organization's spend.
    const spend = await c.orgSpend("acme");
    expect(spend.runs).toBe(1);
    expect(spend.costUsd).toBeGreaterThan(0);
  }, 60_000);
});
