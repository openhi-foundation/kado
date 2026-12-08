import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  pickOrg,
  readConfig,
  requireSession,
  runChat,
  writeConfig,
  type ChatIo,
  type ChatOrg,
} from "../src/chat";
import { writeSession } from "../src/session";

const acme: ChatOrg = { id: "acme", name: "Acme", githubOrgs: ["acme-co"] };
const beta: ChatOrg = { id: "beta", name: "Beta", githubOrgs: ["beta-inc"] };

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "kado-chat-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

/** A server that answers like the installation: one conversation, one held action. */
const server = (orgs: Array<ChatOrg> = [acme]) => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  return {
    calls,
    call: async <T>(method: string, path: string, body?: any): Promise<T> => {
      calls.push({ method, path, body });
      if (path === "/v1/me/orgs") return { orgs } as T;
      const org = orgs.find((o) => o.id === body.org);
      if (!org) throw new Error(`${body.org} isn't yours`);
      const conversationId = body.conversationId ?? "cht_1";
      if (body.confirm) {
        return {
          conversationId,
          org: { id: org.id, name: org.name },
          reply: `Done: ${body.confirm.join(",")}`,
          actions: [],
          pending: [],
        } as T;
      }
      const holds = /move the card/.test(body.message);
      return {
        conversationId,
        org: { id: org.id, name: org.name },
        reply: `Kado heard: ${body.message}`,
        actions: [{ tool: "create_issue", links: ["acme-co/app#7"] }],
        pending: holds ? [{ id: "prp_1", summary: "Move acme-co/app#7" }] : [],
      } as T;
    },
  };
};

const terminal = (
  answers: Array<string | undefined> = [],
  interactive = false,
) => {
  const out: Array<string> = [];
  const asked: Array<string> = [];
  const io: ChatIo = {
    out: (text) => out.push(text),
    interactive,
    ask: async (question) => {
      asked.push(question);
      return answers.shift();
    },
  };
  return { io, out, asked };
};

describe("kado chat", () => {
  it("refuses to run without a person signed in", async () => {
    await expect(requireSession(home)).rejects.toThrow(
      "not signed in; run kado login",
    );
    await writeSession(
      {
        url: "https://api.example.com",
        token: "kus_x",
        login: "sam",
        expiresAt: "2027-01-01T00:00:00Z",
      },
      home,
    );
    expect((await requireSession(home)).login).toBe("sam");
  });

  it("sends one message and prints the reply, naming the org", async () => {
    const api = server();
    const { io, out } = terminal();
    await runChat({
      client: api,
      options: { message: "file a card for the typo" },
      io,
      home,
      env: {},
    });
    const sent = api.calls.find((c) => c.path === "/v1/me/chat")!;
    expect(sent.body).toMatchObject({
      org: "acme",
      message: "file a card for the typo",
    });
    expect(out.join("\n")).toContain(
      "[Acme] Kado heard: file a card for the typo",
    );
    expect(out.join("\n")).toContain("acme-co/app#7");
  });

  it("continues a conversation with --continue and by id", async () => {
    const api = server();
    await runChat({
      client: api,
      options: { message: "first" },
      io: terminal().io,
      home,
      env: {},
    });
    await runChat({
      client: api,
      options: { message: "second", continue: true },
      io: terminal().io,
      home,
      env: {},
    });
    await runChat({
      client: api,
      options: { message: "third", conversation: "cht_1" },
      io: terminal().io,
      home,
      env: {},
    });
    const chats = api.calls.filter((c) => c.path === "/v1/me/chat");
    expect(chats[0].body.conversationId).toBeUndefined();
    expect(chats[1].body.conversationId).toBe("cht_1");
    expect(chats[2].body.conversationId).toBe("cht_1");
  });

  it("says there is nothing to continue", async () => {
    await expect(
      runChat({
        client: server(),
        options: { message: "hi", continue: true },
        io: terminal().io,
        home,
        env: {},
      }),
    ).rejects.toThrow("no conversation to continue");
  });

  it("holds an action for a yes, and --yes confirms it", async () => {
    const api = server();
    const held = terminal();
    await runChat({
      client: api,
      options: { message: "move the card" },
      io: held.io,
      home,
      env: {},
    });
    expect(held.out.join("\n")).toContain("Move acme-co/app#7");
    expect(held.out.join("\n")).toContain("--yes");
    expect(api.calls.some((c) => c.body?.confirm)).toBe(false);

    const yes = terminal();
    await runChat({
      client: api,
      options: { continue: true, yes: true },
      io: yes.io,
      home,
      env: {},
    });
    expect(api.calls.at(-1)!.body).toMatchObject({
      confirm: ["prp_1"],
      conversationId: "cht_1",
    });
    expect(yes.out.join("\n")).toContain("Done: prp_1");
  });

  it("confirms in the same run with --yes, and asks a person otherwise", async () => {
    const api = server();
    const auto = terminal();
    await runChat({
      client: api,
      options: { message: "move the card", yes: true },
      io: auto.io,
      home,
      env: {},
    });
    expect(api.calls.at(-1)!.body.confirm).toEqual(["prp_1"]);
    expect(auto.asked).toEqual([]);

    const person = terminal(["y"], true);
    await runChat({
      client: api,
      options: { message: "move the card" },
      io: person.io,
      home,
      env: {},
    });
    expect(person.asked[0]).toContain("Acme");
    expect(api.calls.at(-1)!.body.confirm).toEqual(["prp_1"]);
  });

  it("prints JSON with the reply, actions and links", async () => {
    const api = server();
    const { io, out } = terminal();
    await runChat({
      client: api,
      options: { message: "move the card", json: true, yes: true },
      io,
      home,
      env: {},
    });
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toMatchObject({
      conversationId: "cht_1",
      org: { id: "acme", name: "Acme" },
      actions: [{ tool: "create_issue", links: ["acme-co/app#7"] }],
      pending: [],
      confirmed: "Done: prp_1",
    });
  });

  it("holds a conversation in a terminal until the person leaves", async () => {
    const api = server();
    const { io, out } = terminal(["one", "two", "exit"], true);
    await runChat({ client: api, options: {}, io, home, env: {} });
    expect(api.calls.filter((c) => c.path === "/v1/me/chat")).toHaveLength(2);
    expect(out[0]).toContain("acme");
    // The second line continues the conversation the first started.
    expect(api.calls.at(-1)!.body.conversationId).toBe("cht_1");
  });

  it("needs a message when it isn't in a terminal", async () => {
    await expect(
      runChat({
        client: server(),
        options: {},
        io: terminal().io,
        home,
        env: {},
      }),
    ).rejects.toThrow("say what you want");
  });
});

