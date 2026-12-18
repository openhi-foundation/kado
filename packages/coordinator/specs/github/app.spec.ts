import { makeDecoys, setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, expect, test } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import { GitHubApp } from "../../src/github/app";
import { outboundGate, setOutboundGate } from "../../src/guard/outbound";

function loopbackGitHub(
  fetch: (request: Request) => Response | Promise<Response>,
  now = () => Date.parse(expiresAt) - 60 * 60_000,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  const app = new GitHubApp(
    {
      appId: "1",
      privateKey: "unused",
      webhookSecret: "unused",
      accountLogin: "fixture",
      appSlug: "fixture",
      apiUrl: server.url.href,
    },
    now,
  );
  app.appJwt = () => "synthetic-app-jwt";
  return { app, [Symbol.asyncDispose]: () => server.stop(true) };
}

const expiresAt = "2030-03-20T11:00:00.123456+01:00";

test("empty REST and rendered responses keep the empty object fallback", async () => {
  const accepts: Array<string | null> = [];
  await using fixture = loopbackGitHub((request) => {
    if (new URL(request.url).pathname.endsWith("/access_tokens")) {
      return Response.json({ token: "fixture", expires_at: expiresAt });
    }
    accepts.push(request.headers.get("accept"));
    return new Response(null, { status: 204 });
  });
  const { app } = fixture;
  expect(await app.request(42, "DELETE", "/item")).toEqual({});
  expect(await app.requestRendered(42, "/item")).toEqual({});
  expect(accepts).toEqual([
    "application/vnd.github+json",
    "application/vnd.github.full+json",
  ]);
});

test.each([
  ['{"message":"denied","extra":true}', "denied"],
  ['{"message":42}', '{"message":42}'],
  ["<html>denied</html>", "<html>denied</html>"],
  ["", ""],
])(
  "REST preserves HTTP status and diagnostics for %j",
  async (body, message) => {
    await using fixture = loopbackGitHub(
      () => new Response(body, { status: 403 }),
    );
    await expect(fixture.app.appRequest("GET", "/app")).rejects.toMatchObject({
      status: 403,
      message: `GET /app: 403 ${message}`,
    });
  },
);

test("malformed successful JSON is not an empty response", async () => {
  await using fixture = loopbackGitHub(() => new Response("{"));
  await expect(fixture.app.appRequest("GET", "/app")).rejects.toBeInstanceOf(
    SyntaxError,
  );
});

const comments = "/repos/acme/app/issues/9/comments";
const edit = "/repos/acme/app/issues/comments/12";

test.each([
  ["object", { method: "PATCH", path: edit }],
  ["list", { method: "POST", path: comments }],
  ["empty", { method: "POST", path: comments }],
] as const)(
  "only a notice leaves before approval (%s reply)",
  async (reply, send) => {
    const previous = outboundGate();
    const held: Array<unknown> = [];
    const sent: string[] = [];
    const { password } = makeDecoys();
    await using fixture = loopbackGitHub(async (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json({ token: "fixture", expires_at: expiresAt });
      }
      sent.push(await request.text());
      if (reply === "empty") {
        return new Response(null, { status: 204 });
      }
      return Response.json(reply === "list" ? [] : { url: url.origin + edit });
    });
    setOutboundGate({ held: async (record) => void held.push(record) });
    try {
      await fixture.app.request(42, "POST", comments, {
        body: `credential ${password}`,
      });
    } finally {
      setOutboundGate(previous);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(password);
    expect(sent[0]).toContain("allow");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      where: { repository: "acme/app", number: 9 },
      send,
    });
  },
);

test("GraphQL keeps operation fields and nested nulls, but errors take precedence over partial data", async () => {
  const data = { repository: { name: "demo", issue: null } };
  await using fixture = loopbackGitHub((request) => {
    if (new URL(request.url).pathname.endsWith("/access_tokens")) {
      return Response.json({ token: "fixture", expires_at: expiresAt });
    }
    return request.headers.get("authorization") === "token fixture"
      ? Response.json({ data, extensions: { cost: 1 } })
      : Response.json({
          data,
          errors: [
            { message: "permission denied", path: ["repository"] },
            { message: "retry" },
          ],
        });
  });
  expect(await fixture.app.graphql(42, "query")).toEqual(data);
  await expect(fixture.app.graphqlAs("user", "query")).rejects.toMatchObject({
    status: 200,
    message: "graphql: permission denied; retry",
  });
});

