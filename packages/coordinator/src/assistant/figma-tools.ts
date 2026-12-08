import {
  describeNode,
  FigmaError,
  figmaLinks,
  type Figma,
  type FigmaNode,
} from "../figma";
import { Refused, type AssistantContext, type Tool } from "./assistant";

const str = (description: string) => ({ type: "string", description });
const object = (
  properties: Record<string, unknown>,
  required: Array<string> = [],
) => ({ type: "object", properties, required });

/**
 * Reading Figma for whoever is working: a frame's layers, text, colors,
 * type and spacing, a file's pages and frames, and exports of its assets.
 * The token stays with the coordinator; the agent gets what it read.
 */
export const figmaTools = (figma: Figma): Array<Tool> => {
  const tokenFor = async (c: AssistantContext) => {
    const token = await figma.tokenFor(c.owners);
    if (!token) {
      throw new Refused(
        `none of this workspace's organizations (${c.owners.join(", ")}) has given Kado a Figma token. An admin adds one with \`kado org figma <org>\`.`,
      );
    }
    return token;
  };
  /** Figma's refusal, as it said it. */
  const plainly = (url: string) => (error: unknown) => {
    if (error instanceof FigmaError && error.status < 500) {
      throw new Refused(
        `Figma answered ${error.status} for ${url}: ${error.message}`,
      );
    }
    throw error;
  };

  return [
    {
      spec: {
        name: "figma",
        description:
          "Read a Figma link. With a node-id in the link: that frame's layers with their sizes, text, colors, fonts, spacing and named styles, plus a link to a PNG of it. Without one: the file's pages and their top-level frames with node ids, to pick from. With export, links to download the given nodes (or the link's node) as png, jpg, svg or pdf, for assets such as icons and logos; the links expire, so download them right away.",
        inputSchema: object(
          {
            url: str("a figma.com link to a file, or to a frame with node-id"),
            export: str('"png", "jpg", "svg" or "pdf": export nodes instead'),
            nodes: {
              type: "array",
              items: { type: "string" },
              description: 'node ids to export, such as "12:34"',
            },
          },
          ["url"],
        ),
      },
      run: async (input, c) => {
        const url = String(input.url ?? "");
        const [link] = figmaLinks(url);
        if (!link) throw new Refused(`${url} isn't a figma.com file link`);
        const token = await tokenFor(c);
        const format = input.export ? String(input.export) : undefined;
        if (format) {
          if (!["png", "jpg", "svg", "pdf"].includes(format)) {
            throw new Refused(`export is png, jpg, svg or pdf, not ${format}`);
          }
          const ids = (
            (input.nodes as Array<unknown> | undefined)?.map(String) ??
            (link.nodeId ? [link.nodeId] : [])
          ).map((id) => id.replace(/-/g, ":"));
          if (!ids.length) {
            throw new Refused("name the nodes to export, or link to one");
          }
          const images = await figma
            .renders(
              token,
              link.fileKey,
              ids.slice(0, 20),
              format as "png" | "jpg" | "svg" | "pdf",
            )
            .catch(plainly(url));
          return { exports: images };
        }
        if (link.nodeId) {
          const found = await figma
            .get<{
              name: string;
              lastModified: string;
              version: string;
              nodes: Record<
                string,
                {
                  document: FigmaNode;
                  styles?: Record<string, { name: string }>;
                } | null
              >;
            }>(
              token,
              `/v1/files/${link.fileKey}/nodes?ids=${encodeURIComponent(link.nodeId)}`,
            )
            .catch(plainly(url));
          const node = found.nodes[link.nodeId];
          if (!node) {
            throw new Refused(
              `${url}: Figma has no node ${link.nodeId} in that file`,
            );
          }
          const { lines, cut } = describeNode(node.document, node.styles);
          const image = await figma
            .renders(token, link.fileKey, [link.nodeId])
            .then((r) => r[link.nodeId!] ?? undefined)
            .catch(() => undefined);
          return {
            file: found.name,
            version: found.version,
            lastModified: found.lastModified,
            layers: lines.join("\n"),
            ...(cut
              ? { cut: "more layers than shown; read a child by its node id" }
              : {}),
            ...(image ? { image } : {}),
          };
        }
        const file = await figma
          .get<{
            name: string;
            lastModified: string;
            version: string;
            document: FigmaNode;
          }>(token, `/v1/files/${link.fileKey}?depth=2`)
          .catch(plainly(url));
        return {
          file: file.name,
          version: file.version,
          lastModified: file.lastModified,
          pages: (file.document.children ?? []).map((page) => ({
            page: page.name,
            id: page.id,
            frames: (page.children ?? [])
              .filter((f) =>
                ["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET"].includes(
                  f.type,
                ),
              )
              .slice(0, 60)
              .map((f) => ({ name: f.name, id: f.id, type: f.type })),
          })),
        };
      },
    },
  ];
};
