import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { FileArtifactStore } from "../src/artifacts";
import type { ChatMessage } from "../src/assistant/model";
import { createDocumentClient } from "../src/client";
import { Coordinator } from "../src/coordinator";
import type { ChatRecord } from "../src/coordinator/domains/chat/conversations";
import { isConditionalFailure } from "../src/errors";
import {
  createTable,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
} from "../src/local/dynamodb-local";

export const memoryChats = () => {
  const stored = new Map<string, ChatRecord>();

  const chats: Pick<Coordinator, "getChat" | "updateChat"> = {
    getChat: async (key) => stored.get(key),
    updateChat: async (...[key, build, user, org]) => {
      const chat = stored.get(key);

      const messages = build(chat);

      if (messages) {
        stored.set(key, {
          ...(chat ?? { startedBy: user, org }),
          messages: [...messages],
        });
      }
    },
  };

  return { stored, chats };
};

const pair = ([question, reply]: [string, string]): Array<ChatMessage> => [
  { role: "user", content: [{ text: question }] },
  { role: "assistant", content: [{ text: reply }] },
];

const syncChatPuts = (client: ReturnType<typeof createDocumentClient>) => {
  // Both writers must have built their conditional puts at the same version.
  let puts = 0;
  let conflicts = 0;

  client.middlewareStack.add(
    (next) => async (args) => {
      if (!("Item" in args.input)) {
        return next(args);
      }

      puts += 1;

      const deadline = Date.now() + 10_000;
      while (puts < 2 && Date.now() < deadline) {
        await delay(5);
      }

      try {
        return await next(args);
      } catch (error) {
        if (isConditionalFailure(error)) {
          conflicts += 1;
        }

        throw error;
      }
    },
    { step: "initialize", name: "raceChatPuts" },
  );

  return () => {
    assert.equal(conflicts, 1);
    assert.equal(puts, 3);
  };
};

export const chatRace = (hooks: {
  beforeAll: (fn: () => Promise<void>, timeout?: number) => void;
  afterAll: (fn: () => Promise<void>) => void;
}) => {
  let dynamo: Awaited<ReturnType<typeof startDynamoDbLocal>>;
  let client: ReturnType<typeof createDocumentClient>;
  let coordinator: Coordinator;

  hooks.beforeAll(async () => {
    dynamo = await startDynamoDbLocal();
    const { endpoint } = dynamo;
    const tableName = `kado-chat-${crypto.randomUUID()}`;

    await createTable(endpoint, tableName);
    client = createDocumentClient({ ...LOCAL_AWS_CONFIG, endpoint });
    coordinator = new Coordinator({
      client,
      tableName,
      artifacts: new FileArtifactStore(tmpdir()),
    });
  }, 120_000);

  hooks.afterAll(async () => {
    client?.destroy();
    await dynamo?.stop();
  });

  return async (
    conversation: string,
    turns: [[string, string], [string, string]],
    run: (coordinator: Coordinator) => Promise<void>,
  ) => {
    const history = pair(["original", "answer"]);

    await coordinator.putChat(conversation, history, "starter", "acme");
    const expectRetry = syncChatPuts(client);

    await run(coordinator);
    expectRetry();

    const saved = await coordinator.getChat(conversation);
    const [first, second] = turns.map(pair);

    assert.equal(saved?.startedBy, "starter");
    assert.equal(saved?.org, "acme");
    const serialized = JSON.stringify(saved?.messages ?? []);
    const valid = [
      JSON.stringify([...history, ...first, ...second]),
      JSON.stringify([...history, ...second, ...first]),
    ];
    assert.ok(valid.includes(serialized));
  };
};
