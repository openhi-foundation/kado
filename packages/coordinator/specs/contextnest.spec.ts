/* eslint-disable import/no-unresolved -- the lint resolver misses the MCP SDK's subpath exports; tsc and bun resolve them */
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import type { Connection } from "@kado/protocol";
import {
  ConnectRequest,
  OrgSettings,
  makeDecoys,
  setDecoyKey,
} from "@kado/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import { z } from "zod";
import { parseConnectionKeys } from "../src/lambda/runtime";
import {
  ContextNest,
  ContextNestMemory,
  CoordinatorError,
  DynamoNestLedger,
  MEMORY_BYTES,
  MemoryProviders,
  MemoryUnavailable,
  RoutedOrgMemory,
  contextNestRegistration,
  coordinatorNestDirectory,
  cappedFetch,
  kadoDocument,
  mcpConnector,
  memoryProviderOf,
  nestKeyId,
  connectionSecretName,
  nestKeysFrom,
  parseNodes,
  routedMemory,
  unlessUnsupported,
  Coordinator,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  OrgMemory,
  createDocumentClient,
  createTable,
  startDynamoDbLocal,
} from "../src";
import type {
  DynamoDbLocal,
  NestDirectory,
  NestTarget,
  OrgMemoryProvider,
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
  body: string | Pick<FixtureDoc, "content" | "version">,
): FixtureDoc => {
  const { content, version } =
    typeof body === "string" ? { content: body, version: 1 } : body;
  return {
    id,
    title: `Title of ${id}`,
    version,
    checksum: `sum-${id}-v${version}`,
    tags,
    content,
  };
};

const NESTS: Record<string, { key: string; docs: Array<FixtureDoc> }> = {
  alpha: {
    key: "key-alpha-synthetic",
    docs: [
      doc("nodes/style", ["published", "engineering"], {
        content: "Use tabs, not spaces.",
        version: 3,
      }),
      doc("nodes/release", ["published"], {
        content: "Releases go out on Tuesdays.",
        version: 2,
      }),
      doc("nodes/repo-web", ["published", "web"], "The web repo uses Vite."),
      doc("nodes/draft", ["draft"], "Not ready."),
    ],
  },
  beta: {
    key: "key-beta-synthetic",
    docs: [doc("nodes/secret-of-beta", ["published"], "Beta's own note.")],
  },
  writer: { key: "key-writer-synthetic", docs: [] },
};

/** What the writable nest holds at the start of each test: people's documents only. */
const writerStart = (): Array<FixtureDoc> => [
  doc("nodes/style", ["published"], "Use tabs, not spaces."),
  doc("nodes/release-process", ["published"], "Releases go out on Tuesdays."),
  // A person's document inside Kado's folder: Kado didn't write it.
  doc("kado/handwritten", ["published"], "Written by a person, not by Kado."),
];
NESTS.writer.docs = writerStart();

/** What a selector picks in the fixture: `status:published`, `#tag`. */
const pick = (docs: ReadonlyArray<FixtureDoc>, selector: string) =>
  docs.filter((d) =>
    selector.startsWith("contextnest://")
      ? !ignoreIdSelector && d.id === selector.slice("contextnest://".length)
      : selector === "status:published"
        ? d.tags.includes("published")
        : selector.startsWith("#")
          ? d.tags.includes(selector.slice(1))
          : false,
  );

let server: Server;
let base: string;
/** Calls the fake saw, to show what Kado asked for. */
let calls: Array<{
  nest: string;
  tool: string;
  args: Record<string, unknown>;
}> = [];
const revoked = new Set<string>();
/** When set, the fake nest's `context_write` fails. */
let failWrites = false;
/** When set, the fake nest answers no id lookup (`contextnest://<id>`). */
let ignoreIdSelector = false;

const text = (value: string) => ({
  content: [{ type: "text" as const, text: value }],
});

const clientOf = z
  .object({ agent: z.string(), session_id: z.string().optional() })
  .optional();

