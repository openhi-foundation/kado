import type { Connector } from "./connector";
import { figmaLinks, type Figma } from "./figma";
import type { FigmaWrites } from "./figma-write";
import type { ArtifactStore } from "./artifacts";
import type { Coordinator } from "./coordinator";
import { figmaTools } from "./assistant/figma-tools";
import { figmaWriteTools } from "./assistant/figma-write-tools";

export interface FigmaConnectorDeps {
  readonly figma: Figma;
  /** Writing, when it can be and there's a place to keep frames' images. */
  readonly writes?: {
    readonly writes: FigmaWrites;
    readonly artifacts: ArtifactStore;
  };
  readonly coordinator: Coordinator;
}

/** Figma as a connector: the first first-party tool set moved onto the interface. */
export const figmaConnector: Connector<FigmaConnectorDeps> = {
  id: "figma",
  cardSurface: {
    links: (text) =>
      figmaLinks(text).map((l) => ({
        label: l.nodeId ? `Figma frame ${l.nodeId}` : "Figma file",
        url: `https://www.figma.com/design/${l.fileKey}${l.nodeId ? `?node-id=${l.nodeId.replace(/:/g, "-")}` : ""}`,
      })),
  },
  secrets: { provider: "figma", holder: "coordinator" },
  egress: ["api.figma.com", "mcp.figma.com"],
  tools: ({ figma, writes, coordinator }) => [
    ...figmaTools(figma),
    ...(writes ? figmaWriteTools({ figma, ...writes, coordinator }) : []),
  ],
};
