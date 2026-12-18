import { signInFor } from "./access";
import type { RuntimeServices } from "./services";
import type { GitHubAppSettings } from "../../github";
import {
  GitHubApp,
  RepositoryAccess,
  memberCheck,
  atLeast,
} from "../../github";
import { IntegrationRegistry } from "../../ingress";
import type { Integration } from "../../ingress";
import type { SecretStore } from "../../secrets";
import type { SlackReplies, SlackAppSettings } from "../../slack";
import {
  SlackAdmin,
  SlackApi,
  SlackIntegration,
  SlackLogins,
  SlackOnboarding,
} from "../../slack";
import { loadDecoyKey } from "./environment";
import { slackInstalls, getSlackSettings } from "./settings";
import type { RuntimeTools } from "./tools";
import type { RuntimeChat } from "./chat";

type ConnectedGitHub = {
  readonly settings: GitHubAppSettings;
  readonly app: GitHubApp;
};

export class RuntimeIntegrations {
  constructor(
    private readonly services: RuntimeServices,
    private readonly chat: RuntimeChat,
    private readonly tools: RuntimeTools,
  ) {}

  public readonly getIntegrations = async (): Promise<IntegrationRegistry> => {
    await loadDecoyKey();
    const integrations: Array<Integration> = [];
    const settings = await this.services.store.getGitHubSettings();

    const github = settings
      ? { settings, app: new GitHubApp(settings) }
      : undefined;

    const replies = await this.services.store.slackReplies();

    if (github) {
      integrations.push(
        this.tools.issuesFor(github.settings, github.app, { replies }),
      );
    }

    const slackSettings = await getSlackSettings();

    if (slackSettings && replies) {
      integrations.push(this.slackIntegration(slackSettings, replies, github));
    }

    return new IntegrationRegistry(integrations);
  };

  private slackIntegration(
    slackSettings: SlackAppSettings,
    replies: SlackReplies,
    github?: ConnectedGitHub,
  ) {
    const api = new SlackApi();

    const admin = new SlackAdmin(
      this.services.store.getCoordinator(),
      slackInstalls(),
      api,
    );

    // The assistant needs to know who people are on GitHub.
    const people = this.peopleFor(github, { api, admin }, slackSettings);

    const helper = people
      ? this.chat.assistantFor(
          people.settings,
          people.app,
          people.identity.access,
        )
      : undefined;

    // Logins for QA, added by members who can write to the repository.
    const store = this.services.memory.getSecrets();

    const logins = people ? this.loginsFor(people, api, store) : undefined;

    return new SlackIntegration(
      slackSettings,
      slackInstalls(),
      this.services.store.getCoordinator(),
      replies,
      github?.app,
      api,
      undefined,
      undefined,
      people?.identity,
      admin,
      helper,
    )
      .withLogins(logins)
      .withHeld(this.services.store.getHeld());
  }

  private loginsFor(
    {
      app,
      identity,
    }: NonNullable<ReturnType<RuntimeIntegrations["peopleFor"]>>,
    api: SlackApi,
    store: SecretStore | undefined,
  ) {
    if (!store) {
      return undefined;
    }

    return new SlackLogins(
      this.services.store.getCoordinator(),
      slackInstalls(),
      api,
      store,
      async (owner, repo, login) =>
        (await memberCheck(app)(owner, login)) &&
        atLeast(await identity.access.permission(owner, repo, login), "write"),
    );
  }

  private peopleFor(
    github: ConnectedGitHub | undefined,
    { api, admin }: { api: SlackApi; admin: SlackAdmin },
    slackSettings: SlackAppSettings,
  ) {
    if (!github) {
      return undefined;
    }

    const { app, settings } = github;

    const signIn = signInFor(app, settings);

    return signIn
      ? {
          app,
          settings,
          identity: {
            onboarding: new SlackOnboarding(
              this.services.store.getCoordinator(),
              api,
              app,
              signIn,
              slackSettings.signingSecret,
              undefined,
              undefined,
              admin,
            ),
            access: new RepositoryAccess(app),
          },
        }
      : undefined;
  }
}