/** Answers like ContextNest 4.2.0 (plus `context_write` and `context_delete`): `context_init` and `context_resolve`, text replies. */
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
      if (!found.length) {
        return text("No nodes resolved.");
      }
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
  mcp.registerTool(
    "context_write",
    {
      inputSchema: {
        id: z.string(),
        title: z.string(),
        content: z.string(),
        tags: z.array(z.string()),
        status: z.enum(["published", "draft"]),
        client: clientOf,
      },
    },
    async ({ id, title, content, tags, status, client }) => {
      calls.push({
        nest,
        tool: "context_write",
        args: { id, title, content, tags, status, client },
      });
      if (failWrites) {
        throw new Error("write failed");
      }
      const written = {
        id,
        title,
        version: 1,
        checksum: `sum-${id}`,
        tags: [...tags, status],
        content,
      };
      const at = docs.findIndex((d) => d.id === id);
      if (at >= 0) {
        docs[at] = written;
      } else {
        docs.push(written);
      }
      return text(JSON.stringify({ id }));
    },
  );
  mcp.registerTool(
    "context_delete",
    { inputSchema: { id: z.string(), client: clientOf } },
    async ({ id, client }) => {
      calls.push({ nest, tool: "context_delete", args: { id, client } });
      const at = docs.findIndex((d) => d.id === id);
      if (at >= 0) {
        docs.splice(at, 1);
      }
      return text(JSON.stringify({ id }));
    },
  );
  return mcp;
};

const listen = async (http: Server) => {
  await new Promise<void>((resolve) => {
    http.listen(0, "127.0.0.1", resolve);
  });
  const address: AddressInfo | string | null = http.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const match = /^\/nests\/([\w-]+)\/mcp$/.exec(req.url ?? "");
      if (!match || !NESTS[match[1]]) {
        res.writeHead(404).end("no such nest");
        return;
      }
      const nest = NESTS[match[1]];
      const auth = req.headers.authorization;
      void (async () => {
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
      })().catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
  });
  base = await listen(server);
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
            status: result.failed ? "failed" : target.connection.status,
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
  "acme/writer": NESTS.writer.key,
};

const client = createDocumentClient({
  ...LOCAL_AWS_CONFIG,
  endpoint: "http://127.0.0.1:1",
});
const member = async (_owner: string, login: string) => login !== "departed";
const writes = () =>
  calls.filter((c) => ["context_write", "context_delete"].includes(c.tool));
const kadoDocs = () =>
  NESTS.writer.docs.filter(
    (d) => d.id.startsWith("kado/") && d.tags.includes("kado"),
  );
const people = () =>
  NESTS.writer.docs
    .filter((d) => !d.tags.includes("kado"))
    .map((d) => ({ ...d }));
const reply = (structuredContent: unknown) => ({
  content: [{ type: "text", text: "" }],
  structuredContent,
});

