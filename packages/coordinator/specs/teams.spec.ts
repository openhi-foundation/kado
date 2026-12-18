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
import { setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import type { TeamsChatDeps, TeamsActivity, TeamsMessage } from "../src/teams";
import { chatRace, memoryChats } from "./chat-race";
import { DO_IT, Proposals } from "../src/assistant/proposals";
import type { KadoOrgScope } from "../src/kado-orgs";
import { orgOfOne } from "../src/kado-orgs";
import {
  StaticTeamsDirectory,
  TeamsChat,
  TeamsNotices,
  TeamsOutbound,
  teamsConnector,
} from "../src/teams";

const TENANT = "11111111-1111-1111-1111-111111111111";
const AAD = "a1b2c3d4-0000-4000-8000-00000000a002";
// Assembled so the literal isn't a token in this file.
const GITHUB_TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
const scope: KadoOrgScope = orgOfOne("acme");

const activity = (over: Partial<TeamsActivity> = {}): TeamsActivity => ({
  type: "message",
  text: "<at>Kado</at> start work on the login bug",
  from: { aadObjectId: AAD, name: "Sam" },
  conversation: {
    id: "conv-1",
    conversationType: "personal",
    tenantId: TENANT,
  },
  channelData: { tenant: { id: TENANT } },
  ...over,
});

const proposal = (id: string): ProposalRecord => ({
  id,
  team: "T1",
  channel: "teams:t:owner",
  kind: "create_issue",
  payload: {},
  summary: "Open an issue: Fix login",
  threadTs: "conv-1",
  user: "sam",
  createdAt: "2026-10-28T15:00:00Z",
});

const setup = (
  options: {
    chats?: TeamsChatDeps["chats"];
    answer?: string;
    propose?: string;
    role?: "none" | "member";
    mapUser?: boolean;
    mapTenant?: boolean;
    upper?: boolean;
    mayDecide?: boolean;
    decideThrows?: boolean;
    refuseApply?: boolean;
    stop?: "stopped" | "nothing" | "forbidden";
    waiting?: boolean;
  } = {},
) => {
  const mappingKey = (key: string) => (options.upper ? key.toUpperCase() : key);
  const sent: Array<TeamsMessage> = [];
  const turns: Array<string> = [];
  const applied: Array<string> = [];
  const discarded: Array<string> = [];
  const decided: Array<string> = [];
  const { stored, chats: localChats } = memoryChats();
  const { chats = localChats } = options;
  const outbound = new TeamsOutbound({
    send: async (_to, message) => {
      sent.push(message);
    },
  });
  const stops: Array<string> = [];
  const chat = new TeamsChat({
    directory: new StaticTeamsDirectory({
      tenants:
        options.mapTenant === false ? {} : { [mappingKey(TENANT)]: "acme" },
      users:
        options.mapUser === false
          ? {}
          : { [mappingKey(`${TENANT}/${AAD}`)]: "sam" },
    }),
    outbound,
    orgs: { resolve: async () => scope },
    chats,
    role: async () => options.role ?? "member",
    answer: async ({ context, turnId }) => {
      turns.push(turnId);
      if (options.propose) {
        await context.post("Open an issue: Fix login", [
          {
            type: "actions",
            elements: [{ action_id: DO_IT, value: options.propose }],
          },
        ]);
      }
      return { kind: "answered", text: options.answer ?? "On it." };
    },
    proposals: {
      apply: async (id) => {
        applied.push(id);
        return {
          proposal: proposal(id),
          result: options.refuseApply
            ? "Not done: you can't write here."
            : `Applied ${id}.`,
        };
      },
      discard: async (id) => {
        discarded.push(id);
        return proposal(id);
      },
    },
    control: {
      cancel: async () => {
        stops.push("stop");
        return options.stop ?? "stopped";
      },
    },
    decisions: {
      owns: async (key) => key.startsWith("acme/"),
      pending: async () =>
        options.waiting === false
          ? undefined
          : { key: "acme/1#run", outcomes: ["ship", "needs-work"] },
      mayDecide: async () => options.mayDecide !== false,
      decide: async (key, outcome) => {
        if (options.decideThrows) {
          throw new Error("boom");
        }
        decided.push(`${key}:${outcome}`);
      },
    },
  });
  return {
    chat,
    turns,
    stored,
    sent,
    applied,
    discarded,
    decided,
    stops,
    outbound,
  };
};

describe("Teams connector", () => {
  it("is a connector of its own that adds nothing to the core", () => {
    expect(teamsConnector.id).toBe("teams");
    expect(teamsConnector.ingress?.kind).toBe("webhook");
  });
});

describe("Teams chat persistence", () => {
  const raceChatTurns = chatRace({ beforeAll, afterAll });

  it("retains concurrent Teams turns without resending or saving held text", async () => {
    await raceChatTurns(
      `teams:${TENANT}:conv-1`,
      [
        ["@sam: file it", "On it."],
        ["@sam: show it", "(a reply was held and not sent)"],
      ],
      async (chats) => {
        const normal = setup({ chats });
        const held = setup({ chats, answer: `the token is ${GITHUB_TOKEN}` });
        await Promise.all([
          normal.chat.handle(activity({ text: "file it" })),
          held.chat.handle(activity({ text: "show it" })),
        ]);
        expect(normal.turns).toHaveLength(1);
        expect(held.turns).toHaveLength(1);
        expect(normal.sent).toHaveLength(1);
        expect(held.sent).toHaveLength(1);
        expect(held.sent[0].text).toContain("held a message");
      },
    );
  });
});

describe("mapping tenants and users to Kado orgs", () => {
  it("answers a mapped person in a DM", async () => {
    const { chat, sent } = setup();
    expect(await chat.handle(activity())).toEqual({ kind: "answered" });
    expect(sent[0].text).toBe("On it.");
  });

  it("answers in a channel too", async () => {
    const { chat } = setup();
    const r = await chat.handle(
      activity({
        conversation: {
          id: "ch",
          conversationType: "channel",
          tenantId: TENANT,
        },
      }),
    );
    expect(r.kind).toBe("answered");
  });

  it("refuses an unmapped tenant", async () => {
    const { chat, sent } = setup({ mapTenant: false });
    const r = await chat.handle(activity());
    expect(r.kind).toBe("refused");
    expect(sent[0].text).toContain("isn't connected");
  });

  it("refuses a tenant that isn't the mapped one", async () => {
    const { chat } = setup();
    const other = "a1b2c3d4-0000-4000-8000-00000000a099";
    const r = await chat.handle(
      activity({
        channelData: { tenant: { id: other } },
        conversation: { id: "c", tenantId: other },
      }),
    );
    expect(r.kind).toBe("refused");
  });

  it("refuses an activity whose two tenant ids disagree", async () => {
    const { chat, sent } = setup();
    const other = "a1b2c3d4-0000-4000-8000-00000000a099";
    const r = await chat.handle(
      activity({
        channelData: { tenant: { id: other } },
        conversation: { id: "c", tenantId: TENANT },
      }),
    );
    expect(r.kind).toBe("refused");
    expect(sent.at(-1)?.text).not.toBe("On it.");
  });

  it("finds a tenant and user an admin mapped in uppercase", async () => {
    const { chat } = setup({ upper: true });
    expect((await chat.handle(activity())).kind).toBe("answered");
  });

  it("refuses an unmapped user and never asks the assistant", async () => {
    const { chat, sent } = setup({ mapUser: false });
    const r = await chat.handle(activity());
    expect(r.kind).toBe("refused");
    expect(sent[0].text).toContain("isn't linked");
  });

  it("refuses a mapped user who isn't in the org", async () => {
    const { chat } = setup({ role: "none" });
    expect((await chat.handle(activity())).kind).toBe("refused");
  });
});

describe("approvals", () => {
  it("posts a proposal with Approve and Reject and applies nothing yet", async () => {
    const { chat, sent, applied } = setup({ propose: "prp_1" });
    await chat.handle(activity());
    expect(sent[1].card?.actions).toEqual([
      expect.objectContaining({ title: "Approve" }),
      expect.objectContaining({ title: "Reject" }),
    ]);
    expect(applied).toEqual([]);
  });

  it("applies only after Approve", async () => {
    const { chat, applied, sent } = setup();
    const r = await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_approve", id: "prp_1" },
      }),
    );
    expect(r.kind).toBe("applied");
    expect(applied).toEqual(["prp_1"]);
    expect(sent[0].text).toBe("Applied prp_1.");
  });

  it("reports a refused proposal as refused, not applied", async () => {
    const { chat, sent } = setup({ refuseApply: true });
    const r = await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_approve", id: "prp_1" },
      }),
    );
    expect(r.kind).toBe("refused");
    expect(sent[0].text).toBe("Not done: you can't write here.");
  });

  it("drops a rejected proposal without applying it", async () => {
    const { chat, applied, discarded } = setup();
    await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_reject", id: "prp_1" },
      }),
    );
    expect(discarded).toEqual(["prp_1"]);
    expect(applied).toEqual([]);
  });

  it("leaves a proposal for its owner when someone else rejects it", async () => {
    const kept = new Map([["prp_9", proposal("prp_9")]]);
    const coordinator = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: "http://127.0.0.1:1",
      }),
      tableName: "chat",
      artifacts: new FileArtifactStore(tmpdir()),
    });
    coordinator.takeProposal = async (id, only) => {
      const record = kept.get(id);
      if (!record) {
        return undefined;
      }
      const { team, channel = record.channel } = only ?? record;
      if (!Bun.deepMatch({ team, channel }, record)) {
        return undefined;
      }
      kept.delete(id);
      return record;
    };
    coordinator.putProposal = async () => {
      throw new Error("must not be put back");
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
    const proposals = new Proposals(coordinator, github, boards);
    expect(await proposals.discard("prp_9", "T1", "teams:t:other")).toBe(
      undefined,
    );
    expect(kept.has("prp_9")).toBe(true);
    expect(
      await proposals.discard("prp_9", "T1", "teams:t:owner"),
    ).toBeTruthy();
    expect(kept.has("prp_9")).toBe(false);
  });

  it("refuses a decision from someone the workflow doesn't allow", async () => {
    const { chat, decided } = setup({ mayDecide: false });
    const r = await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_decide", key: "acme/1#run", outcome: "ship" },
      }),
    );
    expect(r.kind).toBe("refused");
    expect(decided).toEqual([]);
  });

  it("tells someone the workflow doesn't allow that it isn't theirs to decide, not that only members can", async () => {
    const { chat, sent } = setup({ mayDecide: false });
    await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_decide", key: "acme/1#run", outcome: "ship" },
      }),
    );
    const said = JSON.stringify(sent);
    expect(said).toContain("aren't one of the people who can decide");
    expect(said).not.toContain("Only members");
  });

  it("says a decision couldn't be recorded when recording throws", async () => {
    const { chat, sent } = setup({ decideThrows: true });
    const r = await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_decide", key: "acme/1#run", outcome: "ship" },
      }),
    );
    expect(r.kind).toBe("refused");
    expect(JSON.stringify(sent)).toContain(
      "That decision couldn't be recorded.",
    );
  });

  it("stops work on plain 'cancel' through the core, as GitHub and Slack do", async () => {
    const { chat, sent, stops } = setup({ answer: "assistant reached" });
    await chat.handle(activity({ text: "<at>Kado</at> cancel" }));
    expect(stops).toEqual(["stop"]);
    expect(JSON.stringify(sent)).toContain("Stopping.");
    expect(JSON.stringify(sent)).not.toContain("assistant reached");
  });

  it("refuses a stop when nothing is running or it isn't theirs to stop", async () => {
    const a = setup({ stop: "nothing" });
    await a.chat.handle(activity({ text: "stop" }));
    expect(JSON.stringify(a.sent)).toContain(
      "Nothing of mine is running here.",
    );
    const b = setup({ stop: "forbidden" });
    await b.chat.handle(activity({ text: "stop" }));
    expect(JSON.stringify(b.sent)).toContain("Only whoever asked for this");
  });

  it("records a spoken workflow outcome from the run's pending outcomes", async () => {
    const { chat, decided, sent } = setup();
    await chat.handle(activity({ text: "<at>Kado</at> needs-work: tests" }));
    expect(decided).toEqual(["acme/1#run:needs-work"]);
    expect(JSON.stringify(sent)).toContain('Recorded \\"needs-work\\"');
  });

  it("sends plain text on to the assistant when no run waits", async () => {
    const { chat, decided, sent } = setup({
      waiting: false,
      answer: "assistant reached",
    });
    await chat.handle(activity({ text: "needs-work: tests" }));
    expect(decided).toEqual([]);
    expect(JSON.stringify(sent)).toContain("assistant reached");
  });

  it("refuses an unmapped person's Approve", async () => {
    const { chat, applied } = setup({ mapUser: false });
    const r = await chat.handle(
      activity({
        text: undefined,
        value: { kado: "kado_approve", id: "prp_1" },
      }),
    );
    expect(r.kind).toBe("refused");
    expect(applied).toEqual([]);
  });

  it("decides a workflow run of the org, and not another's", async () => {
    const { chat, decided } = setup();
    const press = (key: string) =>
      chat.handle(
        activity({
          text: undefined,
          value: { kado: "kado_decide", key, outcome: "approve" },
        }),
      );
    expect((await press("acme/run-1")).kind).toBe("decided");
    expect((await press("other/run-2")).kind).toBe("refused");
    expect(decided).toEqual(["acme/run-1:approve"]);
  });
});

