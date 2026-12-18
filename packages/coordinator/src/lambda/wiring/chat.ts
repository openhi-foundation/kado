import type { RuntimeServices } from "./services";
import { PM_ROLE } from "@kado/protocol";
import { orgRoleCheck } from "../../access";
import {
  AssistantGitHub,
  CoordinatorTurns,
  systemPrompt,
} from "../../assistant";
import type { GitHubAppSettings } from "../../github";
import { GitHubApp, RepositoryAccess } from "../../github";
import { chatDeadline, CliChat } from "../../cli-chat";
import { McpServer } from "../../mcp";
import type { SlackAssistant } from "../../slack";
import type { RuntimeTools } from "./tools";
import { writeEvent } from "../../substrate/utils/log";

/** Kado as an MCP server, over the chat the API already built. */
export const getMcp = (chat: CliChat | undefined): McpServer | undefined =>
  chat
    ? new McpServer({
        chat,
        audit: (entry) => writeEvent({ msg: "kado.mcp", ...entry }),
      })
    : undefined;

export class RuntimeChat {
  constructor(
    private readonly services: RuntimeServices,
    private readonly tools: RuntimeTools,
  ) {}

  /**
   * When the function handling this invocation stops (epoch ms), for turns
   * answered in it; unknown outside Lambda.
   */
  private invocationDeadline: number | undefined;

  public readonly setInvocationDeadline = (at: number | undefined) => {
    this.invocationDeadline = at;
  };

  private turnsFor(
    settings: GitHubAppSettings,
    app: GitHubApp,
    access: RepositoryAccess,
  ) {
    const store = this.services.store.getCoordinator();

    return new CoordinatorTurns({
      coordinator: store,
      tools: this.tools.assistantToolsFor(settings, app, access),
      model: this.services.models.assistantModel,
      system: systemPrompt(store),
      pm: async (owner) =>
        (await this.services.models.orgRoles(owner)).find(
          (r) => r.name === PM_ROLE,
        )?.instructions,
      log: writeEvent,
    });
  }

  /** Kado's conversations: routing, a turn's instructions, and proposals. */
  public readonly assistantFor = (
    settings: GitHubAppSettings,
    app: GitHubApp,
    access: RepositoryAccess,
  ): SlackAssistant => {
    const reads = new AssistantGitHub(
      app,
      this.services.store.getCoordinator(),
      this.services.boards.boardsWith(app),
      access,
    );

    // Turns that need only Kado's tools are answered here, without a machine.
    const turns = this.turnsFor(settings, app, access);

    return {
      proposals: this.services.proposalsFor(app, reads),
      ...this.services.models.routing(),
      answer: (args) =>
        turns.answer({ ...args, deadline: this.invocationDeadline }),
    };
  };

  /**
   * `kado chat`: the same assistant, tools and proposals as a Slack DM,
   * answered in the API's own function for a person signed in from a terminal.
   */
  public readonly getChat = async (): Promise<CliChat | undefined> => {
    const settings = await this.services.store.getGitHubSettings();

    if (!settings) {
      return undefined;
    }

    const app = new GitHubApp(settings);
    const access = new RepositoryAccess(app);
    const store = this.services.store.getCoordinator();
    const turns = this.turnsFor(settings, app, access);

    return new CliChat({
      chats: store,
      orgs: store.kadoOrgs,
      role: orgRoleCheck(app),
      answer: (args) =>
        turns.answer({
          ...args,
          deadline: chatDeadline(),
        }),
      proposals: this.services.proposalsFor(
        app,
        new AssistantGitHub(
          app,
          store,
          this.services.boards.boardsWith(app),
          access,
        ),
      ),
    });
  };
}