describe("which org", () => {
  const orgs = async () => [acme, beta];

  it("takes --org first", async () => {
    expect(
      await pickOrg({
        flag: "beta",
        env: "acme",
        remoteOwner: "acme-co",
        configured: "acme",
        orgs,
      }),
    ).toEqual({ org: "beta", source: "--org" });
  });

  it("doesn't list the orgs when --org or KADO_ORG says which", async () => {
    const listed = async () => {
      throw new Error("listed");
    };
    expect(await pickOrg({ flag: "beta", orgs: listed })).toEqual({
      org: "beta",
      source: "--org",
    });
    expect(await pickOrg({ env: "beta", orgs: listed })).toEqual({
      org: "beta",
      source: "KADO_ORG",
    });
  });

  it("takes KADO_ORG second", async () => {
    expect(
      await pickOrg({
        env: "beta",
        remoteOwner: "acme-co",
        configured: "acme",
        orgs,
      }),
    ).toEqual({ org: "beta", source: "KADO_ORG" });
  });

  it("takes the current repository's org third, when exactly one matches", async () => {
    expect(
      await pickOrg({ remoteOwner: "beta-inc", configured: "acme", orgs }),
    ).toEqual({ org: "beta", source: "the git remote" });
    // The owner belongs to two of the person's orgs: not a match.
    const shared = { ...beta, githubOrgs: ["acme-co"] };
    expect(
      await pickOrg({
        remoteOwner: "acme-co",
        configured: "beta",
        orgs: async () => [acme, shared],
      }),
    ).toEqual({ org: "beta", source: "kado config" });
  });

  it("takes the saved default fourth", async () => {
    expect(
      await pickOrg({ remoteOwner: "elsewhere", configured: "beta", orgs }),
    ).toEqual({ org: "beta", source: "kado config" });
  });

  it("takes the only org fifth", async () => {
    expect(await pickOrg({ orgs: async () => [acme] })).toEqual({
      org: "acme",
      source: "your only org",
    });
  });

  it("stops and lists the orgs rather than guess", async () => {
    await expect(pickOrg({ orgs })).rejects.toThrow(/acme, beta/);
    await expect(pickOrg({ orgs: async () => [] })).rejects.toThrow(
      "don't belong to any Kado org",
    );
  });

  it("keeps what kado config set org saved", async () => {
    await writeConfig({ org: "beta" }, home);
    expect(await readConfig(home)).toEqual({ org: "beta" });
    const { io, out } = terminal();
    await runChat({
      client: server([acme, beta]),
      options: { message: "hi" },
      io,
      home,
      env: {},
    });
    expect(out.join("\n")).toContain("[Beta]");
  });

  it("stays in a conversation's org unless --org says otherwise", async () => {
    const api = server([acme, beta]);
    await runChat({
      client: api,
      options: { message: "hi", org: "beta" },
      io: terminal().io,
      home,
      env: {},
    });
    await runChat({
      client: api,
      options: { message: "again", continue: true },
      io: terminal().io,
      home,
      env: {},
    });
    expect(api.calls.at(-1)!.body.org).toBe("beta");
  });
});
