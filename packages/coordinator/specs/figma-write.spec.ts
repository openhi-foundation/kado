import type { Connection, FigmaWriteScope, JsonValue } from "@kado/protocol";
import { z } from "zod";
import { describe, expect, it } from "bun:test";
import type { ArtifactStore } from "../src";
import { Refused, type AssistantContext } from "../src/assistant/assistant";
import { figmaWriteTools } from "../src/assistant/figma-write-tools";
import { Figma } from "../src/figma";
import { FigmaWrites, writeToolsOf } from "../src/figma-write";

const KEY = "AbCdEfGhIjKlMn";
const FILE = `https://www.figma.com/design/${KEY}/Site`;

const connection = (
  figmaWrite?: FigmaWriteScope,
  figmaFrames?: Array<string>,
): Connection => ({
  provider: "figma",
  accountId: "figma",
  status: "active",
  capabilities: ["designs"],
  connectedBy: "admin",
  connectedAt: "2026-11-01T00:00:00Z",
  hasSecret: true,
  ...(figmaWrite ? { figmaWrite } : {}),
  ...(figmaFrames ? { figmaFrames } : {}),
});

/** Figma's MCP server and REST API, scripted: what each answers by path. */
const fake = (
  options: {
    mcpTools?: Array<{ name: string; annotations?: { readOnlyHint: boolean } }>;
    mcpRefuses?: boolean;
    pages?: Array<string>;
    pagesStatus?: number;
    pagesDocument?: JsonValue;
    projectFiles?: Array<string>;
    projectListing?: JsonValue;
  } = {},
) => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = url instanceof Request ? url.url : String(url);
    const rawBody = init?.body;
    const body = rawBody ? JSON.parse(z.string().parse(rawBody)) : undefined;
    calls.push({ url: u, method: body?.method, body });
    if (u.startsWith("https://mcp.figma.com")) {
      if (options.mcpRefuses) return new Response("no seat", { status: 403 });
      if (!body.id) return new Response("", { status: 202 });
      const result =
        body.method === "tools/list"
          ? { tools: options.mcpTools ?? [] }
          : body.method === "tools/call"
            ? {
                content: [{ type: "text", text: "made" }],
                structuredContent: {
                  nodes: body.params.arguments.frames.map(
                    (_: unknown, i: number) => ({ id: `9:${i + 1}` }),
                  ),
                },
              }
            : {};
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            "mcp-session-id": "s1",
          },
        },
      );
    }
    if (u.includes("/v1/projects/")) {
      return Response.json(
        options.projectListing !== undefined
          ? options.projectListing
          : { files: (options.projectFiles ?? []).map((key) => ({ key })) },
      );
    }
    if (u.includes("/v1/files/")) {
      if (options.pagesStatus) {
        return new Response("no", { status: options.pagesStatus });
      }
      return Response.json(
        options.pagesDocument !== undefined
          ? options.pagesDocument
          : {
              document: {
                children: (options.pages ?? []).map((name) => ({ name })),
              },
            },
      );
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
};

const WRITERS = [
  { name: "get_design_context", annotations: { readOnlyHint: true } },
  { name: "generate_figma_design" },
  { name: "update_figma_design" },
];

const setup = (
  options: {
    role?: string;
    connections?: Array<Connection>;
    token?: string | undefined;
    plugin?: boolean;
    seeded?: boolean;
    onToken?: (kadoOrgId: string) => void;
    /** A token kept under the GitHub login, not the Kado org's id. */
    loginToken?: string;
  } & Parameters<typeof fake>[0] = {},
) => {
  const { fetcher, calls } = fake(options);
  const figma = new Figma(
    async () =>
      options.loginToken ?? ("token" in options ? options.token : "figd_x"),
    fetcher,
    undefined,
    async (kadoOrgId) => {
      options.onToken?.(kadoOrgId);
      return "token" in options ? options.token : "figd_x";
    },
  );
  const stored = new Map<string, Buffer>();
  const artifacts: ArtifactStore = {
    uploadPrefix: (id) => `mem://uploads/${id}/`,
    put: async (key, body) => {
      stored.set(key, body);
      return `mem://${key}`;
    },
    get: async (ref) => {
      const body = stored.get(ref.slice(6));
      if (!body) throw new Error("gone");
      return body;
    },
  };
  const writes = new FigmaWrites(
    figma,
    options.plugin === false ? undefined : artifacts,
    fetcher,
    undefined,
    () => "job1",
  );
  const remembered: Array<string> = [];
  const coordinator = {
    getAssignment: async () => ({
      assignmentId: "asg_1",
      repository: "Acme/site",
      role: { name: options.role ?? "designer" },
    }),
    kadoOrgFor: async () => ({ id: "acme", seeded: options.seeded ?? true }),
    kadoOrgs: {
      connections: async () => options.connections ?? [],
      addFigmaFrames: async (
        _id: string,
        _account: string,
        frames: Array<string>,
      ) => {
        remembered.push(...frames);
      },
    },
  };
  const [tool] = figmaWriteTools({
    figma,
    writes,
    artifacts,
    coordinator: coordinator as never,
  });
  const context = { assignmentId: "asg_1", owners: ["acme"] };
  return {
    calls,
    remembered,
    stored,
    artifacts,
    run: (input: Record<string, unknown>) =>
      tool.run(input, context as unknown as AssistantContext) as Promise<
        Record<string, any>
      >,
  };
};