describe("ContextNest memory provider", () => {
  let directory: FakeDirectory;
  let memory: RoutedOrgMemory;
  let nest: ContextNest;
  let local: OrgMemoryProvider;
  const route = (registration = contextNestRegistration(nest)) =>
    routedMemory(
      local,
      async (owner) => (owner === "oldco" ? undefined : "contextnest"),
      [registration],
    );
  const connect = () =>
    directory.connect("acme", "writer", {
      capabilities: ["memory", "memory-write"],
    });

  beforeEach(() => {
    calls = [];
    failWrites = false;
    NESTS.writer.docs = writerStart();
    revoked.clear();
    directory = new FakeDirectory();
    nest = new ContextNest(directory, keys(KEYS));
    local = new OrgMemory(client, "contextnest");
    local.compactions = async () => [];
    local.forget = async () => 0;
    memory = route();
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
        .map((c) => c.args.selector),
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
      const read = memory.render("acme", "web");
      await expect(read).rejects.toBeInstanceOf(MemoryUnavailable);
      await expect(read).rejects.toMatchObject({ status: 503 });
      expect(
        directory.connections.get("acme")?.connection.lastError,
      ).toBeTruthy();
    });

    it("a rejected key is unavailable and the key never shows", async () => {
      directory.connect("globex", "alpha");
      const error = await memory
        .render("globex", "web")
        .catch((e: unknown) => e);
      assert(error instanceof CoordinatorError);
      expect(error.status).toBe(503);
      const last = directory.connections.get("globex")?.connection.lastError;
      expect(last).toContain("refused the key");
      expect(`${error.message} ${last}`).not.toContain(NESTS.beta.key);
    });

    it("a revoked key fails the read", async () => {
      directory.connect("acme", "alpha");
      await memory.render("acme", "web");
      revoked.add("alpha");
      await expect(memory.render("acme", "web")).rejects.toMatchObject({
        status: 503,
      });
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "refused the key",
      );
    });

    it("a nest that no longer exists fails the read", async () => {
      directory.connect("acme", "alpha", { url: `${base}/nests/gone/mcp` });
      await expect(memory.render("acme", "web")).rejects.toMatchObject({
        status: 503,
      });
      expect(directory.connections.get("acme")?.connection.lastError).toContain(
        "wasn't found",
      );
    });

    it("a missing stored key fails the read", async () => {
      directory.connect("acme", "alpha", { accountId: "nokey" });
      await expect(memory.render("acme", "web")).rejects.toMatchObject({
        status: 503,
      });
    });

    it("a key is only sent to the URL it was stored for", async () => {
      // Acme's alpha key is stored for alpha's URL; pointed at beta's, the
      // connection has no key there, so alpha's key never reaches beta.
      directory.connect("acme", "alpha", { url: `${base}/nests/beta/mcp` });
      await expect(memory.render("acme", "web")).rejects.toMatchObject({
        status: 503,
      });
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
      await expect(memory.render("acme", "web")).rejects.toMatchObject({
        status: 503,
      });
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
      const error = await memory
        .render("globex", "web")
        .catch((e: unknown) => e);
      assert(error instanceof CoordinatorError);
      expect(error).toBeInstanceOf(MemoryUnavailable);
      expect(error.message).not.toContain("tabs");
    });

    it("a provider that isn't configured fails, with no fallback", async () => {
      local.render = async () => "someone's DynamoDB notes";
      const bare = new RoutedOrgMemory(
        new MemoryProviders(
          [
            {
              name: "dynamodb",
              capabilities: { retrieve: true, write: true, delete: true },
              provider: local,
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
    const fact: Parameters<OrgMemoryProvider["learn"]>[1] = {
      kind: "flaky",
      repository: "web",
      subject: "ci",
      ref: "r",
    };
    const cases: Array<[string, () => Promise<object | boolean | void>]> = [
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
      ["learn", () => memory.learn("acme", fact)],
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
    for (const [name, run] of cases) {
      it(`${name} is unsupported (501) and reaches no nest`, async () => {
        directory.connect("acme", "alpha");
        const result = run();
        await expect(result).rejects.toBeInstanceOf(CoordinatorError);
        await expect(result).rejects.toMatchObject({ code: "unsupported" });
        await expect(result).rejects.toMatchObject({ status: 501 });
        expect(calls).toEqual([]);
      });
    }

    it("the provider refuses writes on its own, whatever it's registered with", async () => {
      const provider = new ContextNestMemory(nest);
      await expect(provider.learn("acme", fact)).rejects.toMatchObject({
        code: "unsupported",
      });
    });

    it("background learners skip it quietly", async () => {
      expect(
        await unlessUnsupported(() => memory.learn("acme", fact), false),
      ).toBe(false);
    });

    it("forgetting someone who left still clears Kado's own notes about them", async () => {
      const forgot: Array<string> = [];
      local.forget = async (owner, login) => {
        forgot.push(`${owner}/${login}`);
        return 2;
      };
      directory.connect("acme", "alpha");
      expect(await memory.forget("acme", "sam")).toBe(2);
      expect(forgot).toEqual(["acme/sam"]);
      // The nest has its own forget; Kado doesn't call it.
      expect(calls).toEqual([]);
    });

    it("the compaction sweep skips it", async () => {
      expect(await memory.compactions()).toEqual([]);
    });
  });

  describe("read and write", () => {
    it("proposes into a draft in Kado's folder, and a draft isn't read until an operator accepts it", async () => {
      connect();
      const before = people();
      expect(
        await memory.propose(
          "acme",
          "web",
          {
            kind: "area",
            subject: "web/deploy",
            text: "Deploys run on Fridays.",
          },
          "run_1#0",
        ),
      ).toBe(true);
      expect(kadoDocs().map((d) => d.id)).toHaveLength(1);
      const [draft] = kadoDocs();
      expect(draft.id).toMatch(/^kado\/agt_/);
      expect(draft.tags).toContain("draft");
      expect((await memory.renderSourced("acme", "web")).text).not.toContain(
        "Deploys run on Fridays.",
      );
      const listed = await memory.list("acme");
      expect(listed.find((n) => n.status === "proposed")?.subject).toBe(
        "web/deploy",
      );

      const accepted = await memory.accept(
        "acme",
        draft.id.slice("kado/".length),
      );
      expect(accepted.status).toBe("active");
      expect(kadoDocs()[0].tags).toContain("published");
      expect((await memory.renderSourced("acme", "web")).text).toContain(
        "Deploys run on Fridays.",
      );
      // People's documents are exactly as they were.
      expect(people()).toEqual(before);
    });

    it("proposes once per ref", async () => {
      connect();
      const proposal = { kind: "area" as const, subject: "a", text: "b" };
      expect(await memory.propose("acme", "web", proposal, "r#0")).toBe(true);
      expect(await memory.propose("acme", "web", proposal, "r#0")).toBe(false);
      expect(kadoDocs()).toHaveLength(1);
    });

    it("rejecting a proposal deletes its draft", async () => {
      connect();
      await memory.propose(
        "acme",
        "web",
        { kind: "area", subject: "a", text: "b" },
        "r#1",
      );
      await memory.reject("acme", kadoDocs()[0].id.slice(5));
      expect(kadoDocs()).toEqual([]);
    });

    it("writes only under kado/ and never modifies or deletes a person's document", async () => {
      connect();
      const before = people();
      await memory.publish(
        "acme",
        "web",
        {
          kind: "decision",
          subject: "Releases",
          text: "Release on Wednesdays.",
          by: "sam",
          said: "https://github.com/acme/web/issues/1#issuecomment-1",
          run: "run_2",
        },
        "run_2#0",
      );
      await memory.addTesting(
        "acme",
        { subject: "web", text: "Staging at x." },
        "t#0",
      );
      await memory.add("acme", {
        kind: "area",
        subject: "ops",
        text: "Pager.",
      });
      expect(writes().length).toBeGreaterThan(0);
      for (const c of writes()) {
        expect(c.args.id).toMatch(/^kado\//);
      }
      // A person's document, even one in kado/, can't be removed through Kado.
      for (const id of [
        "handwritten",
        "kado/handwritten",
        "style",
        "nodes/style",
      ]) {
        await expect(memory.remove("acme", id)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(memory.accept("acme", id)).rejects.toMatchObject({
          code: "not_found",
        });
      }
      expect(calls.filter((c) => c.tool === "context_delete")).toEqual([]);
      expect(people()).toEqual(before);
      // ...and the session itself refuses an id outside the folder.
      const session = await (
        await import("../src")
      ).mcpConnector(`${base}/nests/writer/mcp`, NESTS.writer.key);
      await expect(
        session.write({
          id: "nodes/style",
          title: "x",
          content: "overwritten",
          published: true,
        }),
      ).rejects.toThrow("isn't in kado/");
      await expect(session.remove("nodes/style")).rejects.toThrow(
        "isn't in kado/",
      );
      await session.close();
      expect(people()).toEqual(before);
    });

    it("people's notes come first and outrank Kado's on the same subject", async () => {
      connect();
      await memory.addTesting(
        "acme",
        { subject: "z-kado-note", text: "Kado fact." },
        "t#1",
      );
      // Same title as a person's document: the person's wins.
      await memory.add("acme", {
        kind: "area",
        subject: "Title of nodes/style",
        text: "Kado says spaces.",
      });
      const read = await memory.renderSourced("acme", "web");
      expect(read.text).toContain("Use tabs, not spaces.");
      expect(read.text).not.toContain("Kado says spaces.");
      const body = read.text;
      expect(body.indexOf("Use tabs")).toBeLessThan(body.indexOf("Kado fact."));
      expect(read.sources[0].id).toBe("nodes/style");
    });

    it("a newer decision on the same subject supersedes Kado's older one, never a person's", async () => {
      connect();
      let now = new Date("2026-11-25T00:00:00.000Z");
      const timedMemory = route({
        ...contextNestRegistration(nest),
        provider: new ContextNestMemory(nest, () => now),
      });
      const decision = {
        kind: "decision" as const,
        subject: "Releases",
        by: "sam",
        said: "https://github.com/acme/web/issues/1#issuecomment-1",
        run: "run",
      };
      await timedMemory.publish(
        "acme",
        "web",
        { ...decision, text: "Release on Mondays." },
        "r#a",
      );
      now = new Date(now.getTime() + 5);
      await timedMemory.publish(
        "acme",
        "web",
        { ...decision, text: "Release on Wednesdays." },
        "r#b",
      );
      const body = (await timedMemory.renderSourced("acme", "web")).text;
      expect(body).toContain("Release on Wednesdays.");
      expect(body).not.toContain("Release on Mondays.");
      // The older one is kept in the nest, linked from the newer.
      expect(kadoDocs()).toHaveLength(2);
      expect(
        kadoDocs().some((d) => d.content.includes('supersedes: "kdo_')),
      ).toBe(true);
      expect(body).toContain("Releases go out on Tuesdays.");
    });

    it("leaves out notes by people who are no longer members, and forgetting removes Kado's notes about them", async () => {
      connect();
      await memory.publish(
        "acme",
        "web",
        {
          kind: "decision",
          subject: "Gone",
          text: "Departed decided this.",
          by: "departed",
          said: "https://github.com/acme/web/issues/2#issuecomment-2",
          run: "run",
        },
        "r#c",
      );
      await memory.addTesting(
        "acme",
        { subject: "kept", text: "Unrelated fact." },
        "t#2",
      );

      const rendered = await memory.render("acme", "web", member);
      expect(rendered).not.toContain("Departed decided this.");
      expect(rendered).toContain("Unrelated fact.");
      const before = people();
      expect(await memory.forget("acme", "departed")).toBe(1);
      expect(kadoDocs()).toHaveLength(1);
      expect(people()).toEqual(before);
    });

    it("refuses ids that climb out of the folder, in the connector and in the coordinator, before any call", async () => {
      connect();
      const bad = [
        "kado/..",
        "kado/.",
        "kado/../nodes/style",
        "kado/a..b",
        "kado/.hidden",
        "kado/",
        "kado/a/b",
      ];
      const session = await mcpConnector(
        `${base}/nests/writer/mcp`,
        NESTS.writer.key,
      );
      calls = [];
      for (const id of bad) {
        await expect(
          session.write({ id, title: "x", content: "y", published: true }),
        ).rejects.toThrow("isn't in kado/");
        await expect(session.remove(id)).rejects.toThrow("isn't in kado/");
        await expect(
          nest.write("acme", { id, title: "x", content: "y", published: true }),
        ).rejects.toMatchObject({ code: "bad_request" });
        await expect(nest.delete("acme", id)).rejects.toMatchObject({
          code: "bad_request",
        });
      }
      await session.close();
      expect(calls).toEqual([]);
    });

    it("a person's document in kado/, tagged and formatted like Kado's, is never Kado's", async () => {
      connect();
      const body = kadoDocument({
        id: "kdo_forged",
        owner: "acme",
        kind: "decision",
        subject: "Releases",
        text: "Person-written: deploy by hand.",
        source: "kado",
        status: "active",
        by: "departed",
        count: 1,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastSeenAt: "2026-12-01T00:00:00.000Z",
      });
      NESTS.writer.docs.push({
        ...doc("kado/kdo_forged", ["kado", "published"], body),
        title: "Releases",
      });
      const copy = () => ({
        ...NESTS.writer.docs.find((d) => d.id === "kado/kdo_forged")!,
      });
      const before = copy();
      // Kado's own note on the same subject: the person's outranks it.
      await memory.publish(
        "acme",
        "web",
        {
          kind: "decision",
          subject: "Releases",
          text: "Kado's own decision.",
          by: "sam",
          said: "https://github.com/acme/web/issues/1#issuecomment-1",
          run: "run",
        },
        "f#0",
      );

      // Membership filtering doesn't drop it: it isn't a Kado note.
      const read = await memory.render("acme", "web", member);
      expect(read).toContain("Person-written: deploy by hand.");
      expect(read).not.toContain("Kado's own decision.");
      // Not forgotten, removed, accepted or overwritten.
      expect(await memory.forget("acme", "departed")).toBe(0);
      for (const id of ["kdo_forged", "kado/kdo_forged"]) {
        await expect(memory.remove("acme", id)).rejects.toMatchObject({
          code: "not_found",
        });
        await expect(memory.accept("acme", id)).rejects.toMatchObject({
          code: "not_found",
        });
      }
      await expect(
        nest.delete("acme", "kado/kdo_forged"),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(
        calls.filter(
          (c) => c.tool === "context_delete" && c.args.id === "kado/kdo_forged",
        ),
      ).toEqual([]);
      expect(copy()).toEqual(before);
    });

    it("a Kado note a person edited in the nest stops being Kado's", async () => {
      connect();
      await memory.add("acme", {
        kind: "area",
        subject: "ops",
        text: "Pager.",
      });
      const [mine] = kadoDocs();
      const at = NESTS.writer.docs.findIndex((d) => d.id === mine.id);
      NESTS.writer.docs[at] = {
        ...mine,
        content: `${mine.content}\nEdited by a person.`,
      };
      const edited = { ...NESTS.writer.docs[at] };
      await expect(
        memory.remove("acme", mine.id.slice(5)),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(NESTS.writer.docs[at]).toEqual(edited);
    });

    it("a pending proposal never reaches a run, even read back without its draft tag", async () => {
      connect();
      await memory.propose(
        "acme",
        "web",
        {
          kind: "area",
          subject: "web/deploy",
          text: "Deploys run on Fridays.",
        },
        "d#0",
      );
      const at = NESTS.writer.docs.findIndex((d) =>
        d.id.startsWith("kado/agt_"),
      );
      // The nest hands it back as if published.
      NESTS.writer.docs[at] = {
        ...NESTS.writer.docs[at],
        tags: ["kado", "published"],
      };
      const read = await memory.renderSourced("acme", "web");
      expect(read.text).not.toContain("Deploys run on Fridays.");
      expect(read.sources.map((s) => s.id)).not.toContain(
        NESTS.writer.docs[at].id,
      );
      expect(
        (await memory.lookup("acme", { repository: "web" })).map((l) => l.line),
      ).not.toContain("Deploys run on Fridays.");
    });

    it("a failed update keeps the note's earlier checksum, so it stays Kado's", async () => {
      connect();
      const id = "kado/note-1";
      await nest.write("acme", {
        id,
        title: "t",
        content: "one",
        published: true,
      });
      failWrites = true;
      await expect(
        nest.write("acme", { id, title: "t", content: "two", published: true }),
      ).rejects.toThrow();
      failWrites = false;
      const { ours } = await nest.readKado("acme");
      expect(ours.has(id)).toBe(true);
    });

    it("refuses a first write onto a person's document at that id", async () => {
      connect();
      NESTS.writer.docs.push({
        id: "kado/taken",
        title: "Person's",
        version: 1,
        checksum: "p",
        tags: ["published"],
        content: "Written by a person.",
      });
      const before = people();
      await expect(
        nest.write("acme", {
          id: "kado/taken",
          title: "t",
          content: "mine",
          published: true,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(writes()).toEqual([]);
      expect(
        NESTS.writer.docs.find((d) => d.id === "kado/taken")?.content,
      ).toBe("Written by a person.");
      expect(before.length).toBeGreaterThan(0);
    });

    it("refuses a first write when the nest ignores the id selector", async () => {
      connect();
      ignoreIdSelector = true;
      try {
        await expect(
          nest.write("acme", {
            id: "kado/handwritten",
            title: "t",
            content: "mine",
            published: true,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        // Not listed anywhere, but the lookup can't be trusted either.
        await expect(
          nest.write("acme", {
            id: "kado/untagged-draft",
            title: "t",
            content: "mine",
            published: true,
          }),
        ).rejects.toThrow("can't tell that kado/untagged-draft is free");
      } finally {
        ignoreIdSelector = false;
      }
      expect(writes()).toEqual([]);
    });

    it("keeps Kado's notes Kado's across a disconnect and reconnect", async () => {
      connect();
      const id = "kado/note-keep";
      await nest.write("acme", {
        id,
        title: "t",
        content: "one",
        published: true,
      });
      directory.connections.delete("acme");
      connect();
      expect((await nest.readKado("acme")).ours.has(id)).toBe(true);
      await nest.write("acme", {
        id,
        title: "t",
        content: "two",
        published: true,
      });
      await nest.delete("acme", id);
      expect(kadoDocs().map((d) => d.id)).not.toContain(id);
    });

    it("blocks a secret in the title or id before anything reaches the nest", async () => {
      connect();
      const token = ["ghp_", "1234567890abcdef1234567890abcdef1234"].join("");
      await expect(
        nest.write("acme", {
          id: "kado/ok",
          title: `Use ${token}`,
          content: "fine",
          published: true,
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(writes()).toEqual([]);
    });

    it("blocks a secret before anything reaches the nest", async () => {
      connect();
      // Built in pieces so this file holds no whole token.
      const token = ["ghp_", "1234567890abcdef1234567890abcdef1234"].join("");
      await expect(
        memory.propose(
          "acme",
          "web",
          { kind: "area", subject: "a", text: `Use ${token} to deploy.` },
          "s#0",
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
      await expect(
        memory.add("acme", {
          kind: "area",
          subject: "a",
          text: `key ${token}`,
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      await expect(
        memory.addTesting(
          "acme",
          { subject: "a", text: `login ${token}` },
          "s#1",
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
      await expect(
        memory.publish(
          "acme",
          "web",
          { kind: "goal", subject: token, text: "x", run: "r" },
          "s#2",
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(writes()).toEqual([]);
      expect(kadoDocs()).toEqual([]);
    });

    it("blocks a planted decoy before anything reaches the nest", async () => {
      connect();
      const decoy = makeDecoys().githubToken;
      await expect(
        memory.add("acme", {
          kind: "area",
          subject: "a",
          text: `Deploy with ${decoy}`,
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(writes()).toEqual([]);
      expect(kadoDocs()).toEqual([]);
    });

    it("keeps the nest key in the coordinator: it's never in anything sent, stored or listed", async () => {
      connect();
      await memory.addTesting("acme", { subject: "a", text: "b" }, "k#0");
      expect(JSON.stringify(calls)).not.toContain(NESTS.writer.key);
      expect(JSON.stringify(NESTS.writer.docs)).not.toContain(NESTS.writer.key);
      expect(JSON.stringify(await memory.list("acme"))).not.toContain(
        NESTS.writer.key,
      );
    });

    it("learned notes and digests stay unsupported, and a nest without the capability refuses every write", async () => {
      connect();
      await expect(
        memory.learn("acme", {
          kind: "flaky",
          repository: "web",
          subject: "ci",
          ref: "r",
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      directory.connect("acme", "writer");
      await expect(
        memory.propose(
          "acme",
          "web",
          { kind: "area", subject: "a", text: "b" },
          "n#0",
        ),
      ).rejects.toMatchObject({ code: "unsupported" });
      // The public connector methods enforce the capability themselves.
      await expect(
        nest.write("acme", {
          id: "kado/x",
          title: "x",
          content: "y",
          published: true,
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      await expect(nest.delete("acme", "kado/x")).rejects.toMatchObject({
        code: "unsupported",
      });
      expect(writes()).toEqual([]);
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
    try {
      const url = `${await listen(big)}/`;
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
  const nestConnection: ConnectRequest = {
    provider: "contextnest",
    accountId: "main",
    status: "active",
    capabilities: ["memory"],
    url: "https://nests.example.com/nests/acme/mcp",
  };
  // Kado org `acme` is seeded and on ContextNest; GitHub owner `acme` is not
  // one of its organizations, so it's an unclaimed org of one with id `acme`.
  let dynamo: DynamoDbLocal;
  let coordinator: Coordinator;
  beforeAll(async () => {
    dynamo = await startDynamoDbLocal();
    const tableName = "contextnest";
    await createTable(dynamo.endpoint, tableName);
    coordinator = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName,
      artifacts: new FileArtifactStore(tmpdir()),
    });
    await coordinator.kadoOrgs.create({ id: "acme", name: "Acme" });
    await coordinator.kadoOrgs.connect(
      "acme",
      { provider: "github", accountId: "acme-corp" },
      "admin",
    );
    await coordinator.kadoOrgs.connect("acme", nestConnection, "admin");
    await coordinator.putOrgSettings(
      "acme-corp",
      OrgSettings.parse({
        memoryProvider: "contextnest",
        memorySelector: "#engineering",
      }),
    );
  }, 120_000);
  afterAll(async () => {
    await dynamo?.stop();
  });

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

describe("per-org connection secrets", () => {
  const url = "http://nest.test/mcp";
  const shared = async () => ({
    [nestKeyId("acme", "alpha", url)]: "shared-acme",
    [nestKeyId("globex", "alpha", url)]: "shared-globex",
  });

  it("names the secret by org, provider and account", () => {
    expect(connectionSecretName("Acme", "Alpha")).toBe(
      "kado/connections/acme/contextnest/alpha",
    );
    expect(connectionSecretName("acme", "mcp:x")).toBe(
      "kado/connections/acme/mcp/x",
    );
    expect(connectionSecretName("acme", "openhi:x")).toBe(
      "kado/connections/acme/openhi/x",
    );
    // The namespace prefix is case-insensitive.
    expect(connectionSecretName("acme", "MCP:x")).toBe(
      connectionSecretName("acme", "mcp:x"),
    );
    expect(connectionSecretName("acme", "OpenHI:x")).toBe(
      "kado/connections/acme/openhi/x",
    );
    // An org called "secrets" can't land under the QA logins' path.
    expect(connectionSecretName("secrets", "x")).toBe(
      "kado/connections/secrets/contextnest/x",
    );
    expect(connectionSecretName("secrets", "x")).not.toMatch(
      /^kado\/secrets\//,
    );
  });

  it("never maps two accounts to one secret name", () => {
    const accounts = [
      "a/b",
      "a=2fb",
      "a b",
      "a_b",
      "A/B",
      "a:b",
      "mcp:a/b",
      "é",
    ];
    const names = accounts.map((a) => connectionSecretName("acme", a));
    // "A/B" is the same account as "a/b": labels are case-insensitive.
    expect(new Set(names).size).toBe(accounts.length - 1);
    for (const n of names) {
      expect(n).toMatch(/^[a-z0-9_.@=/-]+$/);
    }
    expect(connectionSecretName("acme", "a/b")).toBe(
      "kado/connections/acme/contextnest/a=2fb",
    );
    // A label can't climb out of its own org's path.
    expect(connectionSecretName("acme", "../globex")).not.toContain("/globex");
  });

  it("reads the per-org secret when it exists", async () => {
    const asked: string[] = [];
    const nestKeys = nestKeysFrom(shared, async (name) => {
      asked.push(name);
      return name === "kado/connections/acme/contextnest/alpha"
        ? { [nestKeyId("acme", "alpha", url)]: "own-acme" }
        : undefined;
    });
    expect(await nestKeys.get("acme", "alpha", url)).toBe("own-acme");
    expect(asked).toEqual(["kado/connections/acme/contextnest/alpha"]);
  });

  it("falls back to the shared secret when the per-org one is missing", async () => {
    const nestKeys = nestKeysFrom(shared, async () => undefined);
    expect(await nestKeys.get("acme", "alpha", url)).toBe("shared-acme");
  });

  it("never returns another org's key", async () => {
    const nestKeys = nestKeysFrom(shared, async (name) =>
      name.startsWith("kado/acme/")
        ? { [nestKeyId("acme", "alpha", url)]: "own-acme" }
        : undefined,
    );
    expect(await nestKeys.get("globex", "alpha", url)).toBe("shared-globex");
    expect(await nestKeys.get("initech", "alpha", url)).toBeUndefined();
  });
});

describe("ContextNest connection secret parsing", () => {
  it("parses a valid string map and treats an absent value as empty", () => {
    expect(parseConnectionKeys('{"alpha":"key-alpha"}')).toEqual({
      alpha: "key-alpha",
    });
    expect(parseConnectionKeys(undefined)).toEqual({});
  });

  it.each([
    '{"private-key":',
    '{"private-key":"secret-value","another-field":42}',
    "null",
    '["private-key"]',
  ])("rejects invalid secret JSON with a fixed safe error", (secret) => {
    expect(() => parseConnectionKeys(secret)).toThrow(
      /^Invalid ContextNest connection secret$/,
    );
  });
});

describe("DynamoNestLedger", () => {
  it("keeps each nest's document ids and checksums under its org and account", async () => {
    const ledgerClient = createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: "http://127.0.0.1:1",
    });
    let batches = 0;
    ledgerClient.middlewareStack.add(
      (_next, context) => async (args) => {
        const $metadata = {};
        if (
          context.commandName === "BatchWriteItemCommand" &&
          "RequestItems" in args.input
        ) {
          // The first batch comes back unprocessed once, then goes through.
          batches++;
          return {
            response: {},
            output:
              batches === 1
                ? { $metadata, UnprocessedItems: args.input.RequestItems }
                : { $metadata },
          };
        }
        if (context.commandName === "QueryCommand") {
          return {
            response: {},
            output: {
              $metadata,
              Items: [{ docId: "kado/x", checksum: "sum" }],
            },
          };
        }
        assert(context.commandName);
        assert(
          ["PutItemCommand", "DeleteItemCommand"].includes(context.commandName),
        );
        return { response: {}, output: { $metadata } };
      },
      { step: "initialize", name: "ledgerResponses" },
    );
    const send = spyOn(ledgerClient, "send");
    const ledger = new DynamoNestLedger(ledgerClient, "table");
    try {
      expect([...(await ledger.list("Acme", "Main")).entries()]).toEqual([
        ["kado/x", "sum"],
      ]);
      await ledger.record("Acme", "Main", "kado/y", "other");
      await ledger.drop("Acme", "Main", "kado/x");
      await ledger.clear("Acme", "Main");

      const sent = send.mock.calls.map(([command]) => command);
      expect(sent.map((c) => c.constructor.name)).toEqual([
        "QueryCommand",
        "PutCommand",
        "DeleteCommand",
        "QueryCommand",
        "BatchWriteCommand",
        "BatchWriteCommand",
      ]);
      expect(sent[0]?.input).toMatchObject({
        TableName: "table",
        ExpressionAttributeValues: {
          ":pk": "KORG#acme",
          ":sk": "NESTDOC#main#",
        },
      });
      expect(sent[1]?.input).toMatchObject({
        TableName: "table",
        Item: {
          pk: "KORG#acme",
          sk: "NESTDOC#main#kado/y",
          docId: "kado/y",
          checksum: "other",
        },
      });
      expect(sent[2]?.input).toMatchObject({
        TableName: "table",
        Key: { pk: "KORG#acme", sk: "NESTDOC#main#kado/x" },
      });
    } finally {
      send.mockRestore();
      ledgerClient.destroy();
    }
  });
});
