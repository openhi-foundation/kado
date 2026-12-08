import { describe, expect, it } from "bun:test";
import type { AssistantContext } from "../src/assistant/assistant";
import type { ChatModel } from "../src/assistant/model";
import { CoordinatorTurns } from "../src/assistant/turn";
import type { Coordinator } from "../src/coordinator";

const run = async (text: string, surface: AssistantContext["surface"]) => {
  const systems: Array<string> = [];
  const model: ChatModel = {
    modelId: "m",
    converse: async (request) => {
      systems.push(String(request.system));
      return {
        message: { role: "assistant", content: [{ text: "ok" }] },
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const turns = new CoordinatorTurns({
    coordinator: {
      budgetReached: async () => false,
      countTurnSpend: async () => true,
    } as unknown as Coordinator,
    tools: [],
    model: async () => model,
    system: async () => "You are Kado.",
    pm: async () => "File small fixes on one card.",
  });
  await turns.answer({
    context: { surface } as AssistantContext,
    owner: "acme",
    messages: [{ role: "user", content: [{ text }] }],
    turnId: "t1",
  });
  return systems[0] ?? "";
};

describe("the PM's card rules", () => {
  it("reach every turn on every surface", async () => {
    for (const surface of ["slack", "github", "cli"] as const) {
      expect(await run("file a card for X", surface)).toContain(
        "File small fixes on one card.",
      );
      expect(await run("make a card for X", surface)).toContain(
        "File small fixes on one card.",
      );
      expect(await run("what is on the board?", surface)).toContain(
        "File small fixes on one card.",
      );
    }
  });
});
