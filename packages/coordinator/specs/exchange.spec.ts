import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "bun:test";
import {
  CliAccess,
  DEFAULT_OPENHI_JWKS_URL,
  ExchangeVerifier,
  openHiIssuer,
  openHiJwksUrl,
  Router,
  type Coordinator,
} from "../src";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const seconds = Math.floor(NOW.getTime() / 1000);

const newKey = (kid: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256" },
  };
};

const mint = (
  key: { kid: string; privateKey: KeyObject },
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
) => {
  const part = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = part({
    alg: "RS256",
    typ: "openhi-exchange+jwt",
    kid: key.kid,
    ...header,
  });
  const body = part({
    sub: "user_1",
    aud: "kado",
    iss: "https://gw.test",
    device_id: "dev_1",
    entitlements: ["kado"],
    iat: seconds,
    exp: seconds + 900,
    ...claims,
  });
  const signature = sign(
    "sha256",
    Buffer.from(`${head}.${body}`),
    key.privateKey,
  );
  return `${head}.${body}.${signature.toString("base64url")}`;
};

/** A JWKS endpoint whose keys can change, counting how often it's asked. */
const gateway = (initial: Array<{ jwk: object }>) => {
  const state = { keys: initial, calls: 0, fail: false };
  const fetcher = (async () => {
    state.calls++;
    if (state.fail) return new Response("down", { status: 503 });
    return Response.json({ keys: state.keys.map((k) => k.jwk) });
  }) as unknown as typeof fetch;
  return { state, fetcher };
};

const verifier = (g: ReturnType<typeof gateway>, now = () => NOW) =>
  new ExchangeVerifier({
    jwksUrl: "https://gw.test/jwks",
    fetch: g.fetcher,
    now,
  });

describe("OpenHI exchange tokens", () => {
  it("accepts a valid token", async () => {
    const key = newKey("k1");
    const identity = await verifier(gateway([key])).verify(mint(key));
    expect(identity).toEqual({
      sub: "user_1",
      deviceId: "dev_1",
      entitlements: ["kado"],
    });
  });

  it("rejects the wrong audience", async () => {
    const key = newKey("k1");
    await expect(
      verifier(gateway([key])).verify(mint(key, { aud: "other" })),
    ).rejects.toThrow("not for Kado");
  });

  it("rejects the wrong typ", async () => {
    const key = newKey("k1");
    await expect(
      verifier(gateway([key])).verify(mint(key, {}, { typ: "JWT" })),
    ).rejects.toThrow("wrong token type");
  });

  it("rejects an expired token", async () => {
    const key = newKey("k1");
    await expect(
      verifier(gateway([key])).verify(mint(key, { exp: seconds - 1 })),
    ).rejects.toThrow("expired");
  });

  it("rejects a token signed by another key", async () => {
    const key = newKey("k1");
    const other = newKey("k1");
    await expect(verifier(gateway([key])).verify(mint(other))).rejects.toThrow(
      "signature",
    );
  });

  it("caches the JWKS", async () => {
    const key = newKey("k1");
    const g = gateway([key]);
    const v = verifier(g);
    await v.verify(mint(key));
    await v.verify(mint(key));
    expect(g.state.calls).toBe(1);
  });

  it("refetches on an unknown kid (key rotation)", async () => {
    const old = newKey("k1");
    const next = newKey("k2");
    const g = gateway([old]);
    let now = NOW;
    const v = verifier(g, () => now);
    await v.verify(mint(old));
    g.state.keys = [old, next];
    now = new Date(now.getTime() + 60_000);
    await v.verify(mint(next));
    expect(g.state.calls).toBe(2);
  });

  it("rejects when the JWKS can't be fetched", async () => {
    const key = newKey("k1");
    const g = gateway([key]);
    g.state.fail = true;
    await expect(verifier(g).verify(mint(key))).rejects.toThrow(
      "could not fetch",
    );
  });

  it("gives up on a Gateway that never answers", async () => {
    const key = newKey("k1");
    const hanging = ((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("timed out")),
        );
      })) as unknown as typeof fetch;
    const v = new ExchangeVerifier({
      jwksUrl: "https://gw.test/jwks",
      fetch: hanging,
      now: () => NOW,
      fetchTimeoutMs: 20,
    });
    await expect(v.verify(mint(key))).rejects.toThrow("could not fetch");
  });

  it("defaults the JWKS URL and lets the env var override it", () => {
    expect(DEFAULT_OPENHI_JWKS_URL).toBe(
      "https://api.openhi.org/.well-known/jwks.json",
    );
    expect(openHiJwksUrl({})).toBe(DEFAULT_OPENHI_JWKS_URL);
    expect(
      openHiJwksUrl({
        KADO_OPENHI_JWKS_URL:
          "https://gateway.example.com/.well-known/jwks.json",
      }),
    ).toBe("https://gateway.example.com/.well-known/jwks.json");
  });
});

