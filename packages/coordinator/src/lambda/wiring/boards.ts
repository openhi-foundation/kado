import type { SlackReplies } from "../../slack";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { LEAD_ROLE } from "@kado/protocol";
import {
  GitHubAccountToken,
  GitHubApp,
  GitHubLead,
  GitHubBoards,
  githubWorkflowCards,
  refreshWith,
  AccountSecret,
  GitHubPullRequests,
  QaStarter,
} from "../../github";
import { Lead } from "../../lead";
import { createDocumentClient } from "../../client";
import { DynamoWorkflowRunStore } from "../../workflows";
import { required } from "./environment";
import type { RuntimeStore } from "./store";
import type { RuntimeMemory } from "./memory";
import type { RuntimeModels } from "./routing";

export class RuntimeBoards {
  constructor(
    private readonly store: RuntimeStore,
    private readonly memory: RuntimeMemory,
    private readonly models: RuntimeModels,
  ) {}

  private account: GitHubAccountToken | undefined;

  /**
   * The account's user token, when an operator connected it with
   * `kado github connect-account`. One per container, so its cache lasts.
   */
  private readonly getAccount = (
    app: GitHubApp,
  ): GitHubAccountToken | undefined => {
    const arn = process.env.KADO_GITHUB_ACCOUNT_SECRET_ARN;

    if (!arn) {
      return undefined;
    }

    const secrets = new SecretsManagerClient({});
    this.account ??= new GitHubAccountToken(
      {
        read: async () => {
          const result = await secrets.send(
            new GetSecretValueCommand({ SecretId: arn }),
          );

          const parsed = AccountSecret.safeParse(
            JSON.parse(result.SecretString ?? "{}"),
          );

          // A placeholder until connected.
          return parsed.success && parsed.data.refreshToken
            ? parsed.data
            : undefined;
        },
        write: async (secret) => {
          await secrets.send(
            new PutSecretValueCommand({
              SecretId: arn,
              SecretString: JSON.stringify(secret),
            }),
          );
        },
      },
      this.store.getCoordinator(),
      refreshWith(app.webUrl),
    );

    return this.account;
  };

  /** QA runs: asked for, or started when a card enters Testing. */
  public readonly qaWith = (app: GitHubApp) =>
    new QaStarter(
      app,
      this.store.getCoordinator(),
      this.memory.getMemory(),
      this.memory.getSecrets(),
    );

  /** Workflow runs live in the coordinator's table, so restarts keep them. */
  public readonly workflowCardsWith = (app: GitHubApp) =>
    githubWorkflowCards(
      app,
      this.store.getCoordinator(),
      this.boardsWith(app),
      new DynamoWorkflowRunStore(
        createDocumentClient(),
        required("KADO_TABLE_NAME"),
      ),
    );

  public readonly boardsWith = (app: GitHubApp) =>
    new GitHubBoards(
      app,
      this.store.getCoordinator(),
      undefined,
      undefined,
      this.getAccount(app),
    );

  public readonly getBoards = async (): Promise<GitHubBoards | undefined> => {
    const settings = await this.store.getGitHubSettings();

    return settings ? this.boardsWith(new GitHubApp(settings)) : undefined;
  };

  public readonly getWorkflowCards = async () => {
    const settings = await this.store.getGitHubSettings();

    return settings
      ? this.workflowCardsWith(new GitHubApp(settings))
      : undefined;
  };

  public readonly getPullRequests = async (): Promise<
    GitHubPullRequests | undefined
  > => {
    const settings = await this.store.getGitHubSettings();

    if (!settings) {
      return undefined;
    }

    const app = new GitHubApp(settings);

    return this.pullsWith(app)(await this.store.slackReplies());
  };

  public pullsWith(app: GitHubApp) {
    const store = this.store.getCoordinator();
    const boards = this.boardsWith(app);
    const memory = this.memory.getMemory();

    return (replies?: SlackReplies) =>
      new GitHubPullRequests(app, store, boards, undefined, memory, replies)
        .withQa(this.qaWith(app))
        .withLead(this.leadWith(app));
  }

  /**
   * The Lead: answers questions and stops, reads Kado's PRs before a person
   * is asked, and restarts work that gave up. Its instructions are the
   * organization's Lead role.
   */
  public readonly leadWith = (app: GitHubApp): GitHubLead => {
    const store = this.store.getCoordinator();

    return new GitHubLead(
      app,
      store,
      new Lead({
        coordinator: store,
        memory: this.memory.getMemory(),
        model: async () => this.models.leadModel(),
        instructions: async (owner) =>
          (await this.models.orgRoles(owner)).find((r) => r.name === LEAD_ROLE)
            ?.instructions ?? "",
        fileCard: async ({ owner, repository, title, body }) => {
          const issue = await app.request<{ html_url?: string }>(
            await app.installationFor(owner),
            "POST",
            `/repos/${repository}/issues`,
            { title, body },
            repository.split("/")[1],
          );

          return issue.html_url;
        },
      }),
    );
  };
}
