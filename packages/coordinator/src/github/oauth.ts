import { AccountTokenError, requestToken } from "./account";
import type { GitHubApp } from "./app";

/**
 * People signing in to the Kado App on the web, to prove their GitHub
 * login. Kado reads who they are and keeps nothing else: the user token is
 * dropped as soon as the login is known.
 */
export class GitHubUserSignIn {
  public constructor(
    private readonly app: GitHubApp,
    private readonly client: { clientId: string; clientSecret: string },
    private readonly apiUrl: string = "https://api.github.com",
  ) {}

  /** Where to send someone to sign in; GitHub returns them with `state`. */
  public url(state: string): string {
    return `${this.app.webUrl}/login/oauth/authorize?client_id=${encodeURIComponent(this.client.clientId)}&state=${encodeURIComponent(state)}`;
  }

  /** The login behind a callback's code. */
  public async login(code: string): Promise<string> {
    const token = await requestToken(this.app.webUrl, {
      client_id: this.client.clientId,
      client_secret: this.client.clientSecret,
      code,
    });
    if (!token.access_token) {
      throw new AccountTokenError(
        token.error ?? "no_token",
        token.error_description ?? "GitHub returned no token",
      );
    }
    const response = await fetch(`${this.apiUrl}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `token ${token.access_token}`,
      },
    });
    const { login } = (await response.json()) as { login?: string };
    if (!response.ok || !login) {
      throw new AccountTokenError(
        `http_${response.status}`,
        "could not read who signed in",
      );
    }
    return login;
  }
}

export type Permission =
  "admin" | "maintain" | "write" | "triage" | "read" | "none";

const RANK: Record<Permission, number> = {
  none: 0,
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

/** Whether a permission is at least another. */
export const atLeast = (have: Permission, need: Permission) =>
  RANK[have] >= RANK[need];

/**
 * A person's access to a repository, as the App's installation sees it:
 * members, outside collaborators and teams alike. Cached briefly, since a
 * Slack thread asks the same question several times.
 */
export class RepositoryAccess {
  private readonly cache = new Map<
    string,
    { at: number; permission: Permission }
  >();

  public constructor(
    private readonly app: GitHubApp,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  public async permission(
    owner: string,
    repo: string,
    login: string,
  ): Promise<Permission> {
    const key = `${owner}/${repo}/${login}`.toLowerCase();
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.permission;
    let permission: Permission = "none";
    try {
      const installationId = await this.app.installationFor(owner);
      const result = await this.app.request<{ permission?: Permission }>(
        installationId,
        "GET",
        `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
        undefined,
        repo,
      );
      permission = result.permission ?? "none";
    } catch {
      // Not a collaborator, or a repository the App can't see: no access.
      permission = "none";
    }
    this.cache.set(key, { at: this.now(), permission });
    return permission;
  }
}
