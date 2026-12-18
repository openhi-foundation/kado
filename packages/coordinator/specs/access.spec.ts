import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { PoolSettings, PROTOCOL_VERSION } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  CliAccess,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  normalizeUserCode,
  Router,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type OrgRole,
} from "../src";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const ADMIN = "kat_operator";

/** Who is what in each organization, as the GitHub App would say. */
const ROLES: Record<string, Record<string, OrgRole>> = {
  initech: { ada: "admin", bob: "member" },
};

const setup = async () => {
  const tableName = `kado-access-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-11-11T12:00:00.000Z");
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(joinPath(tmpdir(), "kado-art-")),
    ),
    now: () => now,
  });
  await coordinator.pools.put(
    "initech",
    PoolSettings.parse({ mode: "on-demand", slots: 2 }),
  );
  await coordinator.pools.assignOwner("initech", "initech");
  const notified: Array<string> = [];
  // GitHub, faked: the callback's code is the login that signed in.
  const access = new CliAccess({
    client,
    tableName,
    coordinator,
    signIn: {
      url: (state) =>
        `https://github.example/login/oauth/authorize?state=${encodeURIComponent(state)}`,
      login: async (code) => code,
    },
    stateKey: "test-state-key",
    role: async (owner, login) => ROLES[owner]?.[login] ?? "none",
    notify: async (owner, text) => {
      notified.push(`${owner}: ${text}`);
    },
    now: () => now,
  });
  const router = new Router({
    coordinator,
    adminToken: async () => ADMIN,
    access,
  });
  const call = async (
    method: string,
    path: string,
    options: {
      body?: unknown;
      token?: string;
      query?: Record<string, string>;
    } = {},
  ) =>
    router.handle({
      method,
      path,
      headers: {
        host: "api.kado.test",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      ...(options.query ? { query: options.query } : {}),
    });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  /** Sign in as `login` the whole way: start, open the page, GitHub, poll. */
  const signIn = async (login: string) => {
    const start = (await call("POST", "/v1/auth/device", {
      body: { machineName: "studio-mac" },
    })) as { status: number; body: Record<string, string> };
    const page = await call("GET", "/v1/auth/device", {
      query: { code: start.body.userCode },
    });
    const state = /state=([^"&]+)/.exec(String(page.body))![1];
    await call("GET", "/v1/oauth/slack", {
      query: { state: decodeURIComponent(state), code: login },
    });
    const done = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: start.body.deviceCode },
    });
    return (done.body as { token: string }).token;
  };

  const joinPool = (token: string, machineName = "studio-mac") =>
    call("POST", "/v1/me/workers", {
      token,
      body: {
        pool: "initech",
        sizes: ["small", "medium"],
        local: true,
        localModel: "qwen3:8b",
        machineName,
        platform: "darwin",
        versions: { protocol: PROTOCOL_VERSION, worker: "0.2.0", adapters: {} },
      },
    });

  return { coordinator, call, advance, signIn, join: joinPool, notified };
};

describe("CLI sign-in", () => {
  it("shows a code, waits for GitHub, then hands the session over once", async () => {
    const { call } = await setup();
    const start = await call("POST", "/v1/auth/device", {
      body: { machineName: "studio-mac" },
    });
    expect(start.status).toBe(200);
    const begun = start.body as {
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete: string;
      interval: number;
    };
    expect(begun.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(begun.verificationUri).toBe("https://api.kado.test/v1/auth/device");
    expect(begun.verificationUriComplete).toContain(begun.userCode);

    const pending = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: begun.deviceCode },
    });
    expect(pending.body).toEqual({ status: "pending" });

    // The page names the computer and shows the code to compare.
    const page = await call("GET", "/v1/auth/device", {
      query: { code: begun.userCode.toLowerCase() },
    });
    expect(page.headers?.["content-type"]).toContain("text/html");
    expect(String(page.body)).toContain("studio-mac");
    expect(String(page.body)).toContain(begun.userCode);
    const state = decodeURIComponent(
      /state=([^"&]+)/.exec(String(page.body))![1],
    );

    // GitHub sends the person back on the App's one callback.
    const back = await call("GET", "/v1/oauth/slack", {
      query: { state, code: "ada" },
    });
    expect(back.status).toBe(200);
    expect(String(back.body)).toContain("Signed in as ada");

    const done = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: begun.deviceCode },
    });
    const session = done.body as { status: string; token: string };
    expect(session.status).toBe("approved");
    expect(session.token).toStartWith("kus_");

    // Only once.
    const again = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: begun.deviceCode },
    });
    expect(again.status).toBe(401);

    const me = await call("GET", "/v1/me", { token: session.token });
    expect(me.body).toEqual({ login: "ada" });

    await call("DELETE", "/v1/me/session", { token: session.token });
    expect((await call("GET", "/v1/me", { token: session.token })).status).toBe(
      401,
    );
  });

  it("refuses a wrong device code, an unknown code and an expired sign-in", async () => {
    const { call, advance } = await setup();
    const start = (await call("POST", "/v1/auth/device", {})).body as {
      deviceCode: string;
      userCode: string;
    };
    const forged = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: `${start.deviceCode.split(".")[0]}.not-it` },
    });
    expect(forged.status).toBe(401);

    const unknown = await call("GET", "/v1/auth/device", {
      query: { code: "BBBB-BBBB" },
    });
    expect(String(unknown.body)).toContain("expired or was already used");

    advance(16 * 60_000);
    const late = await call("POST", "/v1/auth/device/token", {
      body: { deviceCode: start.deviceCode },
    });
    expect(late.status).toBe(400);
    expect(normalizeUserCode(start.userCode)).toHaveLength(8);
  });

  it("leaves other OAuth returns to their integration", async () => {
    const { call } = await setup();
    const other = await call("GET", "/v1/oauth/slack", {
      query: { state: "someone-elses", code: "x" },
    });
    expect(other.status).toBe(404);
  });
});

