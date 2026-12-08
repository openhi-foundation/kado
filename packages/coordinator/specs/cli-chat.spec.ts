import { describe, expect, it } from "bun:test";
import type { AssistantContext } from "../src/assistant/assistant";
import type { ChatMessage } from "../src/assistant/model";
import {
  API_GATEWAY_MAX_MS,
  CHAT_TURN_MS,
  chatDeadline,
  CliChat,
  type CliChatDeps,
} from "../src/cli-chat";
import { ACTING_GRACE_MS, CoordinatorTurns } from "../src/assistant/turn";
import { CoordinatorError } from "../src/errors";
import type { KadoOrgScope } from "../src/kado-orgs";

const scope = (id: string, githubOrgs: Array<string>): KadoOrgScope => ({
  id,
  name: id.toUpperCase(),
  seeded: true,
  githubOrgs,
  admins: [],
  migrated: true,
  pk: `ORG#${id}`,
  fallback: [],
});

const ORGS = [scope("acme", ["acme-co"]), scope("beta", ["beta-inc"])];
/** sam belongs to acme; nobody else belongs to anything. */
const MEMBERS: Record<string, Array<string>> = { sam: ["acme-co"] };

const setup = (
  answer?: (
    args: Parameters<CliChatDeps["answer"]>[0],
  ) => ReturnType<CliChatDeps["answer"]>,
) => {
  const chats = new Map<
    string,
    { messages: Array<ChatMessage>; startedBy: string; org?: string }
  >();
  const turns: Array<Parameters<CliChatDeps["answer"]>[0]> = [];
  const applied: Array<{ id: string; by: unknown }> = [];
  const chat = new CliChat({
    chats: {
      getChat: async (c) => chats.get(c),
      putChat: async (c, messages, user, org) => {
        chats.set(c, { messages: [...messages], startedBy: user, org });
      },
    },
    orgs: {
      list: async () => ORGS,
      resolve: async (ref) =>
        ORGS.find((o) => o.id === ref) ?? scope(ref, [ref]),
    },
    role: async (owner, login) =>
      MEMBERS[login]?.includes(owner) ? "member" : "none",
    answer: async (args) => {
      turns.push(args);
      return (
        (await answer?.(args)) ?? {
          kind: "answered",
          text: "On it.",
          acted: [{ tool: "create_issue", what: ["acme-co/app#9"] }],
        }
      );
    },
    proposals: {
      apply: async (id, by) => {
        applied.push({ id, by });
        return {
          proposal: { id } as never,
          result: `Done: ${id}`,
        };
      },
    },
  });
  return { chat, chats, turns, applied };
};

