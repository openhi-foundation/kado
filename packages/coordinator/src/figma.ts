import { z } from "zod";
import type { FoundImage } from "./attachments";

/**
 * Figma, read-only, with a token an organization's admin gave Kado. Workers
 * never see the token: the coordinator reads Figma for them, as attached
 * frame images and through the `figma` assistant tool.
 */

/** A Figma link: the file, and the frame or layer it points at, if any. */
export interface FigmaLink {
  readonly url: string;
  readonly fileKey: string;
  /** The API's form, "12:34"; links write it "12-34". */
  readonly nodeId?: string;
}

/** Frames attached to one task at most, before its other images. */
export const MAX_FIGMA_FRAMES = 4;

const LINK =
  /https:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/([A-Za-z0-9]+)[^\s)>\]"'|]*/g;

/** Every Figma link in some text, once each, in order. */
export const figmaLinks = (text: string): Array<FigmaLink> => {
  const found: Array<FigmaLink> = [];
  for (const match of text.matchAll(LINK)) {
    const url = match[0].replace(/[.,;:]+$/, "");
    let nodeId: string | undefined;
    try {
      const raw = new URL(url).searchParams.get("node-id");
      if (raw) nodeId = raw.replace(/-/g, ":");
    } catch {
      continue;
    }
    if (found.some((f) => f.fileKey === match[1] && f.nodeId === nodeId)) {
      continue;
    }
    found.push({ url, fileKey: match[1], ...(nodeId ? { nodeId } : {}) });
  }
  return found;
};

export class FigmaError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Where each organization's Figma token is kept. */
export type FigmaTokens = (owner: string) => Promise<string | undefined>;

/**
 * A GitHub organization's Figma token from the kept ones: its Kado org's
 * first, then one kept under its own login from before Kado orgs.
 */
export const figmaTokenOf = (
  tokens: Readonly<Record<string, string>>,
  kadoOrg: string | undefined,
  login: string,
): string | undefined =>
  (kadoOrg ? tokens[kadoOrg.toLowerCase()] : undefined) ??
  tokens[login.toLowerCase()];

/** Figma's error body: the part Kado reports. */
const FigmaErrorBody = z.object({
  err: z.string().optional(),
  message: z.string().optional(),
});

const FigmaRendersResponse = z.looseObject({
  images: z.record(z.string(), z.string().nullable()).nullish(),
});

export class Figma {
  public constructor(
    private readonly tokens: FigmaTokens,
    private readonly fetcher: typeof fetch = fetch,
    private readonly apiUrl = "https://api.figma.com",
    /** A Kado org's own token, by its id alone; no GitHub login fallback. */
    private readonly orgTokens: FigmaTokens = async () => undefined,
  ) {}

  /** A Kado org's own token. Writes use this, never a login's token. */
  public async tokenOfOrg(kadoOrgId: string): Promise<string | undefined> {
    return this.orgTokens(kadoOrgId.toLowerCase());
  }

  /** The first of these organizations that gave Kado a Figma token. */
  public async tokenFor(
    owners: ReadonlyArray<string>,
  ): Promise<string | undefined> {
    for (const owner of owners) {
      const token = await this.tokens(owner.toLowerCase());
      if (token) return token;
    }
    return undefined;
  }