describe("outbound scanning", () => {
  it("never saves a held reply to the chat history", async () => {
    const { chat, stored } = setup({ answer: `the token is ${GITHUB_TOKEN}` });
    await chat.handle(activity());
    expect(JSON.stringify([...stored.values()])).not.toContain(GITHUB_TOKEN);
    expect(stored.size).toBe(1);
  });

  it("refuses a serviceUrl that isn't a Bot Framework host", async () => {
    const { chat, sent } = setup();
    for (const serviceUrl of [
      "https://evil.example.com/",
      "http://smba.trafficmanager.net/emea/",
      "https://169.254.169.254/",
    ]) {
      const result = await chat.handle(activity({ serviceUrl }));
      expect(result.kind).toBe("refused");
    }
    expect(sent).toHaveLength(0);
  });

  it("blocks a decoy it is given", async () => {
    const sent: Array<TeamsMessage> = [];
    const out = new TeamsOutbound(
      { send: async (_t, m) => void sent.push(m) },
      () => [],
      () => ["decoy-value-1234567890"],
    );
    await expect(
      out.send(
        { tenantId: TENANT, conversationId: "c" },
        { text: "x decoy-value-1234567890" },
      ),
    ).rejects.toThrow();
    expect(sent[0].text).not.toContain("decoy-value");
  });

  it("blocks a reply with a secret, sending only a notice", async () => {
    const { chat, sent } = setup({ answer: `the token is ${GITHUB_TOKEN}` });
    await chat.handle(activity());
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("held a message");
    expect(JSON.stringify(sent)).not.toContain(GITHUB_TOKEN);
  });

  it("blocks a secret hidden in a card", async () => {
    const { outbound, sent } = setup();
    const to = { tenantId: TENANT, conversationId: "c" };
    await expect(
      new TeamsNotices(outbound).checkin(to, "acme/1", GITHUB_TOKEN),
    ).rejects.toThrow("GitHub token");
    expect(JSON.stringify(sent)).not.toContain(GITHUB_TOKEN);
  });

  it("blocks a run's own secret value", async () => {
    const sent: Array<TeamsMessage> = [];
    const out = new TeamsOutbound(
      { send: async (_t, m) => void sent.push(m) },
      () => ["hunter2-login-pw"],
    );
    await expect(
      out.send(
        { tenantId: TENANT, conversationId: "c" },
        { text: "pw hunter2-login-pw" },
      ),
    ).rejects.toThrow();
    expect(sent[0].text).not.toContain("hunter2");
  });

  it("delivers check-ins and questions", async () => {
    const { outbound, sent } = setup();
    const to = { tenantId: TENANT, conversationId: "c" };
    const notices = new TeamsNotices(outbound);
    await notices.checkin(to, "acme/1", "Two cards are stuck.");
    await notices.question(to, "acme/api#4", "Which region?");
    expect(sent.map((m) => m.text)).toEqual([
      "Check-in on acme/1\nTwo cards are stuck.",
      "A question on acme/api#4\nWhich region?",
    ]);
  });
});
