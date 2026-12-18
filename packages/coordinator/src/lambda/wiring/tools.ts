import type { RuntimeServices } from "./services";
import {
  AssistantGitHub,
  AssistantToolHost,
  assistantTools,
} from "../../assistant";
import type { Tool } from "../../assistant";
import type { GitHubAppSettings } from "../../github";
import {
  GitHubApp,
  GitHubFollowUps,
  RepositoryAccess,
  GitHubIntegration,
  DependencyWaits,
} from "../../github";
import { Guard as ToolGuard } from "../../guard/guard";
import type { SlackReplies } from "../../slack";
import { conversationImages, SlackAdmin, SlackApi } from "../../slack";
import { getImages } from "./environment";
import { slackInstalls, getSlackSettings } from "./settings";

export class RuntimeTools {
  constructor(private readonly services: RuntimeServices) {}

  /**
   * The tools a conversation turn's agent calls back for, when both Slack and
   * GitHub are connected.
   */
  public readonly getAssistantToolHost = async (): Promise<
    AssistantToolHost | undefined
  > => {
    const settings = await this.services.store.getGitHubSettings();

    if (!settings?.clientId || !(await getSlackSettings())) {
      return undefined;
    }

    const app = new GitHubApp(settings);

    return new AssistantToolHost(
      this.assistantToolsFor(settings, app, new RepositoryAccess(app)),
      this.services.store.getCoordinator(),
      slackInstalls(),
      new SlackApi(),
      // Every call a run's agent makes is checked before it acts.
      new ToolGuard(
        this.services.store.getCoordinator(),
        this.services.store.getHeld(),
        this.services.models.optionalRouter,
      ),
    );
  };

  /**
   * Kado's assistant tools: what a conversation turn's agent calls back for
   * from a machine, and what a turn answered in the coordinator calls.
   */
  public readonly assistantToolsFor = (
    settings: GitHubAppSettings,
    app: GitHubApp,
    access: RepositoryAccess,
  ): Array<Tool> => {
    const store = this.services.store.getCoordinator();

    const reads = new AssistantGitHub(
      app,
      store,
      this.services.boards.boardsWith(app),
      access,
    );

    const proposals = this.services.proposalsFor(app, reads);

    const api = new SlackApi();

    const admin = new SlackAdmin(store, slackInstalls(), api);

    const issues = this.issuesFor(settings, app);

    return assistantTools({
      github: reads,
      proposals,
      coordinator: store,
      admin,
      memory: this.services.memory.getMemory(),
      followUps: new GitHubFollowUps(app, store),
      startIssue: (args) => issues.workOnIssue(args),
      waits: new DependencyWaits(app, store),
      ...this.mediaTools(app),
      ...this.slackTools(api),
    });
  };

  public issuesFor(
    settings: GitHubAppSettings,
    app: GitHubApp,
    ingress?: { replies?: SlackReplies },
  ) {
    const integration = new GitHubIntegration(
      app,
      settings.webhookSecret,
      undefined,
      this.services.boards.boardsWith(app),
      ingress
        ? this.services.boards.pullsWith(app)(ingress.replies)
        : undefined,
      undefined,
      this.services.memory.getMemory(),
      this.services.store.getCoordinator(),
      // The router applies boards' rules for starting cards.
      this.services.models.routing(),
    )
      .withFigma(this.services.media.getFigma())
      .withQa(this.services.boards.qaWith(app));

    if (ingress) {
      integration.withHeld(this.services.store.getHeld());
    }

    return integration.withWorkflows(
      this.services.boards.workflowCardsWith(app),
    );
  }

  private mediaTools(
    app: GitHubApp,
  ): Pick<
    Parameters<typeof assistantTools>[0],
    "shelve" | "figma" | "figmaWrites" | "mcp" | "images" | "qa" | "secrets"
  > {
    const figma = this.services.media.getFigma();
    const figmaWrites = this.services.media.getFigmaWrites();
    const mcp = this.services.memory.getMcpTools();

    return {
      shelve: async (contentId, owner) => {
        await this.services.boards
          .boardsWith(app)
          .move(contentId, "ready", { owner });
      },
      figma,
      figmaWrites,
      ...(mcp && { mcp }),
      images: getImages(),
      qa: this.services.boards.qaWith(app),
      secrets: this.services.memory.getSecrets(),
    };
  }

  private slackTools(
    api: SlackApi,
  ): Pick<Parameters<typeof assistantTools>[0], "direct" | "threadImages"> {
    return {
      direct: async (team, user, text) => {
        const replies = await this.services.store.slackReplies();

        if (!replies) {
          throw new Error("Slack isn't set up");
        }

        return replies.direct(team, user, text);
      },
      threadImages: async (c) => {
        const install = await slackInstalls().get(c.team);

        return install
          ? conversationImages(api, install.botToken, c.channel, c.threadTs)
          : [];
      },
    };
  }
}
