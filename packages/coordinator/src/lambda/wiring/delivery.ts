import type { RuntimeServices } from "./services";
import { Dispatcher } from "../../delivery";
import {
  GitHubApp,
  GitHubCheckFixes,
  GitHubFollowUps,
  GitHubPublisher,
  GitHubDeliveryTarget,
  memberCheck,
} from "../../github";
import { boardAdapterTargets } from "../../board-adapter";
import type { BoardAdapterRegistration } from "../../board-adapter";
import { MemoryDeliveryTarget } from "../../memory";
import type { SlackReplies } from "../../slack";
import { SlackDeliveryTarget } from "../../slack";
import { getScreenshotHost, getArtifacts, loadDecoyKey } from "./environment";

export class RuntimeDelivery {
  constructor(private readonly services: RuntimeServices) {}

  private boardAdapters: ReadonlyArray<BoardAdapterRegistration> = [];

  /** Board adapters a product adds beside GitHub and Slack; install before the first dispatch. */
  public readonly installBoardAdapters = (
    adapters: ReadonlyArray<BoardAdapterRegistration>,
  ): void => {
    this.boardAdapters = adapters;
  };

  public readonly getDispatcher = async (): Promise<Dispatcher> => {
    await loadDecoyKey();
    const settings = await this.services.store.getGitHubSettings();
    const app = settings ? new GitHubApp(settings) : undefined;
    const replies = await this.services.store.slackReplies();

    return new Dispatcher(this.services.store.getCoordinator(), [
      new MemoryDeliveryTarget(
        this.services.store.getCoordinator(),
        this.services.memory.getMemory(),
        app ? memberCheck(app) : undefined,
      ),
      ...(app ? [this.githubTarget(app, replies)] : []),
      ...(replies ? [this.slackTarget(app, replies)] : []),
      ...boardAdapterTargets(
        this.services.store.getCoordinator(),
        this.boardAdapters,
      ),
    ]);
  };

  private githubTarget(app: GitHubApp, replies?: SlackReplies) {
    return new GitHubDeliveryTarget(
      app,
      this.services.store.getCoordinator(),
      getArtifacts(),
      this.services.boards.boardsWith(app),
      this.services.memory.getMemory(),
      replies
        ? async (thread, text) => {
            await replies.post(thread, text);
          }
        : undefined,
    )
      .withQa({
        screenshots: getScreenshotHost(),
        secrets: this.services.memory.getSecrets(),
        ...(replies && { slack: replies }),
      })
      .withHeld(this.services.store.getHeld())
      .withLead(this.services.boards.leadWith(app));
  }

  private slackTarget(app: GitHubApp | undefined, replies: SlackReplies) {
    return new SlackDeliveryTarget(
      this.services.store.getCoordinator(),
      replies,
      app
        ? {
            app,
            publisher: new GitHubPublisher(
              app,
              this.services.store.getCoordinator(),
              getArtifacts(),
            ).withSecrets(this.services.memory.getSecrets()),
            fixes: new GitHubCheckFixes(
              app,
              this.services.store.getCoordinator(),
              undefined,
              undefined,
              this.services.memory.getMemory(),
              replies,
            ),
            followUps: new GitHubFollowUps(
              app,
              this.services.store.getCoordinator(),
            ),
          }
        : undefined,
      this.services.memory.getMemory(),
    )
      .withHeld(this.services.store.getHeld())
      .withLead(app ? this.services.boards.leadWith(app) : undefined);
  }
}