describe("exchange token hardening", () => {
  const unsigned = (header: object, claims: object) => {
    const part = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${part(header)}.${part(claims)}.AAAA`;
  };
  const claims = {
    sub: "u",
    aud: "kado",
    iss: "https://gw.test",
    exp: seconds + 900,
  };

  it("rejects none, HS256 and a missing alg", async () => {
    const key = newKey("k1");
    for (const alg of ["none", "HS256", undefined, "constructor"]) {
      const token = unsigned(
        { typ: "openhi-exchange+jwt", kid: "k1", alg },
        claims,
      );
      await expect(verifier(gateway([key])).verify(token)).rejects.toThrow(
        "unsupported token algorithm",
      );
    }
  });

  it("rejects a key whose kty or alg doesn't match", async () => {
    const rsa = newKey("k1");
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ecKey = {
      jwk: { ...ec.publicKey.export({ format: "jwk" }), kid: "k1" },
    };
    await expect(verifier(gateway([ecKey])).verify(mint(rsa))).rejects.toThrow(
      "does not match",
    );
    const wrongAlg = { jwk: { ...rsa.jwk, alg: "ES256" } };
    await expect(
      verifier(gateway([wrongAlg])).verify(mint(rsa)),
    ).rejects.toThrow("does not match");
  });

  it("accepts ES256 with a P-256 key", async () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = { ...ec.publicKey.export({ format: "jwk" }), kid: "e1" };
    const head = Buffer.from(
      JSON.stringify({ alg: "ES256", typ: "openhi-exchange+jwt", kid: "e1" }),
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const sig = sign("sha256", Buffer.from(`${head}.${body}`), {
      key: ec.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    const identity = await verifier(gateway([{ jwk }])).verify(
      `${head}.${body}.${sig.toString("base64url")}`,
    );
    expect(identity.sub).toBe("u");
  });

  it("rejects a malformed exp and a missing sub", async () => {
    const key = newKey("k1");
    for (const exp of ["soon", null, Number.NaN]) {
      await expect(
        verifier(gateway([key])).verify(mint(key, { exp })),
      ).rejects.toThrow();
    }
    await expect(
      verifier(gateway([key])).verify(mint(key, { sub: undefined })),
    ).rejects.toThrow("invalid token");
  });

  it("rejects a malformed or future nbf", async () => {
    const key = newKey("k1");
    for (const nbf of ["0", null, Number.NaN, seconds + 600]) {
      await expect(
        verifier(gateway([key])).verify(mint(key, { nbf })),
      ).rejects.toThrow();
    }
    await verifier(gateway([key])).verify(mint(key, { nbf: seconds - 1 }));
  });

  it("rejects a wrong or missing issuer, and the issuer defaults to the JWKS origin", async () => {
    const key = newKey("k1");
    for (const iss of ["https://evil.test", undefined]) {
      await expect(
        verifier(gateway([key])).verify(mint(key, { iss })),
      ).rejects.toThrow("wrong token issuer");
    }
    expect(openHiIssuer({}, "https://gw.test/jwks")).toBe("https://gw.test");
    expect(openHiIssuer({ KADO_OPENHI_ISSUER: "x" })).toBe("x");
  });

  it("rejects a key not meant for signatures", async () => {
    const key = newKey("k1");
    const enc = { ...key, jwk: { ...key.jwk, use: "enc" } };
    await expect(verifier(gateway([enc])).verify(mint(key))).rejects.toThrow(
      "not for signatures",
    );
  });

  it("is off, without calling out, unless the JWKS URL is configured", async () => {
    const key = newKey("k1");
    const saved = process.env.KADO_OPENHI_JWKS_URL;
    delete process.env.KADO_OPENHI_JWKS_URL;
    let called = false;
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      const access = new CliAccess({
        client: {} as never,
        tableName: "unused",
        coordinator: {} as Coordinator,
        stateKey: "k",
        role: async () => "none",
        now: () => NOW,
      });
      await expect(access.authenticate(mint(key))).rejects.toThrow(
        "not enabled",
      );
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = real;
      if (saved !== undefined) process.env.KADO_OPENHI_JWKS_URL = saved;
    }
  });

  it("doesn't refetch on every request while the Gateway is down", async () => {
    const key = newKey("k1");
    const g = gateway([key]);
    g.state.fail = true;
    let clock = NOW.getTime();
    const v = verifier(g, () => new Date(clock));
    for (let i = 0; i < 5; i++) await v.verify(mint(key)).catch(() => {});
    expect(g.state.calls).toBe(1);
    clock += 31_000;
    g.state.fail = false;
    await v.verify(mint(key, { exp: seconds + 9000 }));
    expect(g.state.calls).toBe(2);
  });

  it("shares one in-flight fetch between concurrent requests", async () => {
    const key = newKey("k1");
    const g = gateway([key]);
    const v = verifier(g);
    await Promise.all([1, 2, 3].map(() => v.verify(mint(key))));
    expect(g.state.calls).toBe(1);
  });
});

describe("exchange tokens through the coordinator's auth path", () => {
  it("authenticates a request, and rejects a bad one", async () => {
    const key = newKey("k1");
    const access = new CliAccess({
      client: {} as never,
      tableName: "unused",
      coordinator: {} as Coordinator,
      stateKey: "k",
      role: async () => "none",
      exchange: verifier(gateway([key])),
      now: () => NOW,
    });
    const router = new Router({
      coordinator: {} as Coordinator,
      adminToken: async () => "admin",
      access,
    });
    const call = (token: string) =>
      router.handle({
        method: "GET",
        path: "/v1/me",
        headers: { host: "api.kado.test", authorization: `Bearer ${token}` },
      });
    const ok = await call(mint(key));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ login: "openhi:user_1" });
    expect((await call(mint(key, { aud: "x" }))).status).toBe(401);
  });

  it("gives a sub equal to a GitHub login no access to that login", async () => {
    const key = newKey("k1");
    const asked: Array<string> = [];
    const access = new CliAccess({
      client: {} as never,
      tableName: "unused",
      coordinator: {} as Coordinator,
      stateKey: "k",
      role: async (_owner: string, login: string) => {
        asked.push(login);
        return login === "octocat" ? "admin" : "none";
      },
      exchange: verifier(gateway([key])),
      now: () => NOW,
    });
    const session = await access.authenticate(mint(key, { sub: "octocat" }));
    expect(session.login).toBe("openhi:octocat");
    expect(session.login).not.toBe("octocat");
  });
});