describe("joining a pool from the CLI", () => {
  it("lists only pools of organizations the person belongs to", async () => {
    const { call, signIn } = await setup();
    const ada = await signIn("ada");
    const pools = await call("GET", "/v1/me/pools", { token: ada });
    expect(pools.body).toEqual({
      pools: [{ pool: "initech", owners: ["initech"], admin: true }],
    });
    const eve = await signIn("eve");
    expect((await call("GET", "/v1/me/pools", { token: eve })).body).toEqual({
      pools: [],
    });
  });

  it("enrolls an admin's computer straight into the pool", async () => {
    const { coordinator, join, signIn } = await setup();
    const result = await join(await signIn("ada"));
    const enrolled = result.body as {
      status: string;
      workerId: string;
      token: string;
    };
    expect(enrolled.status).toBe("enrolled");
    const worker = await coordinator.authenticateWorker(enrolled.token);
    expect(worker.memberOf).toBe("initech");
    // No roles: the sizes it can run and whether it runs work locally.
    expect(worker.levels).toEqual(["small", "medium"]);
    expect(worker.local).toBe(true);
    expect(worker.kind).toBe("laptop");
    expect(result.body).toMatchObject({
      pool: "initech",
      sizes: ["small", "medium"],
      local: true,
    });
  });

  it("makes anyone else's a request an admin approves, then the computer starts", async () => {
    const { call, coordinator, join, signIn, notified } = await setup();
    const bob = await signIn("bob");
    const asked = (await join(bob, "bobs-mac")).body as {
      status: string;
      requestId: string;
    };
    expect(asked.status).toBe("pending");
    expect(notified[0]).toContain(`kado worker approve ${asked.requestId}`);
    expect(notified[0]).toContain(
      "small, medium work, on its local model qwen3:8b",
    );

    const poll = () =>
      call("GET", `/v1/me/join-requests/${asked.requestId}`, { token: bob });
    expect((await poll()).body).toEqual({
      status: "pending",
      requestId: asked.requestId,
    });

    // Bob is no admin: he can't approve his own.
    const self = await call(
      "POST",
      `/v1/me/join-requests/${asked.requestId}/approve`,
      { token: bob },
    );
    expect(self.status).toBe(403);

    const ada = await signIn("ada");
    const waiting = (
      (await call("GET", "/v1/me/join-requests", { token: ada })).body as {
        requests: Array<{
          requestId: string;
          machineName: string;
          sizes: Array<string>;
          local: boolean;
          localModel?: string;
        }>;
      }
    ).requests;
    expect(waiting.map((r) => r.machineName)).toEqual(["bobs-mac"]);
    expect(waiting[0]).toMatchObject({
      sizes: ["small", "medium"],
      local: true,
      localModel: "qwen3:8b",
    });
    // Ada narrows it: small work only, never on its local model.
    const approved = await call(
      "POST",
      `/v1/me/join-requests/${asked.requestId}/approve`,
      { token: ada, body: { sizes: ["small"], local: false } },
    );
    expect(approved.body).toMatchObject({
      status: "approved",
      sizes: ["small"],
      local: false,
    });

    const started = (await poll()).body as {
      status: string;
      token: string;
      sizes: Array<string>;
      local: boolean;
    };
    expect(started.status).toBe("enrolled");
    expect(started.sizes).toEqual(["small"]);
    expect(started.local).toBe(false);
    const worker = await coordinator.authenticateWorker(started.token);
    expect(worker.memberOf).toBe("initech");
    expect(worker.levels).toEqual(["small"]);
    expect(worker.local).toBe(false);
    // The credentials are handed over once.
    expect((await poll()).status).toBe(409);
  });

  it("lets an operator see and deny requests", async () => {
    const { call, join, signIn } = await setup();
    const bob = await signIn("bob");
    const asked = (await join(bob)).body as { requestId: string };
    const listed = await call("GET", "/v1/admin/join-requests", {
      token: ADMIN,
    });
    expect((listed.body as { requests: Array<unknown> }).requests).toHaveLength(
      1,
    );
    await call("POST", `/v1/admin/join-requests/${asked.requestId}/deny`, {
      token: ADMIN,
    });
    expect(
      (
        await call("GET", `/v1/me/join-requests/${asked.requestId}`, {
          token: bob,
        })
      ).body,
    ).toEqual({ status: "denied", requestId: asked.requestId });
  });

  it("refuses a join without sizes", async () => {
    const { call, signIn } = await setup();
    const bad = await call("POST", "/v1/me/workers", {
      token: await signIn("ada"),
      body: {
        pool: "initech",
        roles: ["junior"],
        machineName: "m",
        platform: "darwin",
        versions: { protocol: PROTOCOL_VERSION, worker: "0.2.0", adapters: {} },
      },
    });
    expect(bad.status).toBe(400);
  });

  it("refuses a pool the person has nothing to do with", async () => {
    const { join, signIn } = await setup();
    expect((await join(await signIn("eve"))).status).toBe(404);
  });
});
