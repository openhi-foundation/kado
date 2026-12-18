import type { Coordinator } from "../../coordinator";
import type { GraphflowRuntime } from "../../workflows/graphflow";
import type { McpTools } from "../../mcp-connector";
import type { AssistantGitHub } from "../github";
import type { ArtifactStore } from "../../artifacts";
import type { Figma } from "../../figma";
import type { FigmaWrites } from "../../figma-write";
import type { GitHubFollowUps } from "../../github/followups";
import type { ImageModel } from "../../images";
import type { ScreenshotHost } from "../../screenshots";
import type { Proposals } from "../proposals";
import type { OrgMemoryProvider } from "../../memory-provider";
import type { SlackAdmin } from "../../slack/admin";
import type { actionTools } from "../action-tools";
import type { checkinTools } from "../checkin-tools";
import type { AssistantContext } from "../assistant";

export type AssistantDeps = {
  readonly github: AssistantGitHub;
  readonly proposals: Proposals;
  readonly coordinator: Coordinator;
  readonly admin?: SlackAdmin;
  readonly memory?: OrgMemoryProvider;
  readonly followUps?: GitHubFollowUps;
  readonly startIssue?: Parameters<typeof actionTools>[0]["startIssue"];
  readonly threadImages?: Parameters<typeof actionTools>[0]["threadImages"];
  readonly waits?: Parameters<typeof actionTools>[0]["waits"];
  readonly shelve?: Parameters<typeof actionTools>[0]["shelve"];
  /** Figma, read with organizations' tokens, when the installation has any. */
  readonly figma?: Figma;
  /** Writing to Figma for the Designer, when it can be and there's a place to keep frames' images. */
  readonly figmaWrites?: {
    readonly writes: FigmaWrites;
    readonly artifacts: ArtifactStore;
  };
  /** The org's outbound MCP connectors, called by the coordinator only. */
  readonly mcp?: McpTools;
  /** Text to image, for the runs allowed it, when the installation has a model. */
  readonly images?: {
    readonly model: ImageModel;
    readonly artifacts: ArtifactStore;
    readonly host?: ScreenshotHost;
  };
  readonly qa?: Parameters<typeof actionTools>[0]["qa"];
  readonly secrets?: Parameters<typeof actionTools>[0]["secrets"];
  /** A DM to a Slack person, for urgent check-in items. */
  readonly direct?: Parameters<typeof checkinTools>[0]["direct"];
  /** The GraphFlow runtime connector, when the installation has one. */
  readonly graphflow?: GraphflowRuntime;
};

export const visible = (
  github: AssistantDeps["github"],
  c: AssistantContext,
  name: string,
) => github.visibleOwner(c.owners, name.split("/")[0]);
