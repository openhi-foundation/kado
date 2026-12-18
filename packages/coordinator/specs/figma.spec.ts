import type { JsonValue } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { describeNode, Figma, figmaLinks } from "../src";
import type { AssistantContext } from "../src/assistant/assistant";
import { figmaTools } from "../src/assistant/figma-tools";

const FILE = "BqceeCQCkDBFmgdJsuhsLM";
const PAGE = `https://www.figma.com/design/${FILE}/Webpages`;
const FRAME = `${PAGE}?node-id=2176-22915&t=abc`;
const fileMetadata = {
  name: "Webpages",
  version: "42",
  lastModified: "2026-10-30T00:00:00Z",
};

/** Figma's API as the fake sees it: one file with one frame. */
const fakeFigma = (
  tokens: Record<string, string>,
  imageResponse: JsonValue = {
    images: { "2176:22915": "https://figma-alpha-api.s3/frame.png" },
  },
  readResponse?: JsonValue,
) => {
  const calls: Array<{ path: string; token?: string }> = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const token = (init?.headers as Record<string, string> | undefined)?.[
      "x-figma-token"
    ];
    calls.push({ path: url.replace("https://api.figma.com", ""), token });
    if (url.startsWith("https://figma-alpha-api.s3")) {
      return new Response("png");
    }
    if (token !== "figd_good") {
      return Response.json(
        { status: 403, err: "Invalid token" },
        { status: 403 },
      );
    }
    if (url.includes("/v1/images/")) {
      return Response.json(imageResponse);
    }
    if (readResponse !== undefined) {
      return Response.json(readResponse);
    }
    if (url.includes("/nodes?")) {
      return Response.json({
        ...fileMetadata,
        editorType: "figma",
        nodes: {
          "2176:22915": {
            document: {
              id: "2176:22915",
              name: "Sitemap",
              type: "FRAME",
              absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 900 },
              layoutMode: "VERTICAL",
              itemSpacing: 24,
              paddingTop: 32,
              fills: [
                { type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } },
                { type: "IMAGE", imageRef: "example" },
              ],
              children: [
                {
                  id: "1:2",
                  name: "Title",
                  type: "TEXT",
                  characters: "Our customers",
                  absoluteBoundingBox: null,
                  style: {
                    fontFamily: "Inter",
                    fontWeight: 700,
                    fontSize: 48,
                    textAlignHorizontal: "LEFT",
                  },
                  styles: { text: "S:1" },
                },
              ],
            },
            styles: { "S:1": { name: "Heading/H1", styleType: "TEXT" } },
          },
          "9:9": null,
        },
      });
    }
    return Response.json({
      ...fileMetadata,
      editorType: "figma",
      document: {
        id: "0:0",
        name: "Document",
        type: "DOCUMENT",
        children: [
          {
            id: "0:1",
            name: "Website",
            type: "CANVAS",
            backgroundColor: { r: 1, g: 1, b: 1, a: 1 },
            children: [
              { id: "2176:22915", name: "Sitemap", type: "FRAME" },
              { id: "9:9", name: "loose rectangle", type: "RECTANGLE" },
            ],
          },
        ],
      },
    });
  }) as typeof fetch;
  return {
    calls,
    figma: new Figma(async (owner) => tokens[owner], fetcher),
  };
};

describe("Figma renders", () => {
  it("validates image maps while allowing additive response fields", async () => {
    const { figma } = fakeFigma(
      { mercuryco: "figd_good" },
      {
        images: { "2176:22915": "https://example.com/frame.png", "9:9": null },
        version: 1,
      },
    );
    await expect(
      figma.renders("figd_good", FILE, ["2176:22915", "9:9"]),
    ).resolves.toEqual({
      "2176:22915": "https://example.com/frame.png",
      "9:9": null,
    });
  });

  const emptyResponses: JsonValue[] = [{}, { images: null }];
  it.each(emptyResponses)(
    "uses an empty map when images are missing or null",
    async (response) => {
      const { figma } = fakeFigma({ mercuryco: "figd_good" }, response);
      await expect(figma.renders("figd_good", FILE, [])).resolves.toEqual({});
    },
  );

  it("rejects malformed image values", async () => {
    const { figma } = fakeFigma(
      { mercuryco: "figd_good" },
      { images: { "2176:22915": 42 } },
    );
    await expect(figma.renders("figd_good", FILE, [])).rejects.toThrow();
  });

  it("preserves HTTP refusal status and message", async () => {
    const { figma } = fakeFigma({});
    await expect(figma.renders("figd_bad", FILE, [])).rejects.toMatchObject({
      status: 403,
      message: "Invalid token",
    });
  });
});

const context = (owners: Array<string>) =>
  ({
    owners,
    team: "",
    channel: "",
    threadTs: "dm",
    user: "",
    userName: "alice",
  }) as unknown as AssistantContext;