const frames = [
  { name: "Option B", width: 1280, height: 800, html: "<p>hi</p>" },
];
const scope: FigmaWriteScope = { files: [KEY], projects: [], mode: "add" };

describe("figma_write without a Connection", () => {
  it("refuses, says how to add one, and tells the Designer to say so", async () => {
    const { run } = setup({ connections: [] });
    const error = await run({ action: "create", file: FILE, frames }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Refused);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("no Figma Connection"),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("kado org figma acme"),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("Say in your output"),
    );
  });

  it("refuses when the Connection's token is gone", async () => {
    const { run } = setup({
      connections: [connection(scope)],
      token: undefined,
    });
    await expect(run({ action: "check" })).rejects.toThrow(
      /no Figma Connection/,
    );
  });

  it("refuses an unclaimed GitHub org even when a Kado org shares its id", async () => {
    // The org of one for `acme` has the id `acme`; a real Kado org with that
    // id has a Figma Connection with writes on, and a token under it.
    const { run, calls } = setup({
      seeded: false,
      connections: [connection(scope)],
    });
    const error = await run({
      action: "create",
      file: FILE,
      page: "P",
      frames,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Refused);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("isn't set up as a Kado org"),
    );
    expect(calls).toHaveLength(0);
  });

  it("asks for the token by the Kado org's id, not the GitHub login", async () => {
    const asked: Array<string> = [];
    const { run } = setup({
      connections: [connection(scope)],
      onToken: (id) => asked.push(id),
    });
    await run({ action: "check" });
    expect(asked).toEqual(["acme"]);
  });

  it("refuses when only a token under the GitHub login exists", async () => {
    const { run, calls } = setup({
      connections: [connection(scope)],
      token: undefined,
      loginToken: "figd_acme",
    });
    const error = await run({
      action: "create",
      file: FILE,
      page: "P",
      frames,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Refused);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("no Figma Connection"),
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses a Connection that only reads", async () => {
    const { run } = setup({ connections: [connection()] });
    await expect(run({ action: "check" })).rejects.toThrow(/only reads/);
  });

  it("is for the Designer only", async () => {
    const { run } = setup({
      role: "sr-engineer",
      connections: [connection(scope)],
    });
    await expect(run({ action: "check" })).rejects.toThrow(/only the Designer/);
  });
});

describe("figma_write support", () => {
  it("finds the write tools among an MCP server's tools", () => {
    expect(writeToolsOf(WRITERS)).toEqual({
      create: "generate_figma_design",
      update: "update_figma_design",
    });
    expect(
      writeToolsOf([{ name: "get_code", annotations: { readOnlyHint: true } }]),
    ).toEqual({});
  });

  it("uses MCP when the account lists write tools", async () => {
    const { run } = setup({
      connections: [connection(scope)],
      mcpTools: WRITERS,
    });
    expect(await run({ action: "check" })).toMatchObject({
      canWrite: true,
      method: "mcp",
      mayEdit: false,
    });
  });

  it("falls back to the plugin when MCP lists no write tools", async () => {
    const { run } = setup({
      connections: [connection(scope)],
      mcpTools: [{ name: "get_code", annotations: { readOnlyHint: true } }],
    });
    expect(await run({ action: "check" })).toMatchObject({
      canWrite: true,
      method: "plugin",
    });
  });

  it("says plainly when the account can't write at all", async () => {
    const { run } = setup({
      connections: [connection(scope)],
      mcpRefuses: true,
      plugin: false,
    });
    const check = await run({ action: "check" });
    expect(check.canWrite).toBe(false);
    expect(check.reason).toContain("no seat");
    const error = await run({
      action: "create",
      file: FILE,
      page: "P",
      frames,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Refused);
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("can't be written to"),
    );
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining("Say so in your output"),
    );
  });
});

