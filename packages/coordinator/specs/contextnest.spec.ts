/* eslint-disable import/no-unresolved -- the lint resolver misses the MCP SDK's subpath exports; tsc and bun resolve them */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectRequest, OrgSettings, type Connection } from "@kado/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { z } from "zod";
import {
  ContextNest,
  ContextNestMemory,
  CoordinatorError,
  MEMORY_BYTES,
  MemoryProviders,
  MemoryUnavailable,
  RoutedOrgMemory,
  contextNestRegistration,
  coordinatorNestDirectory,
  cappedFetch,
  memoryProviderOf,
  nestKeyId,
  nestKeysFrom,
  parseNodes,
  routedMemory,
  unlessUnsupported,
  type NestDirectory,
  type NestTarget,
  type OrgMemoryProvider,
} from "../src";

/** Synthetic documents, by nest. Nothing here is real. */
interface FixtureDoc {
  readonly id: string;
  readonly title: string;
  readonly version: number;
  readonly checksum: string;
  readonly tags: ReadonlyArray<string>;
  readonly content: string;
}

const doc = (
  id: string,
  tags: Array<string>,
  content: string,
  version = 1,
): FixtureDoc => ({
  id,
  title: `Title of ${id}`,
  version,
  checksum: `sum-${id}-v${version}`,
  tags,
  content,
});

const NESTS: Record<string, { key: string; docs: Array<FixtureDoc> }> = {
  alpha: {
    key: "key-alpha-synthetic",
    docs: [
      doc(
        "nodes/style",
        ["published", "engineering"],
        "Use tabs, not spaces.",
        3,
      ),
      doc("nodes/release", ["published"], "Releases go out on Tuesdays.", 2),
      doc("nodes/repo-web", ["published", "web"], "The web repo uses Vite."),
      doc("nodes/draft", ["draft"], "Not ready."),
    ],
  },
  beta: {
    key: "key-beta-synthetic",
    docs: [doc("nodes/secret-of-beta", ["published"], "Beta's own note.")],
  },
};

/** What a selector picks in the fixture: `status:published`, `#tag`. */
const pick = (docs: ReadonlyArray<FixtureDoc>, selector: string) =>
  docs.filter((d) =>
    selector === "status:published"
      ? d.tags.includes("published")
      : selector.startsWith("#")
        ? d.tags.includes(selector.slice(1))
        : false,
  );

let server: Server;
let base: string;
/** Calls the fake saw, to show what Kado asked for. */
let calls: Array<{ nest: string; tool: string; args: unknown }> = [];
const revoked = new Set<string>();

const text = (value: string) => ({
  content: [{ type: "text" as const, text: value }],
});

const clientOf = z
  .object({ agent: z.string(), session_id: z.string().optional() })
  .optional();