describe("Figma links", () => {
  it("finds files and frames, once each, in the API's node form", () => {
    expect(
      figmaLinks(
        `Design: ${FRAME}. Also ${PAGE} and again (${FRAME}) and https://example.com`,
      ),
    ).toEqual([
      { url: `${FRAME}`, fileKey: FILE, nodeId: "2176:22915" },
      { url: PAGE, fileKey: FILE },
    ]);
  });

  it("attaches linked frames as images, with the organization's token only", async () => {
    const { figma, calls } = fakeFigma({ mercuryco: "figd_good" });
    const images = await figma.frameImages(
      ["openhi-foundation", "mercuryco"],
      figmaLinks(`${FRAME} ${PAGE}`),
    );
    expect(images.map((i) => i.name)).toEqual([`figma-${FILE}-2176-22915.png`]);
    expect(await (await images[0].fetch()).text()).toBe("png");
    expect(calls[0].token).toBe("figd_good");
    // No token for these organizations: nothing, and Figma isn't asked.
    const none = fakeFigma({});
    expect(
      await none.figma.frameImages(["theothernpr"], figmaLinks(FRAME)),
    ).toEqual([]);
    expect(none.calls).toEqual([]);
  });
});

describe("the figma tool", () => {
  const tool = (tokens: Record<string, string>, readResponse?: JsonValue) =>
    figmaTools(fakeFigma(tokens, undefined, readResponse).figma)[0];

  it("describes a frame's layers for building it", async () => {
    const result = (await tool({ mercuryco: "figd_good" }).run(
      { url: FRAME },
      context(["mercuryco"]),
    )) as { layers: string; image: string; version: string };
    expect(result.version).toBe("42");
    expect(result.image).toBe("https://figma-alpha-api.s3/frame.png");
    expect(result.layers).toBe(
      [
        'FRAME "Sitemap" (2176:22915), 1440x900, vertical layout, gap 24, padding 32 0 0 0, fill #ffffff',
        '  TEXT "Title" (1:2), Inter 700 48px, styles: Heading/H1, text "Our customers"',
      ].join("\n"),
    );
  });

  it("lists a file's pages and frames to pick from", async () => {
    expect(
      await tool({ mercuryco: "figd_good" }).run(
        { url: PAGE },
        context(["mercuryco"]),
      ),
    ).toMatchObject({
      file: "Webpages",
      pages: [
        {
          page: "Website",
          frames: [{ name: "Sitemap", id: "2176:22915", type: "FRAME" }],
        },
      ],
    });
  });

  const missingNodes: JsonValue[] = [{}, { "2176:22915": null }];
  it.each(missingNodes)(
    "refuses an absent or null node entry",
    async (nodes) => {
      const response = { ...fileMetadata, nodes };
      await expect(
        tool({ mercuryco: "figd_good" }, response).run(
          { url: FRAME },
          context(["mercuryco"]),
        ),
      ).rejects.toThrow("Figma has no node 2176:22915 in that file");
    },
  );

  const malformedNodeEntries: [string, JsonValue][] = [
    ["missing document", {}],
    ["null document", { document: null }],
    [
      "malformed child",
      {
        document: {
          id: "2176:22915",
          name: "Sitemap",
          type: "FRAME",
          children: [{ id: "1:2", type: "TEXT" }],
        },
      },
    ],
    [
      "malformed style name",
      {
        document: { id: "2176:22915", name: "Sitemap", type: "FRAME" },
        styles: { "S:1": { name: 42 } },
      },
    ],
  ];
  it.each(malformedNodeEntries)(
    "rejects a node entry with %s",
    async (_, entry) => {
      const response = { ...fileMetadata, nodes: { "2176:22915": entry } };
      await expect(
        tool({ mercuryco: "figd_good" }, response).run(
          { url: FRAME },
          context(["mercuryco"]),
        ),
      ).rejects.toBeInstanceOf(z.ZodError);
    },
  );

  it.each([PAGE, FRAME])(
    "rejects malformed file metadata for %s",
    async (url) => {
      const response = {
        ...fileMetadata,
        version: 42,
        document: { id: "0:0", name: "Document", type: "DOCUMENT" },
        nodes: {
          "2176:22915": {
            document: { id: "2176:22915", name: "Sitemap", type: "FRAME" },
          },
        },
      };
      await expect(
        tool({ mercuryco: "figd_good" }, response).run(
          { url },
          context(["mercuryco"]),
        ),
      ).rejects.toBeInstanceOf(z.ZodError);
    },
  );

  it("rejects malformed pages in a file", async () => {
    const response = {
      ...fileMetadata,
      document: {
        id: "0:0",
        name: "Document",
        type: "DOCUMENT",
        children: [{ name: "Website", type: "CANVAS" }],
      },
    };
    await expect(
      tool({ mercuryco: "figd_good" }, response).run(
        { url: PAGE },
        context(["mercuryco"]),
      ),
    ).rejects.toBeInstanceOf(z.ZodError);
  });

  it("says plainly when there's no token, or Figma refuses one", async () => {
    await expect(
      tool({}).run({ url: FRAME }, context(["mercuryco"])),
    ).rejects.toThrow("none of this workspace's organizations (mercuryco)");
    await expect(
      tool({ mercuryco: "figd_bad" }).run(
        { url: FRAME },
        context(["mercuryco"]),
      ),
    ).rejects.toThrow("Figma answered 403");
  });
});

describe("describing a node", () => {
  it("stops at the line limit and says so", () => {
    const wide = {
      id: "0:1",
      name: "Page",
      type: "FRAME",
      children: Array.from({ length: 10 }, (_, i) => ({
        id: `1:${i}`,
        name: `Row ${i}`,
        type: "FRAME",
      })),
    };
    const { lines, cut } = describeNode(wide, {}, 6, 4);
    expect(lines).toHaveLength(4);
    expect(cut).toBe(true);
  });
});