test("GraphQL allowNotFound returns partial data only when every error is NOT_FOUND", async () => {
  const data = { nodes: [{ id: "I_1" }, null] };
  let mode: "not_found" | "mixed" = "not_found";
  await using fixture = loopbackGitHub(() =>
    Response.json({
      data,
      errors:
        mode === "not_found"
          ? [
              {
                type: "NOT_FOUND",
                message:
                  "Could not resolve to a node with the global id of 'I_missing'.",
              },
            ]
          : [
              {
                type: "NOT_FOUND",
                message:
                  "Could not resolve to a node with the global id of 'I_missing'.",
              },
              { type: "FORBIDDEN", message: "forbidden" },
            ],
    }),
  );
  // Default remains fail-closed even for NOT_FOUND.
  await expect(fixture.app.graphqlAs("user", "query")).rejects.toMatchObject({
    status: 200,
  });
  // Opt-in returns partial data when all errors are NOT_FOUND.
  expect(
    await fixture.app.graphqlAs("user", "query", {}, { allowNotFound: true }),
  ).toEqual(data);
  // Mixed NOT_FOUND + FORBIDDEN still fails closed.
  mode = "mixed";
  await expect(
    fixture.app.graphqlAs("user", "query", {}, { allowNotFound: true }),
  ).rejects.toMatchObject({
    status: 200,
    message: expect.stringContaining("forbidden"),
  });
});

test.each(["", "{}", '{"data":null}'])(
  "rejects missing GraphQL data %j",
  async (body) => {
    await using fixture = loopbackGitHub(() => new Response(body));
    await expect(fixture.app.graphqlAs("user", "query")).rejects.toMatchObject({
      status: 502,
      message: "Missing GitHub GraphQL data",
    });
  },
);

test.each([
  "null",
  '{"data":[]}',
  '{"data":1}',
  '{"errors":"bad"}',
  '{"errors":[{}]}',
])("rejects invalid GraphQL envelope %j", async (body) => {
  await using fixture = loopbackGitHub(() => new Response(body));
  await expect(fixture.app.graphqlAs("user", "query")).rejects.toMatchObject({
    status: 502,
    message: "Invalid GitHub GraphQL response",
  });
});

test.each([404, 503])(
  "a failed installation or token request (%i) is not a missing account",
  async (status) => {
    await using fixture = loopbackGitHub((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/orgs/acme/installation") {
        return status === 503
          ? new Response(null, { status })
          : Response.json({ id: 42 });
      }
      return new Response(null, {
        status: path.endsWith("/access_tokens") ? 404 : 500,
      });
    });
    await expect(fixture.app.accountType("acme")).rejects.toMatchObject({
      status,
    });
  },
);

test.each([0, -1, 1.5, "42", null])(
  "invalid installation id %p is not cached",
  async (id) => {
    let calls = 0;
    await using fixture = loopbackGitHub(() =>
      Response.json({ id: ++calls === 1 ? id : 42, extra: true }),
    );
    const { app } = fixture;

    await expect(app.installationFor("acme")).rejects.toThrow();
    expect(await app.installationFor("acme")).toBe(42);
    expect(await app.installationFor("ACME")).toBe(42);
    expect(calls).toBe(2);
  },
);

