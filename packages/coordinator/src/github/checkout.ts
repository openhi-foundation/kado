import type { Checkout } from "@kado/protocol";
import type { CheckoutProvider } from "../checkout";
import type { AssignmentRecord } from "../coordinator";
import type { GitHubApp } from "./app";

/**
 * Read-only checkouts for tasks on a GitHub repository, whichever surface
 * they were asked for on: an installation token limited to the task's
 * repository with contents read and nothing else. It cannot push.
 */
export class GitHubCheckout implements CheckoutProvider {
  public constructor(private readonly app: GitHubApp) {}

  public async checkout(
    assignment: AssignmentRecord,
  ): Promise<Checkout | undefined> {
    const context = assignment.source.context;
    if (!context?.owner || !context.repo || !context.installationId) {
      return undefined;
    }
    const owner = String(context.owner);
    const repo = String(context.repo);
    if (!this.app.servesRepository(owner, repo)) return undefined;

    const { token, expiresAt } = await this.app.scopedToken(
      Number(context.installationId),
      repo,
      { contents: "read", metadata: "read" },
    );
    return { url: `${this.app.webUrl}/${owner}/${repo}.git`, token, expiresAt };
  }

  public async checkoutRepository(
    repository: string,
  ): Promise<Checkout | undefined> {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo || !this.app.servesRepository(owner, repo)) {
      return undefined;
    }
    const installationId = await this.app
      .installationFor(owner)
      .catch(() => undefined);
    if (!installationId) return undefined;
    const { token, expiresAt } = await this.app.scopedToken(
      installationId,
      repo,
      { contents: "read", metadata: "read" },
    );
    return { url: `${this.app.webUrl}/${owner}/${repo}.git`, token, expiresAt };
  }

  public async readToken(
    owner: string,
    repositories: ReadonlyArray<string>,
  ): Promise<{ token: string; expiresAt: string } | undefined> {
    if (!this.app.serves(owner)) return undefined;
    const names = repositories.filter((name) =>
      this.app.servesRepository(owner, name),
    );
    if (!names.length) return undefined;
    const installationId = await this.app
      .installationFor(owner)
      .catch(() => undefined);
    if (!installationId) return undefined;
    return this.app.scopedToken(installationId, names, READ_ONLY);
  }
}

/**
 * What an agent's `gh` may do in its run's own repositories: read code,
 * issues and PRs, plus CI (to read a failed run's log) and deployments
 * (where a QA run finds merged work live). Nothing else, and no writes.
 */
export const READ_ONLY: Record<string, "read"> = {
  contents: "read",
  issues: "read",
  pull_requests: "read",
  actions: "read",
  checks: "read",
  deployments: "read",
  metadata: "read",
};