describe("kado chat on the coordinator", () => {
  it("lists the orgs a person belongs to", async () => {
    const { chat } = setup();
    expect((await chat.orgsOf("sam")).map((o) => o.id)).toEqual(["acme"]);
    expect(await chat.orgsOf("nobody")).toEqual([]);
  });

  it("answers one message, with the actions taken and their links", async () => {
    const { chat } = setup();
    const reply = await chat.chat("sam", { org: "acme", message: "file it" });
    expect(reply).toMatchObject({
      org: { id: "acme", name: "ACME" },
      reply: "On it.",
      actions: [{ tool: "create_issue", links: ["acme-co/app#9"] }],
      pending: [],
    });
    expect(reply.conversationId).toStartWith("cht_");
  });

  it("gives a turn CHAT_TURN_MS, ending before API Gateway's 29 second limit", async () => {
    const delays: Array<number> = [];
    const real = globalThis.setTimeout;
    // Fire any long timer at once and note it: the turn's own time limit.
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return real(fn, (ms ?? 0) >= 10_000 ? 0 : ms);
    }) as unknown as typeof setTimeout;
    try {
      const turns = new CoordinatorTurns({
        coordinator: {
          budgetReached: async () => false,
          countTurnSpend: async () => undefined,
        } as never,
        tools: [
          {
            spec: {
              name: "board_fields",
              description: "x",
              inputSchema: { type: "object" },
            },
            run: () => new Promise(() => undefined),
          },
        ],
        model: async () => ({
          modelId: "test",
          converse: async () => ({
            message: {
              role: "assistant",
              content: [
                {
                  toolUse: { toolUseId: "t1", name: "board_fields", input: {} },
                },
              ],
            },
            stopReason: "tool_use",
          }),
        }),
        system: async () => "You are Kado.",
      });
      const { chat } = setup((args) =>
        turns.answer({ ...args, deadline: chatDeadline() }),
      );
      const reply = await chat.chat("sam", { org: "acme", message: "file it" });
      // The turn limit, not MIN_TURN_MS, bounded the tool; it ran out of
      // time rather than being handed to a machine.
      // The deadline is read from the clock, so allow a few ms of drift.
      expect(
        delays.some((d) => d <= CHAT_TURN_MS && d >= CHAT_TURN_MS - 50),
      ).toBe(true);
      expect(reply.reply).not.toContain("needs a machine");
      expect(reply.conversationId).toStartWith("cht_");
    } finally {
      globalThis.setTimeout = real;
    }
    expect(CHAT_TURN_MS + ACTING_GRACE_MS).toBeLessThan(API_GATEWAY_MAX_MS);
  });

  it("answers with its actions and conversation id when the turn runs out of time", async () => {
    const { chat } = setup(async () => ({
      kind: "answered",
      text: "I ran out of steps for one reply, but this is done:",
      stopped: "time",
      acted: [{ tool: "create_issue", what: ["acme-co/app#9"] }],
    }));
    const reply = await chat.chat("sam", { org: "acme", message: "file it" });
    expect(reply.conversationId).toStartWith("cht_");
    expect(reply.actions).toEqual([
      { tool: "create_issue", links: ["acme-co/app#9"] },
    ]);
  });

  it("marks an action that ran out of time as maybe done, with only links in links", async () => {
    const { chat } = setup(async () => ({
      kind: "answered",
      text: "…",
      stopped: "time",
      acted: [
        { tool: "create_issue", what: ["https://x/9"], maybe: true },
        { tool: "comment", what: [], maybe: true },
      ],
    }));
    const reply = await chat.chat("sam", { org: "acme", message: "file it" });
    expect(reply.actions).toEqual([
      { tool: "create_issue", links: ["https://x/9"], maybe: true },
      { tool: "comment", links: [], maybe: true },
    ]);
  });

  it("takes an org by its display name too", async () => {
    const { chat } = setup();
    const reply = await chat.chat("sam", { org: "acme", message: "hi" });
    expect(reply.org.name).toBe("ACME");
    const byName = await chat.chat("sam", { org: "Acme", message: "hi" });
    expect(byName.org.id).toBe("acme");
  });

  it("gives the assistant who is asking, in which org", async () => {
    const { chat, turns } = setup();
    await chat.chat("sam", { org: "acme", message: "file a card for X" });
    const context = turns[0].context as AssistantContext;
    expect(context).toMatchObject({
      login: "sam",
      user: "cli:sam",
      owners: ["acme-co"],
      surface: "cli",
    });
    expect(context.checkin).toBeUndefined();
    expect(JSON.stringify(turns[0].messages)).toContain(
      "@sam: file a card for X",
    );
  });

  it("continues a conversation with its history", async () => {
    const { chat, turns } = setup();
    const first = await chat.chat("sam", { org: "acme", message: "one" });
    await chat.chat("sam", {
      org: "acme",
      message: "two",
      conversationId: first.conversationId,
    });
    expect(turns[1].messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });

  it("refuses to continue a conversation in another org", async () => {
    const { chat } = setup();
    MEMBERS.sam = ["acme-co", "beta-inc"];
    try {
      const first = await chat.chat("sam", { org: "acme", message: "one" });
      await expect(
        chat.chat("sam", {
          org: "beta",
          message: "two",
          conversationId: first.conversationId,
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
    } finally {
      MEMBERS.sam = ["acme-co"];
    }
  });

  it("keeps a conversation to the person who started it", async () => {
    const { chat } = setup();
    MEMBERS.pat = ["acme-co"];
    try {
      const first = await chat.chat("sam", { org: "acme", message: "one" });
      await expect(
        chat.chat("pat", {
          org: "acme",
          message: "peek",
          conversationId: first.conversationId,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      delete MEMBERS.pat;
    }
  });

  it("refuses a person who isn't a member of the org", async () => {
    const { chat, turns } = setup();
    const refused = await chat
      .chat("sam", { org: "beta", message: "hello" })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CoordinatorError);
    expect((refused as CoordinatorError).code).toBe("forbidden");
    await expect(
      chat.chat("stranger", { org: "acme", message: "hello" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(turns).toEqual([]);
  });

  it("holds proposals for a yes and carries them out when confirmed", async () => {
    const { chat, applied } = setup(async (args) => {
      await args.context.post("Move acme-co/app#9 to Ready", [
        {
          type: "actions",
          elements: [{ type: "button", action_id: "kado_do", value: "prp_1" }],
        },
      ]);
      return { kind: "answered", text: "I'd move it." };
    });
    const held = await chat.chat("sam", { org: "acme", message: "move it" });
    expect(held.pending).toEqual([
      { id: "prp_1", summary: "Move acme-co/app#9 to Ready" },
    ]);
    expect(applied).toEqual([]);

    const done = await chat.chat("sam", {
      org: "acme",
      conversationId: held.conversationId,
      confirm: ["prp_1"],
    });
    expect(done.reply).toBe("Done: prp_1");
    expect(applied[0]).toMatchObject({
      id: "prp_1",
      by: { login: "sam", owners: ["acme-co"], channel: "cli:sam" },
    });
  });

  it("says when the turn needs a machine", async () => {
    const { chat } = setup(async () => ({
      kind: "machine",
      reason: "it has to run the tests",
      done: [],
    }));
    const reply = await chat.chat("sam", { org: "acme", message: "run tests" });
    expect(reply.reply).toContain("it has to run the tests");
  });
});
