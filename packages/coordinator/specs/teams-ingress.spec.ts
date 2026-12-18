import { generateKeyPairSync, createSign, createHmac } from "node:crypto";
import { describe, expect, it } from "bun:test";
import type { Coordinator } from "../src/coordinator";
import { pinnedFetch } from "../src/mcp-connector";
import { Router } from "../src/router";
import {
  BotFrameworkTransport,
  botFrameworkToken,
  TeamsTokenRejected,
  TeamsTokenVerifier,
  TeamsWebhook,
  vetServiceUrl,
} from "../src/teams";

const APP = "bot-app-id";
const TENANT = "11111111-1111-1111-1111-111111111111";
const ISS = "https://api.botframework.com";
const SERVICE = "https://smba.trafficmanager.net/emea/";
const NOW = 1_800_000_000_000;

const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const good = pair();
const other = pair();
const jwkOf = (key: typeof good, kid: string, endorsements = ["msteams"]) => ({
  ...key.publicKey.export({ format: "jwk" }),
  kid,
  endorsements,
});
const b64 = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64url");
const sign = (claims: Record<string, unknown>, key = good, kid = "k1") => {
  const head = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64({
    iss: ISS,
    aud: APP,
    tid: TENANT,
    serviceurl: SERVICE,
    exp: NOW / 1000 + 3600,
    nbf: NOW / 1000 - 60,
    ...claims,
  })}`;
  const sig = createSign("RSA-SHA256").update(head).sign(key.privateKey);
  return `${head}.${sig.toString("base64url")}`;
};

const verifierWith = (keys: () => Array<unknown>) => {
  const calls: Array<string> = [];
  const fetcher = (async (url: string) => {
    calls.push(String(url));
    return String(url).includes("openid")
      ? Response.json({ jwks_uri: "https://keys.test/jwks" })
      : Response.json({ keys: keys() });
  }) as unknown as typeof fetch;
  const verifier = new TeamsTokenVerifier({
    appId: APP,
    metadataUrl: "https://keys.test/openid",
    fetch: fetcher,
    now: () => NOW,
  });
  return { verifier, calls };
};
const standard = () => verifierWith(() => [jwkOf(good, "k1")]);

describe("TeamsTokenVerifier", () => {
  it("accepts a valid token", async () => {
    const claims = await standard().verifier.verify(sign({}), TENANT, SERVICE);
    expect(claims.aud).toBe(APP);
  });

  const cases: Array<[string, () => string]> = [
    ["bad signature", () => sign({}, other)],
    ["wrong iss", () => sign({ iss: "https://evil.example" })],
    ["wrong aud", () => sign({ aud: "someone-else" })],
    ["expired", () => sign({ exp: NOW / 1000 - 3600 })],
    ["not yet valid", () => sign({ nbf: NOW / 1000 + 3600 })],
    ["no exp", () => sign({ exp: undefined })],
    ["non-numeric exp", () => sign({ exp: "9999999999" })],
    ["no nbf", () => sign({ nbf: undefined })],
    ["non-numeric nbf", () => sign({ nbf: "0" })],
    [
      "serviceUrl mismatch",
      () => sign({ serviceurl: "https://evil.example/" }),
    ],
    ["no serviceUrl claim", () => sign({ serviceurl: undefined })],
    [
      "tid mismatch",
      () => sign({ tid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }),
    ],
  ];
  for (const [name, token] of cases) {
    it(`rejects ${name}`, async () => {
      await expect(
        standard().verifier.verify(token(), TENANT, SERVICE),
      ).rejects.toThrow(TeamsTokenRejected);
    });
  }

  it("rejects alg none and HS256 signed with the JWK as the secret", async () => {
    const { verifier } = standard();
    const claims = b64({
      iss: ISS,
      aud: APP,
      tid: TENANT,
      serviceurl: SERVICE,
      exp: NOW / 1000 + 3600,
      nbf: NOW / 1000 - 60,
    });
    const none = `${b64({ alg: "none", kid: "k1" })}.${claims}.`;
    await expect(verifier.verify(none, TENANT, SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
    const head = `${b64({ alg: "HS256", kid: "k1" })}.${claims}`;
    const mac = createHmac("sha256", JSON.stringify(jwkOf(good, "k1")))
      .update(head)
      .digest("base64url");
    await expect(
      verifier.verify(`${head}.${mac}`, TENANT, SERVICE),
    ).rejects.toThrow(TeamsTokenRejected);
  });

  it("keeps serving cached keys when a refresh fails, and backs off", async () => {
    let now = NOW;
    let down = false;
    let calls = 0;
    const fetcher = (async (url: string) => {
      calls++;
      if (down) throw new Error("down");
      return String(url).includes("openid")
        ? Response.json({ jwks_uri: "https://keys.test/jwks" })
        : Response.json({ keys: [jwkOf(good, "k1")] });
    }) as unknown as typeof fetch;
    const verifier = new TeamsTokenVerifier({
      appId: APP,
      metadataUrl: "https://keys.test/openid",
      fetch: fetcher,
      now: () => now,
    });
    await verifier.verify(sign({}), TENANT, SERVICE);
    down = true;
    now += 25 * 60 * 60 * 1000;
    const late = sign({ exp: now / 1000 + 3600, nbf: now / 1000 - 60 });
    await verifier.verify(late, TENANT, SERVICE);
    const after = calls;
    await verifier.verify(late, TENANT, SERVICE);
    await expect(
      verifier.verify(sign({}, good, "unknown"), TENANT, SERVICE),
    ).rejects.toThrow(TeamsTokenRejected);
    expect(calls).toBe(after);
  });

  it("rejects a missing token and an activity with no tenant", async () => {
    const { verifier } = standard();
    await expect(verifier.verify(undefined, TENANT, SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
    await expect(verifier.verify(sign({}), undefined, SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
  });

  it("rejects a key without the channel endorsement", async () => {
    const { verifier } = verifierWith(() => [jwkOf(good, "k1", ["webchat"])]);
    await expect(verifier.verify(sign({}), TENANT, SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
    const bare = verifierWith(() => [
      { ...jwkOf(good, "k1"), endorsements: undefined },
    ]);
    await expect(
      bare.verifier.verify(sign({}), TENANT, SERVICE),
    ).rejects.toThrow(TeamsTokenRejected);
  });

  it("caches the JWKS and refetches for an unknown key id", async () => {
    let keys = [jwkOf(good, "k1")];
    let now = NOW;
    const calls: Array<string> = [];
    const verifier = new TeamsTokenVerifier({
      appId: APP,
      metadataUrl: "https://keys.test/openid",
      now: () => now,
      fetch: (async (url: string) => {
        calls.push(String(url));
        return String(url).includes("openid")
          ? Response.json({ jwks_uri: "https://keys.test/jwks" })
          : Response.json({ keys });
      }) as unknown as typeof fetch,
    });
    await verifier.verify(sign({}), TENANT, SERVICE);
    expect(calls).toHaveLength(2); // metadata + jwks
    // (a) a second verify makes no fetch
    await verifier.verify(sign({}), TENANT, SERVICE);
    expect(calls).toHaveLength(2);
    // (b) an unknown kid inside the 60s floor is rejected without a fetch
    keys = [jwkOf(good, "k1"), jwkOf(other, "k2")];
    now += 30_000;
    await expect(
      verifier.verify(sign({}, other, "k2"), TENANT, SERVICE),
    ).rejects.toThrow(TeamsTokenRejected);
    expect(calls).toHaveLength(2);
    // (c) after the floor, one metadata + JWKS refetch, and it verifies
    now += 60_000;
    await verifier.verify(sign({}, other, "k2"), TENANT, SERVICE);
    expect(calls).toHaveLength(4);
  });
});

describe("TeamsTokenVerifier without a tenant", () => {
  it("rejects when neither the activity nor the token carries a tenant", async () => {
    const { verifier } = standard();
    const noTid = sign({ tid: undefined });
    await expect(verifier.verify(noTid, undefined, SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
    await expect(verifier.verify(noTid, "", SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
    await expect(
      verifier.verify(undefined, undefined, SERVICE),
    ).rejects.toThrow(TeamsTokenRejected);
    await expect(verifier.verify("", "", SERVICE)).rejects.toThrow(
      TeamsTokenRejected,
    );
  });
});

describe("TeamsWebhook", () => {
  const activity = {
    type: "message",
    serviceUrl: SERVICE,
    conversation: { id: "c", tenantId: TENANT },
  };
  const run = async (authorization?: string) => {
    const handled: Array<unknown> = [];
    const hook = new TeamsWebhook(standard().verifier, {
      handle: async (a: unknown) => {
        handled.push(a);
        return { kind: "answered" as const };
      },
    });
    const res = await hook.handle({
      method: "POST",
      path: "/v1/teams/messages",
      headers: authorization ? { authorization } : {},
      body: JSON.stringify(activity),
    } as never);
    return { res, handled };
  };

  it("401s without a token or with a bad one, never reaching the chat", async () => {
    for (const auth of [
      undefined,
      "Bearer nonsense",
      `Bearer ${sign({}, other)}`,
    ]) {
      const { res, handled } = await run(auth);
      expect(res.status).toBe(401);
      expect(handled).toHaveLength(0);
    }
  });

  it("hands a verified activity to the chat", async () => {
    const { res, handled } = await run(`Bearer ${sign({})}`);
    expect(res.status).toBe(202);
    expect(handled).toHaveLength(1);
  });

  it("acknowledges before a slow chat turn finishes, and survives its failure", async () => {
    let release!: () => void;
    const hook = new TeamsWebhook(standard().verifier, {
      handle: () =>
        new Promise<never>((_, reject) => {
          release = () => reject(new Error("boom"));
        }),
    });
    const res = await hook.handle({
      method: "POST",
      path: "/v1/teams/messages",
      headers: { authorization: `Bearer ${sign({})}` },
      body: JSON.stringify(activity),
    } as never);
    expect(res.status).toBe(202);
    release();
    await Promise.resolve();
  });

  it("400s a body that is an array or has no type, before verifying", async () => {
    for (const body of ["[]", '[{"type":"message"}]', "{}", '{"type":1}']) {
      const handled: Array<unknown> = [];
      const hook = new TeamsWebhook(standard().verifier, {
        handle: async (a: unknown) => {
          handled.push(a);
          return { kind: "answered" as const };
        },
      });
      const res = await hook.handle({
        method: "POST",
        path: "/v1/teams/messages",
        headers: { authorization: `Bearer ${sign({})}` },
        body,
      } as never);
      expect(res.status).toBe(400);
      expect(handled).toHaveLength(0);
    }
  });

  it("answers 404 when teams is unset", async () => {
    const router = new Router({
      coordinator: {} as Coordinator,
      adminToken: async () => "admin",
    });
    const res = await router.handle({
      method: "POST",
      path: "/v1/teams/messages",
      headers: {},
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});

describe("BotFrameworkTransport", () => {
  const PUBLIC = "52.112.0.1";
  const to = {
    tenantId: TENANT,
    conversationId: "conv 1",
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    replyToId: "act1",
  };

  it("posts to the serviceUrl, pinned to the vetted addresses", async () => {
    let answer = [PUBLIC];
    const pinned: Array<ReadonlyArray<string>> = [];
    const posts: Array<{ url: string; body: string; auth: string }> = [];
    const transport = new BotFrameworkTransport({
      token: async () => "tok",
      lookup: async () => answer,
      pin: (addresses) => {
        pinned.push(addresses);
        // The name now points inside; the pinned fetch must not use it.
        answer = ["10.0.0.5"];
        return (async (url: string, init: RequestInit) => {
          posts.push({
            url,
            body: typeof init.body === "string" ? init.body : "",
            auth: String(
              (init.headers as Record<string, string>).authorization,
            ),
          });
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch;
      },
    });
    await transport.send(to, { text: "hi", card: { type: "AdaptiveCard" } });
    expect(pinned).toEqual([[PUBLIC]]);
    expect(JSON.stringify(pinned)).not.toContain("10.0.0.5");
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(
      "https://smba.trafficmanager.net/emea/v3/conversations/conv%201/activities/act1",
    );
    expect(posts[0].auth).toBe("Bearer tok");
    expect(JSON.parse(posts[0].body).attachments).toHaveLength(1);
  });

  it("doesn't follow redirects with the bearer token", async () => {
    let init: RequestInit | undefined;
    const transport = new BotFrameworkTransport({
      token: async () => "tok",
      lookup: async () => [PUBLIC],
      pin: () =>
        (async (_url: string, i: RequestInit) => {
          init = i;
          return new Response("{}");
        }) as unknown as typeof fetch,
    });
    await transport.send(to, { text: "hi" });
    expect(init?.redirect).toBe("error");
  });

  it("doesn't connect when the host resolves to a private address", async () => {
    let connected = false;
    const transport = new BotFrameworkTransport({
      token: async () => "tok",
      lookup: async () => ["10.0.0.5"],
      pin: () => {
        connected = true;
        return fetch;
      },
    });
    await expect(transport.send(to, { text: "hi" })).rejects.toThrow();
    expect(connected).toBe(false);
  });

  it("vetServiceUrl returns the vetted addresses", async () => {
    const vetted = await vetServiceUrl(to.serviceUrl, async () => [PUBLIC]);
    expect(vetted.addresses).toEqual([PUBLIC]);
  });
});

describe("POST /v1/teams/messages on the Router", () => {
  it("needs no Kado session: a valid Bot token reaches teams.handle", async () => {
    const handled: Array<unknown> = [];
    const hook = new TeamsWebhook(standard().verifier, {
      handle: async (a: unknown) => {
        handled.push(a);
        return { kind: "answered" as const };
      },
    });
    const router = new Router({
      coordinator: {} as Coordinator,
      adminToken: async () => "admin",
      teams: hook,
    });
    const request = (authorization?: string) => ({
      method: "POST",
      path: "/v1/teams/messages",
      headers: authorization ? { authorization } : {},
      body: JSON.stringify({
        type: "message",
        serviceUrl: SERVICE,
        conversation: { id: "c", tenantId: TENANT },
      }),
    });
    expect((await router.handle(request())).status).toBe(401);
    expect(handled).toHaveLength(0);
    const ok = await router.handle(request(`Bearer ${sign({})}`));
    expect(ok.status).toBe(202);
    expect(handled).toHaveLength(1);
  });
});

describe("botFrameworkToken", () => {
  const reply = (body: unknown) =>
    (async () => Response.json(body)) as unknown as typeof fetch;
  it("rejects a response with no access_token or expires_in", async () => {
    await expect(
      botFrameworkToken(
        "a",
        async () => "s",
        "t",
        reply({ access_token: "x" }),
      )(),
    ).rejects.toThrow();
    await expect(
      botFrameworkToken(
        "a",
        async () => "s",
        "t",
        reply({ expires_in: 3600 }),
      )(),
    ).rejects.toThrow();
  });
  it("shares one request between concurrent callers and caches", async () => {
    let calls = 0;
    const get = (async () => {
      calls++;
      return Response.json({ access_token: "x", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const token = botFrameworkToken("a", async () => "s", "t", get);
    expect(await Promise.all([token(), token()])).toEqual(["x", "x"]);
    await token();
    expect(calls).toBe(1);
  });
});

describe("pinnedFetch as the transport uses it", () => {
  it("connects to the pinned address, never to what the name resolves to", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const port = (server.address() as { port: number }).port;
    try {
      // `.invalid` never resolves, so only the pinned address can answer.
      const res = await pinnedFetch(["127.0.0.1"])(
        `http://rebind.invalid:${port}/v3/x`,
        { method: "POST", body: "{}" },
      );
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it("refuses a 302 instead of following it, whatever redirect says", async () => {
    const { createServer } = await import("node:http");
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(302, { location: "http://127.0.0.1:1/steal" });
      res.end();
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    const port = (server.address() as { port: number }).port;
    try {
      await expect(
        pinnedFetch(["127.0.0.1"])(`http://rebind.invalid:${port}/v3/x`, {
          method: "POST",
          body: "{}",
          redirect: "error",
        }),
      ).rejects.toThrow(/redirect/);
      expect(hits).toBe(1);
    } finally {
      server.close();
    }
  });

  it("looks the host up once: a later private answer is never used", async () => {
    let lookups = 0;
    const seen: Array<ReadonlyArray<string>> = [];
    const transport = new BotFrameworkTransport({
      token: async () => "tok",
      lookup: async () => (lookups++ === 0 ? ["52.112.0.1"] : ["10.0.0.5"]),
      pin: (addresses) => {
        seen.push(addresses);
        return (async () => new Response("{}")) as unknown as typeof fetch;
      },
    });
    const to = {
      tenantId: TENANT,
      conversationId: "c",
      serviceUrl: SERVICE,
    };
    await transport.send(to, { text: "a" });
    expect(seen).toEqual([["52.112.0.1"]]);
    // A second send re-vets: the private answer is refused, not connected.
    await expect(transport.send(to, { text: "b" })).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });
});

