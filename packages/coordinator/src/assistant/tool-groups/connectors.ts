import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { graphflowTools } from "../graphflow-tools";
import { outboundMcpConnector } from "../mcp-tools";
import { figmaConnector } from "../../figma-connector";
import { imageTools } from "../image-tools";

const figmaConnectorTools = ({
  figma,
  figmaWrites,
  coordinator,
}: AssistantDeps) =>
  figma
    ? (figmaConnector.tools?.({
        figma,
        ...(figmaWrites && { writes: figmaWrites }),
        coordinator,
      }) ?? [])
    : [];

const mcpConnectorTools = ({ mcp, proposals, coordinator }: AssistantDeps) =>
  mcp
    ? (outboundMcpConnector.tools?.({ mcp, proposals, coordinator }) ?? [])
    : [];

export const connectorTools = (deps: AssistantDeps): Array<Tool> => {
  const { github, coordinator, proposals } = deps;

  return [
    ...(deps.graphflow
      ? graphflowTools({
          github,
          coordinator,
          proposals,
          runtime: deps.graphflow,
        })
      : []),
    ...figmaConnectorTools(deps),
    ...mcpConnectorTools(deps),
    ...(deps.images ? imageTools({ ...deps.images, coordinator }) : []),
  ];
};