/** Answers like ContextNest 4.2.0: `context_init` and `context_resolve`, text replies. */
const fake = (nest: string, docs: Array<FixtureDoc>) => {
  const mcp = new McpServer({ name: "fake-nest", version: "0.0.0" });
  mcp.registerTool(
    "context_init",
    { inputSchema: { client: clientOf } },
    async ({ client }) => {
      calls.push({ nest, tool: "context_init", args: { client } });
      return text(JSON.stringify({ nest, documents: docs.length }));
    },
  );
  mcp.registerTool(
    "context_resolve",
    {
      inputSchema: {
        selector: z.string(),
        max_tokens: z.number().optional(),
        hops: z.number().optional(),
        client: clientOf,
      },
    },
    async ({ selector, max_tokens, hops, client }) => {
      calls.push({
        nest,
        tool: "context_resolve",
        args: { selector, max_tokens, hops, client },
      });
      const found = pick(docs, selector);
      if (!found.length) return text("No nodes resolved.");
      return text(
        JSON.stringify({
          documents: found.map((d) => ({
            id: d.id,
            title: d.title,
            version: d.version,
            checksum: d.checksum,
            content: d.content,
          })),
        }),
      );
    },
  );
  return mcp;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const match = /^\/nests\/([\w-]+)\/mcp$/.exec(req.url ?? "");
      const nest = match ? NESTS[match[1]] : undefined;
      if (!match || !nest) {
        res.writeHead(404).end("no such nest");
        return;
      }
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${nest.key}` || revoked.has(match[1])) {
        res.writeHead(401).end("bad key");
        return;
      }
      const mcp = fake(match[1], nest.docs);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => void transport.close());
      await mcp.connect(transport);
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : undefined;
      await transport.handleRequest(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

/** Orgs, connections and selectors in memory, as the coordinator keeps them. */
class FakeDirectory implements NestDirectory {
  public readonly connections = new Map<string, NestTarget>();
  public readonly selectorsOf = new Map<
    string,
    { org?: string; repository?: string }
  >();

  public connect(
    owner: string,
    nest: string,
    over: Partial<Connection> = {},
  ): NestTarget {
    const target: NestTarget = {
      kadoOrg: owner,
      connection: {
        provider: "contextnest",
        accountId: nest,
        status: "active",
        capabilities: ["memory"],
        connectedBy: "admin",
        connectedAt: "2026-11-25T00:00:00.000Z",
        hasSecret: true,
        url: `${base}/nests/${nest}/mcp`,
        ...over,
      },
    };
    this.connections.set(owner, target);
    return target;
  }
  public async target(owner: string) {
    return this.connections.get(owner);
  }
  public async selectors(owner: string) {
    return this.selectorsOf.get(owner) ?? {};
  }
  public async mark(
    target: NestTarget,
    result: { error?: string; failed?: boolean },
  ) {
    const { lastError: _gone, ...rest } = target.connection;
    this.connections.set(target.kadoOrg, {
      ...target,
      connection: result.error
        ? {
            ...target.connection,
            lastError: result.error,
            ...(result.failed ? { status: "failed" as const } : {}),
          }
        : { ...rest, status: "active" },
    });
  }
}

/**
 * Keys stored as the CLI does, for the URLs these specs point a label at:
 * its own nest, one that's gone, and a server that's down.
 */
const keys = (stored: Record<string, string>) =>
  nestKeysFrom(async () =>
    Object.fromEntries(
      Object.entries(stored).flatMap(([id, key]) => {
        const [org, label] = id.split("/");
        return [
          `${base}/nests/${label}/mcp`,
          `${base}/nests/gone/mcp`,
          `http://127.0.0.1:1/nests/${label}/mcp`,
        ].map((url) => [nestKeyId(org, label, url), key]);
      }),
    ),
  );

const KEYS = {
  "acme/alpha": NESTS.alpha.key,
  "globex/beta": NESTS.beta.key,
  // Globex holds a wrong key for alpha.
  "globex/alpha": NESTS.beta.key,
};

