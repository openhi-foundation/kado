import { describe, expect, it } from "bun:test";
import { describeNode, Figma, figmaLinks } from "../src";
import type { AssistantContext } from "../src/assistant/assistant";
import { figmaTools } from "../src/assistant/figma-tools";

const FILE = "BqceeCQCkDBFmgdJsuhsLM";
const PAGE = `https://www.figma.com/design/${FILE}/Webpages`;
const FRAME = `${PAGE}?node-id=2176-22915&t=abc`;

/** Figma's API as the fake sees it: one file with one frame. */
const fakeFigma = (tokens: Record<string, string>) => {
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
      return Response.json({
        images: { "2176:22915": "https://figma-alpha-api.s3/frame.png" },
      });
    }
    if (url.includes("/nodes?")) {
      return Response.json({
        name: "Webpages",
        version: "42",
        lastModified: "2026-10-30T00:00:00Z",
        nodes: {
          "2176:22915": {
            document: {
              id: "2176:22915",
              name: "Sitemap",
              type: "FRAME",
              absoluteBoundingBox: { width: 1440, height: 900 },
              layoutMode: "VERTICAL",
              itemSpacing: 24,
              paddingTop: 32,
              fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
              children: [
                {
                  id: "1:2",
                  name: "Title",
                  type: "TEXT",
                  characters: "Our customers",
                  style: { fontFamily: "Inter", fontWeight: 700, fontSize: 48 },
                  styles: { text: "S:1" },
                },
              ],
            },
            styles: { "S:1": { name: "Heading/H1" } },
          },
        },
      });
    }
    return Response.json({
      name: "Webpages",
      version: "42",
      lastModified: "2026-10-30T00:00:00Z",
      document: {
        id: "0:0",
        name: "Document",
        type: "DOCUMENT",
        children: [
          {
            id: "0:1",
            name: "Website",
            type: "CANVAS",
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
  const tool = (tokens: Record<string, string>) =>
    figmaTools(fakeFigma(tokens).figma)[0];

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