describe("Teams ingress hardening", () => {
  it("refuses an empty Bot App ID", () => {
    expect(() => new TeamsTokenVerifier({ appId: "  " })).toThrow();
  });

  it("rejects a jwks_uri off https or off a Bot Framework host", async () => {
    for (const uri of ["http://keys.test/jwks", "https://evil.test/jwks"]) {
      const verifier = new TeamsTokenVerifier({
        appId: APP,
        metadataUrl: "https://keys.test/openid",
        now: () => NOW,
        fetch: (async (url: string) =>
          String(url).includes("openid")
            ? Response.json({ jwks_uri: uri })
            : Response.json({ keys: [jwkOf(good, "k1")] })) as never,
      });
      await expect(verifier.verify(sign({}), TENANT, SERVICE)).rejects.toThrow(
        TeamsTokenRejected,
      );
    }
  });

  it("answers 401 before parsing a body when there's no bearer token", async () => {
    const hook = new TeamsWebhook(standard().verifier, {
      handle: async () => ({ kind: "answered" as const }),
    });
    const res = await hook.handle({
      method: "POST",
      path: "/v1/teams/messages",
      headers: {},
      body: "not json",
    } as never);
    expect(res.status).toBe(401);
  });

  it("answers 413 for an oversized body", async () => {
    const hook = new TeamsWebhook(standard().verifier, {
      handle: async () => ({ kind: "answered" as const }),
    });
    const res = await hook.handle({
      method: "POST",
      path: "/v1/teams/messages",
      headers: { authorization: "Bearer x" },
      body: "x".repeat(1_000_001),
    } as never);
    expect(res.status).toBe(413);
  });
});
