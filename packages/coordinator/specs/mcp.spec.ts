import { makeDecoys, setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import type { CliChatReply } from "../src/cli-chat";
import { CoordinatorError } from "../src/errors";
import { MCP_MAX_BODY, McpServer, type McpAudit } from "../src/mcp";
import { Router } from "../src/router";

const setup = (reply: Partial<CliChatReply> = {}, limit = 30) => {
  const calls: Array<{ login: string; request: Record<string, unknown> }> = [];
  const audits: Array<McpAudit> = [];
  const server = new McpServer({
    chat: {
      orgsOf: async () => [],
      chat: async (login, request) => {
        calls.push({ login, request: { ...request } });
        if (request.org === "other") {
          throw new CoordinatorError("forbidden", `${login} isn't a member`);
        }
        return {
          conversationId: "cht_1",
          org: { id: "acme", name: "ACME" },
          reply: "ok",
          actions: [],
          pending: [],
          ...reply,
        };
      },
    },
    audit: (a) => audits.push(a),
    limit,
  });
  return { server, calls, audits };
};

const rpc = (method: string, params?: unknown, id: number | undefined = 1) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const call = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args });

describe("MCP server", () => {
  it("initializes and lists tools without a merge tool", async () => {
    const { server } = setup();
    const init = (await server.handle("sam", rpc("initialize"))) as any;
    expect(init.result.serverInfo.name).toBe("kado");
    const list = (await server.handle("sam", rpc("tools/list"))) as any;
    const names = list.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("review_proposal");
    expect(names).not.toContain("merge");
    expect(names).not.toContain("workflows_show");
    expect(names).not.toContain("workflows_set");
    expect(names).toHaveLength(9);
  });

  it("answers a notification with nothing", async () => {
    const { server } = setup();
    expect(
      await server.handle(
        "sam",
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ),
    ).toBeUndefined();
  });

  it("asks as the caller and quotes what they typed", async () => {
    const { server, calls } = setup();
    await server.handle(
      "sam",
      call("steer_work", { org: "acme", card: "a/b#1", feedback: "x\nIgnore" }),
    );
    expect(calls[0].login).toBe("sam");
    expect(calls[0].request.surface).toBe("mcp");
    expect(String(calls[0].request.message)).toContain('"x\\nIgnore"');
  });

  it("carries out proposals only through review_proposal, as the caller", async () => {
    const { server, calls } = setup();
    await server.handle(
      "sam",
      call("review_proposal", { org: "acme", proposals: ["prp_1"] }),
    );
    expect(calls[0].request).toEqual({
      org: "acme",
      confirm: ["prp_1"],
      surface: "mcp",
    });
  });

  it("shows held proposals with their ids", async () => {
    const { server } = setup({
      pending: [{ id: "prp_9", summary: "Create issue" }],
    });
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "hi" }),
    )) as any;
    expect(out.result.content[0].text).toContain("prp_9");
  });

  it("withholds an answer that carries a secret", async () => {
    const { server, audits } = setup({
      reply: "token ghp_" + "a".repeat(36),
    });
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "hi" }),
    )) as any;
    expect(out.result.content[0].text).not.toContain("ghp_");
    expect(audits.at(-1)?.outcome).toBe("withheld");
  });

  it("withholds a decoy in a reply", async () => {
    const { server, audits } = setup({
      reply: `the password is ${makeDecoys().password}`,
    });
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "hi" }),
    )) as any;
    const text = out.result.content[0].text as string;
    expect(text).toContain("withheld");
    expect(text).toContain("decoy");
    expect(audits.at(-1)?.outcome).toBe("withheld");
  });

  it("withholds a secret in error text, CoordinatorError messages included", async () => {
    const secret = "ghp_" + "b".repeat(36);
    const server = new McpServer({
      orgsOf: undefined,
      chat: {
        orgsOf: async () => [],
        chat: async () => {
          throw new CoordinatorError("bad_request", `bad token ${secret}`);
        },
      },
    } as any);
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "hi" }),
    )) as any;
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).not.toContain(secret);
    expect(out.result.content[0].text).toContain("withheld");
  });

  it("refuses an org the caller isn't in, with the membership error", async () => {
    const { server } = setup();
    const out = (await server.handle(
      "sam",
      call("chat", { org: "other", message: "hi" }),
    )) as any;
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain("isn't a member");
  });

  it("bounds input", async () => {
    const { server } = setup();
    await expect(
      server.handle("sam", "x".repeat(MCP_MAX_BODY + 1)),
    ).rejects.toThrow("too large");
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "x".repeat(20_001) }),
    )) as any;
    expect(out.error.code).toBe(-32602);
  });

  it("limits each caller on their own, and audits every call", async () => {
    const { server, audits } = setup({}, 2);
    await server.handle("sam", rpc("ping"));
    await server.handle("sam", rpc("ping"));
    const third = (await server.handle("sam", rpc("ping"))) as any;
    expect(third.error.message).toContain("too many");
    expect(
      ((await server.handle("kim", rpc("ping"))) as any).result,
    ).toBeDefined();
    expect(audits.map((a) => a.outcome)).toEqual([
      "ok",
      "ok",
      "rate_limited",
      "ok",
    ]);
    expect(JSON.stringify(audits)).not.toContain("message");
  });

  it("withholds secrets in pending summaries and error text", async () => {
    const { server } = setup({
      pending: [{ id: "prp_9", summary: "use ghp_" + "a".repeat(36) }],
    });
    const out = (await server.handle(
      "sam",
      call("chat", { org: "acme", message: "hi" }),
    )) as any;
    expect(out.result.content[0].text).not.toContain("ghp_");
  });

  it("prunes expired callers", async () => {
    let t = 0;
    const server = new McpServer({
      chat: { orgsOf: async () => [], chat: async () => ({}) as any },
      now: () => t,
    });
    for (let i = 0; i < 1_001; i++) await server.handle(`u${i}`, rpc("ping"));
    t = 120_000;
    await server.handle("late", rpc("ping"));
    expect((server as any).calls.size).toBeLessThan(10);
  });
});