test("account lookup falls back to another installation and caches only recognized types", async () => {
  let type = "unexpected";
  await using fixture = loopbackGitHub((request) => {
    switch (new URL(request.url).pathname) {
      case "/app/installations":
        return Response.json([{ id: 42 }]);
      case "/app/installations/42/access_tokens":
        return Response.json({ token: "fixture", expires_at: expiresAt });
      case "/users/acme":
        return Response.json({ type, extra: true });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const { app } = fixture;

  await expect(app.accountType("acme")).rejects.toThrow();
  type = "Organization";
  expect(await app.accountType("acme")).toBe("Organization");
  expect(await app.accountType("ACME")).toBe("Organization");
  expect(await app.accountType("missing")).toBeUndefined();
});

test("no installations is different from a missing account", async () => {
  await using fixture = loopbackGitHub((request) =>
    new URL(request.url).pathname === "/app/installations"
      ? Response.json([])
      : new Response(null, { status: 404 }),
  );
  await expect(fixture.app.accountType("acme")).rejects.toMatchObject({
    status: 503,
  });
});

test("installation tokens are cached by installation and repository until the five-minute cutoff", async () => {
  const cutoff = Date.parse(expiresAt) - 5 * 60_000;
  let now = cutoff - 1;
  const requests: Array<unknown> = [];
  await using fixture = loopbackGitHub(
    async (request) => {
      requests.push([
        request.method,
        new URL(request.url).pathname,
        request.headers.get("authorization"),
        await request.json(),
      ]);
      return Response.json(
        { token: `synthetic-${requests.length}`, expires_at: expiresAt },
        { status: 201 },
      );
    },
    () => now,
  );
  const { app } = fixture;

  expect(await app.installationToken(42, "one")).toBe("synthetic-1");
  expect(await app.installationToken(42, "one")).toBe("synthetic-1");
  expect(await app.installationToken(42, "two")).toBe("synthetic-2");
  expect(await app.installationToken(43, "one")).toBe("synthetic-3");
  expect(await app.installationToken(42)).toBe("synthetic-4");
  now = cutoff;
  expect(await app.installationToken(42, "one")).toBe("synthetic-5");

  const scopes = [
    [42, { repositories: ["one"] }],
    [42, { repositories: ["two"] }],
    [43, { repositories: ["one"] }],
    [42, {}],
    [42, { repositories: ["one"] }],
  ] as const;
  expect(requests).toEqual(
    scopes.map(([id, body]) => [
      "POST",
      `/app/installations/${id}/access_tokens`,
      "Bearer synthetic-app-jwt",
      body,
    ]),
  );
});

test("scoped tokens are fresh, preserve the wire expiry, and send requested permissions", async () => {
  const permissions = { contents: "read" } as const;
  const bodies: Array<unknown> = [];
  await using fixture = loopbackGitHub(async (request) => {
    bodies.push(await request.json());
    return Response.json(
      {
        token: `synthetic-${bodies.length}`,
        expires_at: expiresAt,
        permissions,
      },
      { status: 201 },
    );
  });
  const { app } = fixture;

  expect(await app.scopedToken(42, "one", permissions)).toEqual({
    token: "synthetic-1",
    expiresAt,
  });
  expect(await app.scopedToken(42, "one", permissions)).toEqual({
    token: "synthetic-2",
    expiresAt,
  });
  expect(await app.scopedToken(42, ["one", "two"], permissions)).toEqual({
    token: "synthetic-3",
    expiresAt,
  });
  expect(await app.scopedToken(42, null, permissions)).toEqual({
    token: "synthetic-4",
    expiresAt,
  });
  expect(bodies).toEqual([
    { repositories: ["one"], permissions },
    { repositories: ["one"], permissions },
    { repositories: ["one", "two"], permissions },
    { permissions },
  ]);
});

test.each([
  ["empty token", { token: "", expires_at: expiresAt }],
  ["whitespace-only token", { token: " ", expires_at: expiresAt }],
  ["embedded whitespace", { token: "bad token", expires_at: expiresAt }],
  ["NUL in token", { token: "bad\0token", expires_at: expiresAt }],
  ["emoji in token", { token: "bad\u{1F642}token", expires_at: expiresAt }],
  ["non-string token", { token: 1, expires_at: expiresAt }],
  ["missing expiry", { token: "synthetic-invalid" }],
  [
    "expiry at the current instant",
    { token: "synthetic-invalid", expires_at: "2030-03-20T09:00:00.123Z" },
  ],
  ["null expiry", { token: "synthetic-invalid", expires_at: null }],
  [
    "non-ISO expiry",
    { token: "synthetic-invalid", expires_at: "March 20, 2030" },
  ],
  [
    "invalid ISO expiry",
    { token: "synthetic-invalid", expires_at: "2030-02-30T10:00:00Z" },
  ],
] as const)(
  "both token paths reject %s without caching it",
  async (_name, body) => {
    const recovered = { token: "synthetic-recovered", expires_at: expiresAt };
    let serveRecovered = false;
    await using fixture = loopbackGitHub(() =>
      Response.json(serveRecovered ? recovered : body, { status: 201 }),
    );
    const { app } = fixture;

    await expect(app.installationToken(42, "one")).rejects.toThrow(
      "Invalid GitHub installation token response",
    );
    await expect(
      app.scopedToken(42, "one", { contents: "read" }),
    ).rejects.toThrow("Invalid GitHub installation token response");

    serveRecovered = true;
    expect(await app.installationToken(42, "one")).toBe(recovered.token);
  },
);

test("token endpoint failures do not expose credential response text", async () => {
  let validJson = false;
  await using fixture = loopbackGitHub(() =>
    validJson
      ? Response.json({ message: "synthetic-response-marker" }, { status: 403 })
      : new Response('{"token":"synthetic-response-marker",}', { status: 201 }),
  );
  const { app } = fixture;

  await expect(app.installationToken(42)).rejects.toMatchObject({
    status: 502,
    message: "Invalid JSON in GitHub installation token response",
  });

  validJson = true;
  await expect(app.scopedToken(42, null, {})).rejects.toMatchObject({
    status: 403,
    message: "GitHub installation token request failed (403)",
  });
});