  public async get<S extends z.ZodType>(
    token: string,
    path: string,
    schema: S,
  ): Promise<z.output<S>> {
    const response = await this.fetcher(`${this.apiUrl}${path}`, {
      headers: { "x-figma-token": token },
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text.slice(0, 300);
      try {
        const body = FigmaErrorBody.parse(JSON.parse(text));
        message = body.err ?? body.message ?? message;
      } catch {
        // Not JSON; keep the text.
      }
      throw new FigmaError(response.status, message);
    }
    return schema.parse(JSON.parse(text));
  }

  /** @internal The document and its top-level pages and frames. */
  public async getFile(token: string, fileKey: string) {
    return this.get(token, `/v1/files/${fileKey}?depth=2`, FigmaFileResponse);
  }

  /** @internal The requested node's document and named styles. */
  public async getFileNodes(token: string, fileKey: string, nodeId: string) {
    return this.get(
      token,
      `/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`,
      FigmaNodesResponse,
    );
  }

  /** Rendered images of nodes, as short-lived links Figma hosts. */
  public async renders(
    token: string,
    fileKey: string,
    nodeIds: ReadonlyArray<string>,
    format: "png" | "svg" | "pdf" | "jpg" = "png",
    scale = 2,
  ): Promise<Record<string, string | null>> {
    const { images } = await this.get(
      token,
      `/v1/images/${fileKey}?ids=${encodeURIComponent(nodeIds.join(","))}&format=${format}${format === "png" || format === "jpg" ? `&scale=${scale}` : ""}`,
      FigmaRendersResponse,
    );
    return images ?? {};
  }

  /**
   * The frames a task's links point at, as images the agent can look at.
   * Links to a whole file are left to the `figma` tool. Nothing is found
   * without a token, or when Figma refuses.
   */
  public async frameImages(
    owners: ReadonlyArray<string>,
    links: ReadonlyArray<FigmaLink>,
    log?: (entry: Record<string, unknown>) => void,
  ): Promise<Array<FoundImage>> {
    const frames = links.filter((l) => l.nodeId).slice(0, MAX_FIGMA_FRAMES);
    if (!frames.length) return [];
    const token = await this.tokenFor(owners);
    if (!token) {
      log?.({ msg: "kado.figma_no_token", owners, links: frames.length });
      return [];
    }
    const byFile = new Map<string, Array<FigmaLink>>();
    for (const f of frames) {
      byFile.set(f.fileKey, [...(byFile.get(f.fileKey) ?? []), f]);
    }
    const found: Array<FoundImage> = [];
    for (const [fileKey, inFile] of byFile) {
      let images: Record<string, string | null>;
      try {
        // Scale 1 keeps a full page under the attachment size limit.
        images = await this.renders(
          token,
          fileKey,
          inFile.map((l) => l.nodeId!),
          "png",
          1,
        );
      } catch (error) {
        log?.({
          msg: "kado.figma_render_failed",
          fileKey,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      for (const link of inFile) {
        const url = images[link.nodeId!];
        if (!url) continue;
        found.push({
          name: `figma-${fileKey}-${link.nodeId!.replace(":", "-")}.png`,
          from: `Figma, ${link.url}`,
          mimeType: "image/png",
          fetch: () => this.fetcher(url),
        });
      }
    }
    return found;
  }
}

const FigmaColor = z.object({
  r: z.number(),
  g: z.number(),
  b: z.number(),
  a: z.number(),
});

/** Only the fields Kado describes; vendor objects can contain more. */
const FigmaNodeFields = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  visible: z.boolean().exactOptional(),
  characters: z.string().exactOptional(),
  absoluteBoundingBox: z
    .object({ width: z.number(), height: z.number() })
    .exactOptional(),
  layoutMode: z.string().exactOptional(),
  itemSpacing: z.number().exactOptional(),
  paddingLeft: z.number().exactOptional(),
  paddingRight: z.number().exactOptional(),
  paddingTop: z.number().exactOptional(),
  paddingBottom: z.number().exactOptional(),
  cornerRadius: z.number().exactOptional(),
  fills: z
    .array(
      z.object({
        type: z.string(),
        visible: z.boolean().exactOptional(),
        color: FigmaColor.exactOptional(),
        opacity: z.number().exactOptional(),
      }),
    )
    .readonly()
    .exactOptional(),
  style: z
    .object({
      fontFamily: z.string().exactOptional(),
      fontWeight: z.number().exactOptional(),
      fontSize: z.number().exactOptional(),
      lineHeightPx: z.number().exactOptional(),
      letterSpacing: z.number().exactOptional(),
    })
    .exactOptional(),
  styles: z.record(z.string(), z.string()).exactOptional(),
});

type FigmaNode = Readonly<
  z.output<typeof FigmaNodeFields> & { children?: ReadonlyArray<FigmaNode> }
>;

const FigmaNodeResponse: z.ZodType<FigmaNode> = z
  .looseObject({
    ...FigmaNodeFields.shape,
    absoluteBoundingBox: FigmaNodeFields.shape.absoluteBoundingBox
      .unwrap()
      .nullish(),
    children: z
      .array(z.lazy(() => FigmaNodeResponse))
      .readonly()
      .exactOptional(),
  })
  .transform(({ absoluteBoundingBox, ...node }) =>
    absoluteBoundingBox ? { ...node, absoluteBoundingBox } : node,
  )
  .readonly();

const FigmaStyleNames = z.record(z.string(), z.object({ name: z.string() }));

const FigmaFileMetadata = z.looseObject({
  name: z.string(),
  lastModified: z.string(),
  version: z.string(),
});

const FigmaFileResponse = FigmaFileMetadata.extend({
  document: FigmaNodeResponse,
});

const FigmaNodesResponse = FigmaFileMetadata.extend({
  nodes: z.record(
    z.string(),
    z
      .looseObject({
        document: FigmaNodeResponse,
        styles: FigmaStyleNames.exactOptional(),
      })
      .nullish(),
  ),
});

const hex = (c: z.output<typeof FigmaColor>) => {
  const part = (v: number) =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${part(c.r)}${part(c.g)}${part(c.b)}${c.a < 1 ? part(c.a) : ""}`;
};

const round = (n: number) => Math.round(n * 10) / 10;

/**
 * A node's tree as short lines an agent can build from: each layer's kind,
 * name and size, its text, colors, type and spacing. Cut at `maxLines`.
 */
export const describeNode = (
  node: FigmaNode,
  styleNames: z.output<typeof FigmaStyleNames> = {},
  maxDepth = 6,
  maxLines = 400,
): { lines: Array<string>; cut: boolean } => {
  const lines: Array<string> = [];
  let cut = false;
  const walk = (n: FigmaNode, depth: number) => {
    if (n.visible === false) return;
    if (lines.length >= maxLines) {
      cut = true;
      return;
    }
    const parts = [`${n.type} "${n.name}" (${n.id})`];
    const box = n.absoluteBoundingBox;
    if (box) parts.push(`${round(box.width)}x${round(box.height)}`);
    if (n.layoutMode && n.layoutMode !== "NONE") {
      const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft]
        .map((p) => p ?? 0)
        .join(" ");
      parts.push(
        `${n.layoutMode.toLowerCase()} layout, gap ${n.itemSpacing ?? 0}, padding ${pad}`,
      );
    }
    if (n.cornerRadius) parts.push(`radius ${n.cornerRadius}`);
    const solid = (n.fills ?? []).filter(
      (f) => f.type === "SOLID" && f.visible !== false && f.color,
    );
    if (solid.length) {
      parts.push(`fill ${solid.map((f) => hex(f.color!)).join(", ")}`);
    }
    if (n.style?.fontFamily) {
      const s = n.style;
      parts.push(
        `${s.fontFamily} ${s.fontWeight ?? ""} ${s.fontSize ?? ""}px${s.lineHeightPx ? `/${round(s.lineHeightPx)}` : ""}`.replace(
          /\s+/g,
          " ",
        ),
      );
    }
    const named = Object.values(n.styles ?? {})
      .map((id) => styleNames[id]?.name)
      .filter(Boolean);
    if (named.length) parts.push(`styles: ${named.join(", ")}`);
    if (n.characters) {
      const text = n.characters.replace(/\s+/g, " ").trim();
      parts.push(
        `text "${text.length > 200 ? `${text.slice(0, 200)}…` : text}"`,
      );
    }
    lines.push(`${"  ".repeat(depth)}${parts.join(", ")}`);
    if (depth >= maxDepth) {
      if (n.children?.length) {
        lines.push(
          `${"  ".repeat(depth + 1)}(${n.children.length} more layers)`,
        );
      }
      return;
    }
    for (const child of n.children ?? []) walk(child, depth + 1);
  };
  walk(node, 0);
  return { lines, cut };
};

export type { FigmaNode };
