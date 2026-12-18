import { tmpdir } from "node:os";
import {
  AssistantGitHub,
  Coordinator,
  createDocumentClient,
  FileArtifactStore,
  GitHubApp,
  GitHubBoards,
  LOCAL_AWS_CONFIG,
  RepositoryAccess,
} from "../src";
import type { ProposalRecord } from "../src/coordinator";
import { afterAll, beforeAll, describe, expect, it, jest } from "bun:test";
import type { CliChatDeps } from "../src/cli-chat";
import {
  API_GATEWAY_MAX_MS,
  CHAT_TURN_MS,
  chatDeadline,
  CliChat,
} from "../src/cli-chat";
import { Proposals } from "../src/assistant/proposals";
import { ACTING_GRACE_MS, CoordinatorTurns } from "../src/assistant/turn";
import { CoordinatorError } from "../src/errors";
import type { KadoOrgScope } from "../src/kado-orgs";
import { chatRace, memoryChats } from "./chat-race";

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

const proposal = (id: string): ProposalRecord => ({
  id,
  team: "",
  channel: "cli:sam:acme",
  kind: "channel_default",
  payload: { repository: "acme-co/app" },
  summary: "Use acme-co/app",
  threadTs: "",
  user: "cli:sam",
  createdAt: "2026-10-28T15:00:00Z",
});
const chatCoordinator = () =>
  new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: "http://127.0.0.1:1",
    }),
    tableName: "chat",
    artifacts: new FileArtifactStore(tmpdir()),
  });

const setup = (
  answer?: CliChatDeps["answer"],
  chats: CliChatDeps["chats"] = memoryChats().chats,
) => {
  const turns: Array<Parameters<CliChatDeps["answer"]>[0]> = [];
  const applied: Array<{ id: string; by: unknown }> = [];
  const chat = new CliChat({
    chats,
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
          proposal: proposal(id),
          result: `Done: ${id}`,
        };
      },
    },
  });
  return { chat, turns, applied };
};

describe("CLI chat persistence", () => {
  const raceChatTurns = chatRace({ beforeAll, afterAll });

  it("retains concurrent chat and confirmation turns without repeating actions", async () => {
    await raceChatTurns(
      "cli:sam:race",
      [
        ["@sam: file it", "On it."],
        ["(confirmed what you proposed)", "Done: prp_1"],
      ],
      async (store) => {
        const { chat, turns, applied } = setup(undefined, store);
        const request = { org: "acme", conversationId: "race" };
        await Promise.all([
          chat.chat("sam", { ...request, message: "file it" }),
          chat.chat("sam", { ...request, confirm: ["prp_1"] }),
        ]);
        expect(turns).toHaveLength(1);
        expect(applied.map(({ id }) => id)).toEqual(["prp_1"]);
      },
    );
  });
});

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
    const started = Promise.withResolvers<void>();
    const coordinator = chatCoordinator();
    coordinator.budgetReached = async () => undefined;
    coordinator.countTurnSpend = async () => true;
    jest.useFakeTimers();
    try {
      const turns = new CoordinatorTurns({
        coordinator,
        tools: [
          {
            spec: {
              name: "board_fields",
              description: "x",
              inputSchema: { type: "object" },
            },
            run: () => {
              started.resolve();
              return new Promise(() => {});
            },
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
      const pending = chat.chat("sam", { org: "acme", message: "file it" });
      await started.promise;
      // The lookup itself must get the full turn, not just MIN_TURN_MS.
      const before = Date.now();
      jest.advanceTimersToNextTimer();
      expect(Date.now() - before).toBe(CHAT_TURN_MS);
      const reply = await pending;
      expect(reply.reply).not.toContain("needs a machine");
      expect(reply.conversationId).toStartWith("cht_");
    } finally {
      jest.useRealTimers();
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
    const context = turns[0].context;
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
    expect(refused).toHaveProperty("code", "forbidden");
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
      by: { login: "sam", owners: ["acme-co"], channel: "cli:sam:acme" },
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

/** A store holding one proposal, made by sam in acme. */
const held = () => {
  const store = new Map([["prp_1", proposal("prp_1")]]);
  const coordinator = chatCoordinator();
  coordinator.takeProposal = async (id) => {
    const saved = store.get(id);
    store.delete(id);
    return saved;
  };
  coordinator.putProposal = async (record) => {
    store.set(record.id, record);
  };
  const app = new GitHubApp({
    appId: "1",
    privateKey: "unused",
    webhookSecret: "unused",
    accountLogin: "kado",
    appSlug: "kado",
    apiUrl: "http://127.0.0.1:1",
  });
  const boards = new GitHubBoards(app, coordinator);
  const github = new AssistantGitHub(
    app,
    coordinator,
    boards,
    new RepositoryAccess(app),
  );
  github.canRead = async () => true;
  const proposals = new Proposals(coordinator, github, boards);
  return { store, proposals };
};
const chatWith = (proposals: Proposals) =>
  new CliChat({
    chats: memoryChats().chats,
    orgs: {
      list: async () => ORGS,
      resolve: async (ref) =>
        ORGS.find((o) => o.id === ref) ?? scope(ref, [ref]),
    },
    role: async (owner, login) =>
      ["acme-co", "beta-inc"].includes(owner) && ["sam", "lee"].includes(login)
        ? "member"
        : "none",
    answer: async () => ({ kind: "answered", text: "" }),
    proposals,
  });

describe("confirming a proposal with the real Proposals", () => {
  it("won't carry out another login's proposal", async () => {
    const { store, proposals } = held();
    const reply = await chatWith(proposals).chat("lee", {
      org: "acme",
      confirm: ["prp_1"],
    });
    expect(reply.reply).toContain("gone already");
    expect(store.has("prp_1")).toBe(true);
  });

  it("won't carry out the same login's proposal from another org", async () => {
    const { store, proposals } = held();
    const reply = await chatWith(proposals).chat("sam", {
      org: "beta",
      confirm: ["prp_1"],
    });
    expect(reply.reply).toContain("gone already");
    expect(store.has("prp_1")).toBe(true);
  });
});