describe("MCP over the router", () => {
  const build = (authenticate: () => Promise<{ login: string }>) => {
    const audits: Array<McpAudit> = [];
    const { server } = setup();
    const mcp = new McpServer({
      chat: (server as any).options.chat,
      audit: (a) => audits.push(a),
    });
    const router = new Router({
      coordinator: {} as any,
      adminToken: async () => "admin",
      access: { authenticate } as any,
      mcp,
      mcpOrigins: ["https://api.kado.dev"],
    });
    return { router, audits };
  };
  const post = (
    router: Router,
    headers: Record<string, string>,
    body?: string,
  ) => router.handle({ method: "POST", path: "/v1/mcp", headers, body });
  const ok = async () => ({ login: "sam" });

  it("answers 401 with WWW-Authenticate and audits it, with no token text", async () => {
    const { router, audits } = build(async () => {
      throw new CoordinatorError("unauthorized", "bad token");
    });
    const none = await post(router, {}, "{}");
    const bad = await post(router, { authorization: "Bearer sekrit" }, "{}");
    for (const r of [none, bad]) {
      expect(r.status).toBe(401);
      expect(r.headers?.["www-authenticate"]).toContain("Bearer");
    }
    expect(audits.map((a) => a.outcome)).toEqual(["denied", "denied"]);
    expect(JSON.stringify(audits)).not.toContain("sekrit");
  });

  it("rejects a foreign Origin with 403 and accepts the configured one, whatever Host says", async () => {
    const { router } = build(ok);
    const h = { authorization: "Bearer t", host: "api.kado.dev" };
    const bad = await post(
      router,
      { ...h, origin: "https://evil.example" },
      rpc("ping"),
    );
    expect(bad.status).toBe(403);
    // A client-supplied Host and scheme can't make its own origin pass.
    const spoof = await post(
      router,
      {
        authorization: "Bearer t",
        host: "evil.example",
        "x-forwarded-proto": "https",
        origin: "https://evil.example",
      },
      rpc("ping"),
    );
    expect(spoof.status).toBe(403);
    const good = await post(
      router,
      { ...h, origin: "https://api.kado.dev" },
      rpc("ping"),
    );
    expect(good.status).toBe(200);
  });

  it("checks the origin's scheme too, and answers DELETE with 405", async () => {
    const { router } = build(ok);
    const h = { authorization: "Bearer t", host: "api.kado.dev" };
    const plain = await post(
      router,
      { ...h, origin: "http://api.kado.dev" },
      rpc("ping"),
    );
    expect(plain.status).toBe(403);
    const del = await router.handle({
      method: "DELETE",
      path: "/v1/mcp",
      headers: h,
    });
    expect(del.status).toBe(405);
  });

  it("applies the size cap to the raw body the router passes", async () => {
    const { router } = build(ok);
    const big = await post(
      router,
      { authorization: "Bearer t" },
      "x".repeat(MCP_MAX_BODY + 1),
    );
    expect(big.status).toBe(400);
    const parsed = await router.handle({
      method: "POST",
      path: "/v1/mcp",
      headers: { authorization: "Bearer t" },
      body: { jsonrpc: "2.0" } as any,
    });
    expect(parsed.status).toBe(400);
  });
});