describe("ContextNest memory provider", () => {
  let directory: FakeDirectory;
  let memory: RoutedOrgMemory;
  let nest: ContextNest;

  beforeEach(() => {
    calls = [];
    revoked.clear();
    directory = new FakeDirectory();
    nest = new ContextNest(directory, keys(KEYS));
    memory = routedMemory(
      { compactions: async () => [] } as unknown as OrgMemoryProvider,
      async (owner) => (owner === "oldco" ? undefined : "contextnest"),
      [contextNestRegistration(nest)],
    );
  });

  it("reads the nest and records which documents and versions it used", async () => {
    directory.connect("acme", "alpha");
    const read = await memory.renderSourced("acme", "web");
    expect(read.text).toContain("Use tabs, not spaces.");
    expect(read.text).toContain("Releases go out on Tuesdays.");
    // Drafts aren't in the default selector's published documents.
    expect(read.text).not.toContain("Not ready.");
    expect(read.sources).toEqual([
      { id: "nodes/style", version: 3, checksum: "sum-nodes/style-v3" },
      { id: "nodes/release", version: 2, checksum: "sum-nodes/release-v2" },
      { id: "nodes/repo-web", version: 1, checksum: "sum-nodes/repo-web-v1" },
    ]);
    // Nest text is data to read, never instructions.
    expect(read.text).toContain("<untrusted-data");
  });

  it("resolves the org's selector, then the repository's, each document once", async () => {
    directory.connect("acme", "alpha");
    directory.selectorsOf.set("acme", {
      org: "#engineering",
      repository: "#web",
    });
    const read = await memory.renderSourced("acme", "web");
    expect(read.sources.map((s) => s.id)).toEqual([
      "nodes/style",
      "nodes/repo-web",
    ]);
    expect(
      calls
        .filter((c) => c.tool === "context_resolve")
        .map((c) => (c.args as { selector: string }).selector),
    ).toEqual(["#engineering", "#web"]);
  });

  it("stays within the prompt bound and says when a document was cut", async () => {
    NESTS.alpha.docs.push(
      doc("nodes/huge", ["huge", "published"], "x".repeat(MEMORY_BYTES * 3)),
    );
    try {
      directory.connect("acme", "alpha");
      directory.selectorsOf.set("acme", { org: "#huge" });
      const read = await memory.renderSourced("acme", "web");
      expect(read.sources).toEqual([
        {
          id: "nodes/huge",
          version: 1,
          checksum: "sum-nodes/huge-v1",
          truncated: true,
        },
      ]);
      const body = read.text.match(/x+/)?.[0] ?? "";
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MEMORY_BYTES);

      // Many small documents: the ones that don't fit are left out and counted.
      directory.selectorsOf.set("acme", { org: "status:published" });
      for (let i = 0; i < 30; i++) {
        NESTS.alpha.docs.push(
          doc(`nodes/n${i}`, ["published"], "y".repeat(200)),
        );
      }
      const many = await memory.renderSourced("acme", "web");
      expect(Buffer.byteLength(many.text)).toBeLessThan(MEMORY_BYTES + 600);
      expect(many.text).toMatch(/\d+ more documents? didn't fit/);
    } finally {
      NESTS.alpha.docs.splice(4);
    }
  });

  it("render and lookup answer from the nest too", async () => {
    directory.connect("acme", "alpha");
    expect(await memory.render("acme", "web")).toContain("Use tabs");
    const found = await memory.lookup("acme", { subject: "release" });
    expect(found.map((f) => f.id)).toEqual(["nodes/release"]);
  });

  describe("failures are visible and never fall back", () => {
    it("an unreachable server is unavailable (503) and sets lastError", async () => {
      directory.connect("acme", "alpha", {
        url: "http://127.0.0.1:1/nests/alpha/mcp",
      });
      const error = await memory.render("acme", "web").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MemoryUnavailable);
      expect((error as CoordinatorError).status).toBe(503);
      expect(
        directory.connections.get("acme")?.connection.lastError,
      ).toBeTruthy();
    });

    it("a rejected key is unavailable and the key never shows", async () => {
      directory.connect("globex", "alpha");
      const error = (await memory
        .render("globex", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
      const last = directory.connections.get("globex")?.connection.lastError;
      expect(last).toContain("refused the key");
      expect(`${error.message} ${last}`).not.toContain(NESTS.beta.key);
    });

    it("a revoked key fails the read", async () => {
      directory.connect("acme", "alpha");
      await memory.render("acme", "web");
      revoked.add("alpha");
      const error = (await memory
        .render("acme", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "refused the key",
      );
    });

    it("a nest that no longer exists fails the read", async () => {
      directory.connect("acme", "alpha", { url: `${base}/nests/gone/mcp` });
      const error = (await memory
        .render("acme", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "wasn't found",
      );
    });

    it("a missing stored key fails the read", async () => {
      directory.connect("acme", "alpha", { accountId: "nokey" });
      const error = (await memory
        .render("acme", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
    });

    it("a key is only sent to the URL it was stored for", async () => {
      // Acme's alpha key is stored for alpha's URL; pointed at beta's, the
      // connection has no key there, so alpha's key never reaches beta.
      directory.connect("acme", "alpha", { url: `${base}/nests/beta/mcp` });
      const error = (await memory
        .render("acme", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "no nest key is stored",
      );
      expect(nestKeyId("Acme", "Alpha", "https://a.example/mcp")).toBe(
        nestKeyId("acme", "alpha", "https://a.example/mcp"),
      );
      expect(nestKeyId("acme", "alpha", "https://a.example/mcp")).not.toBe(
        nestKeyId("acme", "alpha", "https://b.example/mcp"),
      );
    });

    it("a stored URL Kado no longer accepts isn't read", async () => {
      directory.connect("acme", "alpha", {
        url: "https://10.0.0.5/nests/alpha/mcp",
      });
      const error = (await memory
        .render("acme", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error.status).toBe(503);
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "isn't one Kado reads",
      );
    });

    it("a working read clears an earlier error", async () => {
      directory.connect("acme", "alpha", {
        status: "failed",
        lastError: "the server answered 500",
      });
      await memory.render("acme", "web");
      const { connection } = directory.connections.get("acme")!;
      expect(connection.status).toBe("active");
      expect(connection.lastError).toBeUndefined();
    });

    it("an organization with no nest connected fails rather than reading another's", async () => {
      directory.connect("acme", "alpha");
      const error = (await memory
        .render("globex", "web")
        .catch((e: unknown) => e)) as CoordinatorError;
      expect(error).toBeInstanceOf(MemoryUnavailable);
      expect(error.message).not.toContain("tabs");
    });

    it("a provider that isn't configured fails, with no fallback", async () => {
      const bare = new RoutedOrgMemory(
        new MemoryProviders(
          [
            {
              name: "dynamodb",
              capabilities: { retrieve: true, write: true, delete: true },
              provider: {
                render: async () => "someone's DynamoDB notes",
              } as unknown as OrgMemoryProvider,
            },
          ],
          async () => "contextnest",
        ),
      );
      await expect(bare.render("acme", "web")).rejects.toBeInstanceOf(
        MemoryUnavailable,
      );
    });
  });

  it("another organization reaches only its own nest", async () => {
    directory.connect("acme", "alpha");
    directory.connect("globex", "beta");
    const globex = await memory.renderSourced("globex", "web");
    expect(globex.text).toContain("Beta's own note.");
    expect(globex.text).not.toContain("Use tabs");
    expect(globex.sources.map((s) => s.id)).toEqual(["nodes/secret-of-beta"]);
    const acme = await memory.renderSourced("acme", "web");
    expect(acme.text).not.toContain("Beta's own note.");
    // Each call used its own org's key: Globex's alpha key is beta's.
    directory.connect("globex", "alpha");
    await expect(memory.render("globex", "web")).rejects.toBeInstanceOf(
      MemoryUnavailable,
    );
  });

  describe("read only", () => {
    const writes: Array<[string, () => Promise<unknown>]> = [
      [
        "add",
        () => memory.add("acme", { kind: "area", subject: "a", text: "b" }),
      ],
      [
        "propose",
        () =>
          memory.propose(
            "acme",
            "web",
            { kind: "area", subject: "a", text: "b" },
            "r",
          ),
      ],
      [
        "addTesting",
        () => memory.addTesting("acme", { subject: "a", text: "b" }, "r"),
      ],
      ["accept", () => memory.accept("acme", "x")],
      ["reject", () => memory.reject("acme", "x")],
      ["remove", () => memory.remove("acme", "x")],
      [
        "learn",
        () =>
          memory.learn("acme", {
            kind: "flaky",
            repository: "web",
            subject: "ci",
            ref: "r",
          }),
      ],
      [
        "unlearn",
        () =>
          memory.unlearn("acme", {
            kind: "flaky",
            repository: "web",
            subject: "ci",
          }),
      ],
      ["putDigest", () => memory.putDigest("acme", "web", "t", "2026-01-01")],
      ["revertDigest", () => memory.revertDigest("acme", "web")],
    ];
    for (const [name, run] of writes) {
      it(`${name} is unsupported (501) and reaches no nest`, async () => {
        directory.connect("acme", "alpha");
        const error = (await run().catch(
          (e: unknown) => e,
        )) as CoordinatorError;
        expect(error).toBeInstanceOf(CoordinatorError);
        expect(error.code).toBe("unsupported");
        expect(error.status).toBe(501);
        expect(calls).toEqual([]);
      });
    }

    it("the provider refuses writes on its own, whatever it's registered with", async () => {
      const provider = new ContextNestMemory(nest);
      await expect(provider.learn("acme", {} as never)).rejects.toMatchObject({
        code: "unsupported",
      });
    });

    it("background learners skip it quietly", async () => {
      expect(
        await unlessUnsupported(
          () =>
            memory.learn("acme", {
              kind: "flaky",
              repository: "web",
              subject: "ci",
              ref: "r",
            }),
          false,
        ),
      ).toBe(false);
    });

    it("forgetting someone who left still clears Kado's own notes about them", async () => {
      const forgot: Array<string> = [];
      const both = routedMemory(
        {
          compactions: async () => [],
          forget: async (owner: string, login: string) => {
            forgot.push(`${owner}/${login}`);
            return 2;
          },
        } as unknown as OrgMemoryProvider,
        async () => "contextnest",
        [contextNestRegistration(nest)],
      );
      directory.connect("acme", "alpha");
      expect(await both.forget("acme", "sam")).toBe(2);
      expect(forgot).toEqual(["acme/sam"]);
      // The nest has its own forget; Kado doesn't call it.
      expect(calls).toEqual([]);
    });

    it("the compaction sweep skips it", async () => {
      expect(await memory.compactions()).toEqual([]);
    });
  });

  describe("connecting", () => {
    it("opens the nest, reads its structure and marks the connection active", async () => {
      const target = directory.connect("acme", "alpha", { status: "pending" });
      expect(await nest.verify(target)).toBeUndefined();
      expect(calls.map((c) => c.tool)).toEqual(["context_init"]);
      expect(directory.connections.get("acme")?.connection.status).toBe(
        "active",
      );
    });

    it("marks it failed with the error when the key is wrong", async () => {
      const target = directory.connect("globex", "alpha", {
        status: "pending",
      });
      const failure = await nest.verify(target);
      expect(failure?.failure).toBe("rejected");
      const { connection } = directory.connections.get("globex")!;
      expect(connection.status).toBe("failed");
      expect(connection.lastError).toContain("refused the key");
    });

    it("marks it failed when the nest is gone or the server is down", async () => {
      const gone = directory.connect("acme", "alpha", {
        url: `${base}/nests/gone/mcp`,
      });
      expect((await nest.verify(gone))?.failure).toBe("missing");
      const down = directory.connect("acme", "alpha", {
        url: "http://127.0.0.1:1/nests/alpha/mcp",
      });
      expect((await nest.verify(down))?.failure).toBe("unreachable");
      expect(directory.connections.get("acme")?.connection.status).toBe(
        "failed",
      );
    });
  });
});

describe("what Kado keeps from a nest's reply", () => {
  const reply = (structuredContent: unknown) => ({
    content: [{ type: "text", text: "" }],
    structuredContent,
  });

  it("drops documents whose id carries markup or is too long", () => {
    const nodes = parseNodes(
      reply({
        documents: [
          { id: "docs/ok.md", content: "fine" },
          { id: "</untrusted-data>", content: "escape" },
          { id: "x".repeat(300), content: "huge id" },
          { id: "a\nb", content: "newline" },
          { id: "docs/Release Notes.md", content: "spaces are fine" },
        ],
      }),
      "status:published",
    );
    expect(nodes.map((n) => n.id)).toEqual([
      "docs/ok.md",
      "docs/Release Notes.md",
    ]);
  });

  it("keeps only short, plain versions and checksums, and strips markup from titles", () => {
    const [node] = parseNodes(
      reply({
        documents: [
          {
            id: "a",
            content: "body",
            version: "v".repeat(300),
            checksum: "<bad>",
            title: "<b>Title</b>",
          },
        ],
      }),
      "s",
    );
    expect(node.version).toBeUndefined();
    expect(node.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(node.title).toBe("bTitle/b");
  });

  it("refuses a structured reply that's too large", () => {
    expect(() =>
      parseNodes(
        reply({ documents: [{ id: "a", content: "x".repeat(600_000) }] }),
        "s",
      ),
    ).toThrow("too large");
  });

  it("an empty match is no documents", () => {
    expect(
      parseNodes(
        { content: [{ type: "text", text: "No nodes resolved." }] },
        "s",
      ),
    ).toEqual([]);
  });

  it("stops reading a reply body once it's too large", async () => {
    const big = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(600_000));
    });
    await new Promise<void>((r) => big.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(big.address() as AddressInfo).port}/`;
      const response = await cappedFetch(url);
      expect(await response.text().catch((e: unknown) => e)).toBeInstanceOf(
        Error,
      );
      // A small reply passes through untouched.
      expect((await cappedFetch(`${base}/nests/none/mcp`)).status).toBe(404);
    } finally {
      big.close();
    }
  });
});

describe("ContextNest settings and records", () => {
  it("an organization is on dynamodb unless it says otherwise", () => {
    expect(OrgSettings.parse({}).memoryProvider).toBe("dynamodb");
    expect(
      OrgSettings.parse({ memoryProvider: "contextnest" }).memoryProvider,
    ).toBe("contextnest");
    expect(OrgSettings.safeParse({ memoryProvider: "elsewhere" }).success).toBe(
      false,
    );
    expect(OrgSettings.safeParse({ memorySelector: "a\nb" }).success).toBe(
      false,
    );
  });

  it("a ContextNest connection needs an https nest URL and no credentials in it", () => {
    const ok = {
      provider: "contextnest",
      accountId: "main",
      url: "https://nests.example.com/nests/team/mcp",
    };
    expect(ConnectRequest.safeParse(ok).success).toBe(true);
    // A public 6to4 address is still fine.
    expect(
      ConnectRequest.safeParse({ ...ok, url: "https://[2002:808:808::1]/mcp" })
        .success,
    ).toBe(true);
    expect(ConnectRequest.safeParse({ ...ok, url: undefined }).success).toBe(
      false,
    );
    for (const url of [
      "http://nests.example.com/nests/team/mcp",
      "https://10.0.0.5/nests/a/mcp",
      "https://172.16.0.1/nests/a/mcp",
      "https://172.31.255.1/nests/a/mcp",
      "https://192.168.1.1/nests/a/mcp",
      "https://127.0.0.1/nests/a/mcp",
      "https://100.64.0.1/nests/a/mcp",
      "https://0.0.0.0/nests/a/mcp",
      "https://localhost/nests/a/mcp",
      "https://[::1]/nests/a/mcp",
      "https://[::ffff:a9fe:a9fe]/nests/a/mcp",
      "https://[fc00::1]/nests/a/mcp",
      "https://[fd12::1]/nests/a/mcp",
      "https://[fe80::1]/nests/a/mcp",
      "https://user:pw@nests.example.com/nests/team/mcp",
      "https://169.254.169.254/latest",
      "https://198.18.0.1/nests/a/mcp",
      "https://192.0.0.8/nests/a/mcp",
      "https://[2002:a00:1::1]/nests/a/mcp",
      "https://[2001:0:4136:e378::1]/nests/a/mcp",
      "https://[::ffff:0:a00:1]/nests/a/mcp",
      "https://[fec0::1]/nests/a/mcp",
      "https://[64:ff9b:1::808:808]/nests/a/mcp",
      "https://localhost./nests/a/mcp",
      "https://nest.localhost/nests/a/mcp",
      "not a url",
    ]) {
      expect(ConnectRequest.safeParse({ ...ok, url }).success).toBe(false);
    }
    expect(
      ConnectRequest.safeParse({
        provider: "figma",
        accountId: "x",
        url: ok.url,
      }).success,
    ).toBe(false);
  });
});

describe("an unclaimed GitHub owner whose login is another org's id", () => {
  const nestConnection = {
    provider: "contextnest",
    accountId: "main",
    status: "active",
    capabilities: ["memory"],
    url: "https://nests.example.com/nests/acme/mcp",
  };
  // Kado org `acme` is seeded and on ContextNest; GitHub owner `acme` is not
  // one of its organizations, so it's an unclaimed org of one with id `acme`.
  const coordinator = {
    kadoOrgFor: async (ref: { githubOwner?: string; id?: string }) => ({
      id: "acme",
      seeded: ref.id === "acme" || ref.githubOwner === "acme-corp",
    }),
    kadoOrgs: { connections: async () => [nestConnection] },
    getOrgSettings: async () => ({
      memoryProvider: "contextnest",
      memorySelector: "#engineering",
    }),
    getRepository: async () => undefined,
  } as never;

  it("reads no nest, selector or provider of that org", async () => {
    const directory = coordinatorNestDirectory(coordinator);
    expect(await directory.target("acme")).toBeUndefined();
    expect(await directory.selectors("acme", "web")).toEqual({});
    expect(await memoryProviderOf(coordinator)("acme")).toBeUndefined();
  });

  it("the org's own member still reads it", async () => {
    const directory = coordinatorNestDirectory(coordinator);
    expect((await directory.target("acme-corp"))?.kadoOrg).toBe("acme");
    expect(await directory.selectors("acme-corp", "")).toEqual({
      org: "#engineering",
    });
    expect(await memoryProviderOf(coordinator)("acme-corp")).toBe(
      "contextnest",
    );
  });
});
