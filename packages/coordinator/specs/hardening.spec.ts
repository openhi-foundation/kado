import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { NestUrl } from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { ExchangeVerifier } from "../src/exchange";
import { Router } from "../src/router";
import { TeamsTokenVerifier } from "../src/teams/jwt";
import {
  ContextNest,
  NestError,
  cappedFetch,
  mcpConnector,
  nestFetch,
  type NestTarget,
} from "../src/contextnest";
import { assertMcpUrl, inCloud, pinnedFetch } from "../src/mcp-connector";

const CLOUD_VARS = [
  "AWS_LAMBDA_FUNCTION_NAME",
  "K_SERVICE",
  "GOOGLE_CLOUD_PROJECT",
] as const;
const saved = Object.fromEntries(CLOUD_VARS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of CLOUD_VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const listen = async (handler: Parameters<typeof createServer>[1]) => {
  const server = createServer(handler);
  await new Promise<void>((r) => {
    server.listen(0, "127.0.0.1", r);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => server.close(),
  };
};

describe("ContextNest connect path", () => {
  it("refuses a metadata address before connecting", async () => {
    const router = new Router({
      coordinator: {
        connectKadoOrg: async () => {
          throw new Error("reached the coordinator");
        },
      } as any,
      adminToken: async () => "admin",
      access: {} as any,
      contextnest: {} as any,
    });
    const res = await router.handle({
      method: "PUT",
      path: "/v1/admin/kado-orgs/acme/connections",
      headers: { authorization: "Bearer admin" },
      body: JSON.stringify({
        provider: "contextnest",
        accountId: "nest",
        url: "https://metadata.google.internal/nests/x/mcp",
      }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("metadata");
  });

  let reached = 0;
  const routerWith = (lookup?: (h: string) => Promise<string[]>) =>
    new Router({
      coordinator: {
        connectKadoOrg: async () => {
          reached++;
          throw new Error("reached the coordinator");
        },
      } as any,
      adminToken: async () => "admin",
      access: {} as any,
      contextnest: {} as any,
      ...(lookup ? { lookup } : {}),
    });
  const connect = (router: Router, url: string) =>
    router.handle({
      method: "PUT",
      path: "/v1/admin/kado-orgs/acme/connections",
      headers: { authorization: "Bearer admin" },
      body: JSON.stringify({ provider: "contextnest", accountId: "nest", url }),
    });

  it("refuses, at the route, a public-looking name that resolves inside", async () => {
    // The URL schema accepts this name; only the resolved address is private.
    expect(NestUrl.safeParse("https://nest.example.com/mcp").success).toBe(
      true,
    );
    for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254"]) {
      const res = await connect(
        routerWith(async () => [address]),
        "https://nest.example.com/mcp",
      );
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain("private");
    }
  });

  it("lets a public resolution through to the coordinator", async () => {
    reached = 0;
    const res = await connect(
      routerWith(async () => ["93.184.216.34"]),
      "https://nest.example.com/mcp",
    );
    expect(reached).toBe(1);
    expect(res.status).toBe(500);
  });

  it("refuses a name that resolves to a private address", async () => {
    await expect(
      assertMcpUrl(
        "https://nest.example.com/mcp",
        async () => ["10.0.0.5"],
        true,
      ),
    ).rejects.toThrow("private");
    await expect(
      assertMcpUrl(
        "https://nest.example.com/mcp",
        async () => ["127.0.0.1"],
        true,
      ),
    ).rejects.toThrow();
  });

  it("refuses a redirect", async () => {
    const s = await listen((_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:1/" });
      res.end();
    });
    try {
      await expect(
        cappedFetch(`http://127.0.0.1:${s.port}/`),
      ).rejects.toThrow();
    } finally {
      s.close();
    }
  });

  it("connects to the pinned address, not what the name resolves to", async () => {
    const seen: Array<string | undefined> = [];
    const s = await listen((req, res) => {
      seen.push(req.headers.host);
      res.writeHead(200);
      res.end("ok");
    });
    try {
      const res = await pinnedFetch(["127.0.0.1"])(
        `http://nest.invalid:${s.port}/`,
      );
      expect(await res.text()).toBe("ok");
      expect(seen).toEqual([`nest.invalid:${s.port}`]);
    } finally {
      s.close();
    }
  });

  it("the connector's composed fetch refuses a 302 and lands on the pinned IP", async () => {
    const seen: Array<string | undefined> = [];
    let target = "";
    const s = await listen((req, res) => {
      seen.push(req.headers.host);
      if (req.url === "/redirect") {
        res.writeHead(302, { location: target });
        res.end();
      } else {
        res.writeHead(200);
        res.end("ok");
      }
    });
    try {
      target = `http://nest.invalid:${s.port}/ok`;
      const f = nestFetch(["127.0.0.1"]);
      const ok = await f(`http://nest.invalid:${s.port}/ok`);
      expect(await ok.text()).toBe("ok");
      expect(seen).toEqual([`nest.invalid:${s.port}`]);
      await expect(
        f(`http://nest.invalid:${s.port}/redirect`),
      ).rejects.toThrow();
      // The redirect target was never requested.
      expect(seen).toHaveLength(2);
    } finally {
      s.close();
    }
  });

  it("pins every IP-literal-free https name: vetMcpUrl returns addresses for names, none for literals", async () => {
    const { vetMcpUrl } = await import("../src/mcp-connector");
    const named = await vetMcpUrl(
      "https://nest.example.com/mcp",
      async () => ["93.184.216.34"],
      true,
    );
    expect(named.addresses).toEqual(["93.184.216.34"]);
    const literal = await vetMcpUrl(
      "https://93.184.216.34/mcp",
      async () => {
        throw new Error("not looked up");
      },
      true,
    );
    expect(literal.addresses).toEqual([]);
    await expect(
      vetMcpUrl("http://127.0.0.1:8080/mcp", undefined, true),
    ).rejects.toThrow();
  });

  it("the connector refuses a metadata URL", async () => {
    await expect(
      mcpConnector("https://metadata.google.internal/mcp", "key"),
    ).rejects.toThrow("metadata");
  });
});

describe("cloud detection", () => {
  it("refuses plaintext localhost with only K_SERVICE set", async () => {
    for (const k of CLOUD_VARS) delete process.env[k];
    expect(NestUrl.safeParse("http://localhost:8080/mcp").success).toBe(true);
    expect(inCloud()).toBe(false);
    process.env.K_SERVICE = "kado";
    expect(inCloud()).toBe(true);
    await expect(assertMcpUrl("http://localhost:8080/mcp")).rejects.toThrow();
    delete process.env.K_SERVICE;
    process.env.GOOGLE_CLOUD_PROJECT = "p";
    expect(inCloud()).toBe(true);
  });

  it("makes ContextNest throw NestError for an http nest URL when K_SERVICE or GOOGLE_CLOUD_PROJECT is set", async () => {
    for (const k of CLOUD_VARS) delete process.env[k];
    const target: NestTarget = {
      kadoOrg: "acme",
      connection: {
        provider: "contextnest",
        accountId: "alpha",
        status: "active",
        capabilities: ["memory"],
        connectedBy: "admin",
        connectedAt: "2026-11-25T00:00:00.000Z",
        hasSecret: true,
        url: "http://localhost:8080/mcp",
      },
    };
    const nest = new ContextNest(
      { mark: async () => {} } as unknown as ConstructorParameters<
        typeof ContextNest
      >[0],
      { get: async () => "key" },
      async () => {
        throw new Error("connected");
      },
    );
    const open = (
      nest as unknown as {
        open: (t: NestTarget, fresh: boolean) => Promise<unknown>;
      }
    ).open.bind(nest);
    // Off the cloud the URL is read: the connector is reached.
    await expect(open(target, false)).rejects.toThrow("connected");
    for (const v of ["K_SERVICE", "GOOGLE_CLOUD_PROJECT"]) {
      for (const k of CLOUD_VARS) delete process.env[k];
      process.env[v] = "x";
      const error = await open(target, false).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NestError);
      expect((error as Error).message).toContain("isn't one Kado reads");
      expect(await nest.verify(target)).toBeInstanceOf(NestError);
    }
  });
});

describe("JWKS fetch limits", () => {
  const big = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(300 * 1024));
          c.close();
        },
      }),
    );

  it("Teams stops reading an oversized response", async () => {
    const v = new TeamsTokenVerifier({
      appId: "app",
      metadataUrl: "https://keys.test/openid",
      fetch: (async () => big()) as unknown as typeof fetch,
    });
    await expect((v as any).refresh()).rejects.toThrow("too large");
  });

  const exchange = (fetcher: typeof fetch) => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    void privateKey;
    return new ExchangeVerifier({
      jwksUrl: "https://gw.test/jwks",
      fetch: fetcher,
      fetchTimeoutMs: 20,
    });
  };

  it("Exchange rejects an oversized body", async () => {
    await expect(
      (exchange((async () => big()) as unknown as typeof fetch) as any)[
        "fetchKeys"
      ](),
    ).rejects.toThrow("too large");
  });

  it("Exchange refuses a real 302 from the Gateway", async () => {
    const s = await listen((req, res) => {
      if (req.url === "/jwks") {
        res.writeHead(302, { location: "/elsewhere" });
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"keys":[]}');
      }
      res.end();
    });
    try {
      const v = new ExchangeVerifier({
        jwksUrl: `http://127.0.0.1:${s.port}/jwks`,
        fetchTimeoutMs: 2000,
      });
      await expect((v as any)["fetchKeys"]()).rejects.toThrow(
        "could not fetch",
      );
    } finally {
      s.close();
    }
  });

  it("Exchange asks for redirect: error and a timeout", async () => {
    let init: RequestInit | undefined;
    const v = exchange((async (_u: string, i?: RequestInit) => {
      init = i;
      throw new TypeError("redirect mode is set to error");
    }) as unknown as typeof fetch);
    await expect((v as any)["fetchKeys"]()).rejects.toThrow("redirect");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeDefined();
  });

  it("Exchange gives up on a hanging Gateway", async () => {
    const hang = ((_u: string, i?: RequestInit) =>
      new Promise((_r, reject) => {
        i?.signal?.addEventListener("abort", () =>
          reject(new Error("timed out")),
        );
      })) as unknown as typeof fetch;
    await expect((exchange(hang) as any)["fetchKeys"]()).rejects.toThrow(
      "could not fetch",
    );
  });
});