describe("figma_write calls", () => {
  const ready = (extra: Parameters<typeof setup>[0] = {}) =>
    setup({
      connections: [connection(scope)],
      mcpTools: WRITERS,
      ...extra,
    });

  it("makes frames over MCP and returns links to them", async () => {
    const { run, calls } = ready();
    const out = await run({
      action: "create",
      file: FILE,
      page: "Home, option B",
      frames,
    });
    expect(out).toMatchObject({
      status: "done",
      method: "mcp",
      page: "Home, option B",
      frames: [
        {
          name: "Option B",
          nodeId: "9:1",
          url: `https://www.figma.com/design/${KEY}?node-id=9-1`,
        },
      ],
    });
    const call = calls.find((c) => c.method === "tools/call")!;
    expect((call.body as any).params).toMatchObject({
      name: "generate_figma_design",
      arguments: { fileKey: KEY, pageName: "Home, option B" },
    });
    // The token went to Figma as a bearer, from the coordinator.
    expect(JSON.stringify(out)).not.toContain("figd_x");
  });

  it("adds a new page rather than merging into one that exists", async () => {
    const { run } = ready({ pages: ["Home, option B", "Cover"] });
    const out = await run({
      action: "create",
      file: FILE,
      page: "Home, option B",
      frames,
    });
    expect(out.page).toBe("Home, option B (2)");
  });

  it("refuses, not throws, when Figma won't list the pages", async () => {
    const { run } = ready({ pagesStatus: 403 });
    await expect(
      run({ action: "create", file: FILE, page: "P", frames }),
    ).rejects.toThrow(/Figma answered 403/);
  });

  it("refuses with 502 when the document or its children cannot establish page names", async () => {
    const malformedDocuments: Array<JsonValue> = [
      {},
      { children: null },
      { children: [{}] },
    ];
    for (const document of malformedDocuments) {
      const { run, calls } = ready({ pagesDocument: { document } });
      await expect(
        run({ action: "create", file: FILE, page: "P", frames }),
      ).rejects.toMatchObject({ status: 502 });
      expect(calls.some((call) => call.method === "tools/call")).toBe(false);
    }
  });

  it("accepts an explicitly empty page listing", async () => {
    const { run } = ready({ pagesDocument: { document: { children: [] } } });
    await expect(
      run({ action: "create", file: FILE, page: "P", frames }),
    ).resolves.toMatchObject({ page: "P", status: "done" });
  });

  it("refuses files outside the Connection's scope", async () => {
    const { run } = ready();
    await expect(
      run({
        action: "create",
        file: "https://www.figma.com/design/ZzZzZzZzZzZz/Other",
        page: "P",
        frames,
      }),
    ).rejects.toThrow(/isn't one acme allowed/);
  });

  it("allows files inside a project the Connection names", async () => {
    const { run } = setup({
      connections: [connection({ files: [], projects: ["42"], mode: "add" })],
      mcpTools: WRITERS,
      projectFiles: [KEY],
    });
    expect(
      await run({ action: "create", file: FILE, page: "P", frames }),
    ).toMatchObject({ status: "done" });
  });

  it("does not grant project scope from a malformed listing", async () => {
    const { run, calls } = setup({
      connections: [connection({ files: [], projects: ["42"], mode: "add" })],
      mcpTools: WRITERS,
      projectListing: { files: [{ key: KEY }, { key: 42 }] },
    });
    await expect(
      run({ action: "create", file: FILE, page: "P", frames }),
    ).rejects.toThrow(/isn't one acme allowed/);
    expect(calls.some((call) => call.url.includes("/v1/files/"))).toBe(false);
  });

  it("remembers the frames it makes by id", async () => {
    const { run, remembered } = ready();
    await run({ action: "create", file: FILE, page: "P", frames });
    expect(remembered).toEqual([`${KEY}:9:1`]);
  });

  it("never edits by default, even a frame Kado made", async () => {
    const { run } = setup({
      connections: [connection(scope, [`${KEY}:1:2`])],
      mcpTools: WRITERS,
    });
    await expect(
      run({ action: "update", file: `${FILE}?node-id=1-2`, frames }),
    ).rejects.toThrow(/editing is off/);
  });

  it("edits only frames Kado made when the org turned editing on", async () => {
    const edit: FigmaWriteScope = { ...scope, mode: "edit" };
    const { run, calls, remembered } = setup({
      connections: [connection(edit, [`${KEY}:1:2`])],
      mcpTools: WRITERS,
    });
    expect(
      await run({ action: "update", file: `${FILE}?node-id=1-2`, frames }),
    ).toMatchObject({ status: "done" });
    expect(
      (calls.find((c) => c.method === "tools/call")!.body as any).params,
    ).toMatchObject({
      name: "update_figma_design",
      arguments: { nodeId: "1:2" },
    });
    expect(
      (calls.find((c) => c.method === "tools/call")!.body as any).params
        .arguments,
    ).not.toHaveProperty("pageName");
    expect(remembered).toEqual([]);
    // A frame a person made is refused, and so is one in another file.
    for (const url of [
      `${FILE}?node-id=7-8`,
      `https://www.figma.com/design/ZzZzZzZzZzZz/Other?node-id=1-2`,
    ]) {
      await expect(
        run({ action: "update", file: url, frames }),
      ).rejects.toThrow(/isn't a frame Kado made|isn't one acme allowed/);
    }
  });

  it("queues a plugin job when the account can't use MCP, and says so", async () => {
    const { run, stored } = ready({
      mcpTools: [{ name: "get_code", annotations: { readOnlyHint: true } }],
    });
    const out = await run({ action: "create", file: FILE, page: "P", frames });
    expect(out).toMatchObject({ status: "queued", method: "plugin" });
    expect(out.next).toContain("queued, not in the file");
    const job = JSON.parse(
      stored.get(`figma/jobs/acme/${KEY}/job1.json`)!.toString(),
    );
    expect(job).toMatchObject({ fileKey: KEY, page: "P" });
    expect(job.frames[0].name).toBe("Option B");
  });

  it("takes no picture by link, only by the run's own ref", async () => {
    const { run } = ready();
    await expect(
      run({
        action: "create",
        file: FILE,
        page: "P",
        frames: [
          {
            name: "Hero",
            width: 800,
            height: 600,
            imageUrl: "https://example.com/x.png",
          },
        ],
      }),
    ).rejects.toThrow(/needs html or an imageRef/);
  });

  it("queues no plugin job when the plugin queue is off", async () => {
    const { run } = setup({
      connections: [connection(scope)],
      plugin: false,
      mcpTools: [{ name: "get_code", annotations: { readOnlyHint: true } }],
    });
    expect(await run({ action: "check" })).toMatchObject({
      canWrite: false,
      method: "none",
    });
    await expect(
      run({ action: "create", file: FILE, page: "P", frames }),
    ).rejects.toThrow(/can't be written to/);
  });

  it("takes the run's own pictures by ref, and no one else's", async () => {
    const { run, artifacts, calls } = ready();
    const ref = await artifacts.put(
      "images/asg_1/01-hero.png",
      Buffer.from("png"),
    );
    const other = await artifacts.put(
      "images/asg_2/01-hero.png",
      Buffer.from("png"),
    );
    const make = (imageRef: string) =>
      run({
        action: "create",
        file: FILE,
        page: "P",
        frames: [{ name: "Hero", width: 800, height: 600, imageRef }],
      });
    await expect(make(other)).rejects.toThrow(/isn't one of this run's/);
    await make(ref);
    const sent = (calls.find((c) => c.method === "tools/call")!.body as any)
      .params.arguments.frames[0];
    expect(sent.imageBase64).toBe(Buffer.from("png").toString("base64"));
  });

  it("refuses frames that are too big, too many, or empty", async () => {
    const { run } = ready();
    const make = (f: Array<Record<string, unknown>>) =>
      run({ action: "create", file: FILE, page: "P", frames: f });
    await expect(make([{ ...frames[0], width: 9000 }])).rejects.toThrow(
      /each side/,
    );
    await expect(make(Array(7).fill(frames[0]))).rejects.toThrow(
      /1 to 6 frames/,
    );
    await expect(make([{ name: "x", width: 10, height: 10 }])).rejects.toThrow(
      /needs html/,
    );
    await expect(make([])).rejects.toThrow(/1 to 6 frames/);
  });
});
