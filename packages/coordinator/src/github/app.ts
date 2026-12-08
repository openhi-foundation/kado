import { createSign } from "node:crypto";
import { hitRule } from "../guard/log";
import {
  githubResend,
  githubWhereOf,
  heldReason,
  outboundGate,
  scanGitHub,
} from "../guard/outbound";

export interface GitHubAppSettings {
  readonly appId: string;
  /** PEM private key from the App's settings page. */
  readonly privateKey: string;
  readonly webhookSecret: string;
  /** The token-less user account people assign issues to. */
  readonly accountLogin: string;
  /** The App's slug; its bot user is `<slug>[bot]`. */
  readonly appSlug: string;
  /** Defaults to https://api.github.com; set for GitHub Enterprise Server. */
  readonly apiUrl?: string;
  /**
   * Accounts whose installations Kado serves. Events from any other
   * installation of the App are ignored. Empty or missing serves none.
   */
  readonly allowedOwners?: ReadonlyArray<string>;
  /**
   * Repositories ("owner/name") left alone even though their owner is
   * served, such as a sandbox another installation of Kado works on.
   */
  readonly skippedRepositories?: ReadonlyArray<string>;
  /**
   * The App's OAuth client, for people signing in to link their Slack
   * account to their GitHub login, and for onboarding installs.
   */
  readonly clientId?: string;
  readonly clientSecret?: string;
}

export class GitHubError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const base64url = (value: string | Buffer) =>
  Buffer.from(value).toString("base64url");

/**
 * GitHub App authentication: a short JWT signed with the App's key, exchanged
 * for an installation token scoped to the repositories one action needs.
 */
export class GitHubApp {
  private readonly apiUrl: string;
  private readonly tokens = new Map<
    string,
    { token: string; expires: number }
  >();
  private readonly installations = new Map<string, number>();
  private readonly accountTypes = new Map<string, "Organization" | "User">();
  /** Owners linked through onboarding, served beside the settings' list. */
  private readonly linked = new Set<string>();

  public constructor(
    private readonly settings: GitHubAppSettings,
    private readonly now: () => number = Date.now,
  ) {
    this.apiUrl = (settings.apiUrl ?? "https://api.github.com").replace(
      /\/$/,
      "",
    );
  }

  public get accountLogin(): string {
    return this.settings.accountLogin;
  }

  /** Whether this installation's owner is one Kado serves. */
  public serves(owner: string): boolean {
    return (
      this.linked.has(owner.toLowerCase()) ||
      (this.settings.allowedOwners ?? []).some(
        (allowed) => allowed.toLowerCase() === owner.toLowerCase(),
      )
    );
  }

  /** Serve owners linked to a Slack workspace, as well as the settings' list. */
  public serveLinked(owners: Iterable<string>): this {
    for (const owner of owners) this.linked.add(owner.toLowerCase());
    return this;
  }

  public get slug(): string {
    return this.settings.appSlug;
  }

  /** Whether Kado works on this repository: a served owner, not skipped. */
  public servesRepository(owner: string, repo: string): boolean {
    const name = `${owner}/${repo}`.toLowerCase();
    return (
      this.serves(owner) &&
      !(this.settings.skippedRepositories ?? []).some(
        (skipped) => skipped.toLowerCase() === name,
      )
    );
  }

  public get skippedRepositories(): ReadonlyArray<string> {
    return this.settings.skippedRepositories ?? [];
  }

  public get botLogin(): string {
    return `${this.settings.appSlug}[bot]`;
  }

  public appJwt(): string {
    const issuedAt = Math.floor(this.now() / 1000) - 60;
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(
      JSON.stringify({
        iat: issuedAt,
        exp: issuedAt + 540,
        iss: this.settings.appId,
      }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${base64url(signer.sign(this.settings.privateKey))}`;
  }

  /**
   * Call the API as the App itself (JWT), for endpoints such as `/app` and
   * `/app/hook/config` that act on the App rather than an installation.
   */
  public appRequest<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    return this.call<T>(`Bearer ${this.appJwt()}`, method, path, body);
  }

  /**
   * An installation token limited to one repository, cached until five
   * minutes before it expires.
   */
  public async installationToken(
    installationId: number,
    repository?: string,
  ): Promise<string> {
    const cacheKey = `${installationId}:${repository ?? "*"}`;
    const cached = this.tokens.get(cacheKey);
    if (cached && cached.expires - 5 * 60_000 > this.now()) return cached.token;

    const body = repository ? { repositories: [repository] } : {};
    const result = await this.call<{ token: string; expires_at: string }>(
      `Bearer ${this.appJwt()}`,
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      body,
    );
    this.tokens.set(cacheKey, {
      token: result.token,
      expires: new Date(result.expires_at).getTime(),
    });
    return result.token;
  }

  /**
   * A fresh, uncached token for one repository (or several, or with null
   * every one the installation has) with only the given permissions, for
   * handing to something outside the coordinator.
   */
  public async scopedToken(
    installationId: number,
    repository: string | ReadonlyArray<string> | null,
    permissions: Record<string, "read" | "write">,
  ): Promise<{ token: string; expiresAt: string }> {
    const result = await this.call<{ token: string; expires_at: string }>(
      `Bearer ${this.appJwt()}`,
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      {
        ...(repository === null
          ? {}
          : {
              repositories:
                typeof repository === "string" ? [repository] : repository,
            }),
        permissions,
      },
    );
    return { token: result.token, expiresAt: result.expires_at };
  }

  /** Where repositories are cloned from: github.com, or the Enterprise host. */
  public get webUrl(): string {
    return this.apiUrl === "https://api.github.com"
      ? "https://github.com"
      : this.apiUrl.replace(/\/api\/v3$/, "");
  }

  /**
   * Call the API as the installation. `repository` is the name without the
   * owner and scopes the token to it.
   */
  public async request<T = Record<string, unknown>>(
    installationId: number,
    method: string,
    path: string,
    body?: unknown,
    repository?: string,
  ): Promise<T> {
    // The outbound scan: a post that looks like it carries a secret goes
    // with a notice in its place, and waits for a person.
    const scan = scanGitHub(method, path, body);
    const token = await this.installationToken(installationId, repository);
    if (scan.kind === "clear") {
      return this.call<T>(`token ${token}`, method, path, body);
    }
    const response = await this.call<T>(
      `token ${token}`,
      method,
      path,
      scan.body,
    );
    const answer = response as unknown as Record<string, unknown> | undefined;
    const resend = githubResend(method, path, answer, this.apiUrl);
    const where = githubWhereOf(installationId, path, answer);
    await outboundGate()?.held({
      id: scan.id,
      rule: hitRule(scan.hits),
      reason: heldReason(scan.hits),
      what: `${scan.what}${where?.kind === "github" ? ` on ${where.repository}#${where.number}` : ""}`,
      ...(where ? { where } : {}),
      send: {
        kind: "github",
        installationId,
        method: resend.method,
        path: resend.path,
        // Sent again as it was (a review), or as an edit of the notice
        // with only what people read.
        fields:
          resend.method === method
            ? (body as Record<string, unknown>)
            : scan.fields,
        ...(repository ? { repository } : {}),
      },
    });
    return response;
  }

  /**
   * GET as the installation with bodies rendered too (`body_html`), where
   * images in private repositories are signed links.
   */
  public async requestRendered<T = Record<string, unknown>>(
    installationId: number,
    path: string,
    repository?: string,
  ): Promise<T> {
    const token = await this.installationToken(installationId, repository);
    return this.call<T>(
      `token ${token}`,
      "GET",
      path,
      undefined,
      this.apiUrl,
      "application/vnd.github.full+json",
    );
  }

  /**
   * GET a plain-text resource as the installation, such as a job's log.
   * GitHub answers logs with a redirect to storage, which fetch follows
   * without the token.
   */
  public async requestText(
    installationId: number,
    path: string,
    repository?: string,
  ): Promise<string> {
    const token = await this.installationToken(installationId, repository);
    const response = await fetch(`${this.apiUrl}${path}`, {
      headers: this.headers(`token ${token}`),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new GitHubError(
        response.status,
        `GET ${path}: ${response.status} ${text.slice(0, 200)}`,
      );
    }
    return text;
  }

  /**
   * A GraphQL query as the installation, for what REST doesn't cover, such
   * as project boards. Errors GitHub reports with a 200 are thrown.
   */
  public async graphql<T = Record<string, unknown>>(
    installationId: number,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const token = await this.installationToken(installationId);
    return this.graphqlAs<T>(token, query, variables);
  }

  /**
   * GraphQL with a token other than an installation's, such as the account's
   * user token for cards an installation can't see.
   */
  public async graphqlAs<T = Record<string, unknown>>(
    token: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const result = await this.call<{
      data?: T;
      errors?: Array<{ message: string }>;
    }>(
      `token ${token}`,
      "POST",
      "/graphql",
      { query, variables },
      this.graphqlUrl,
    );
    if (result.errors?.length) {
      throw new GitHubError(
        200,
        `graphql: ${result.errors.map((e) => e.message).join("; ")}`,
      );
    }
    return result.data as T;
  }

  /**
   * The App's installation on an account, for acting on something the
   * account owns rather than a repository an event came from.
   */
  public async installationFor(owner: string): Promise<number> {
    const cached = this.installations.get(owner.toLowerCase());
    if (cached) return cached;
    let found: { id: number };
    try {
      found = await this.appRequest<{ id: number }>(
        "GET",
        `/orgs/${encodeURIComponent(owner)}/installation`,
      );
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
      found = await this.appRequest<{ id: number }>(
        "GET",
        `/users/${encodeURIComponent(owner)}/installation`,
      );
    }
    this.installations.set(owner.toLowerCase(), found.id);
    return found.id;
  }

  /**
   * Whether a GitHub account is an organization or a person, asked as its
   * own installation, or any of the App's when it has none. Undefined when
   * there's no such account; throws when GitHub can't be asked. Kept for the
   * container's life: it never changes.
   */
  public async accountType(
    login: string,
  ): Promise<"Organization" | "User" | undefined> {
    const known = this.accountTypes.get(login.toLowerCase());
    if (known) return known;
    let installationId: number | undefined;
    try {
      installationId = await this.installationFor(login);
    } catch {
      const any = await this.appRequest<Array<{ id: number }>>(
        "GET",
        "/app/installations?per_page=1",
      );
      installationId = any[0]?.id;
    }
    // No installation to ask as: unsure, not "no such account".
    if (installationId === undefined) {
      throw new GitHubError(503, "no installation to ask GitHub as");
    }
    try {
      const account = await this.request<{ type?: string }>(
        installationId,
        "GET",
        `/users/${encodeURIComponent(login)}`,
      );
      const type = account.type === "Organization" ? "Organization" : "User";
      this.accountTypes.set(login.toLowerCase(), type);
      return type;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  /** Like `request`, but returns the status instead of throwing on 404. */
  public async status(
    installationId: number,
    method: string,
    path: string,
    repository?: string,
  ): Promise<number> {
    const token = await this.installationToken(installationId, repository);
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: this.headers(`token ${token}`),
      redirect: "manual",
    });
    return response.status;
  }

  private headers(authorization: string) {
    return {
      authorization,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "kado",
      "content-type": "application/json",
    };
  }

  /** GitHub.com serves GraphQL beside REST; Enterprise Server under /api. */
  private get graphqlUrl(): string {
    return this.apiUrl === "https://api.github.com"
      ? this.apiUrl
      : this.apiUrl.replace(/\/v3$/, "");
  }

  private async call<T>(
    authorization: string,
    method: string,
    path: string,
    body?: unknown,
    baseUrl: string = this.apiUrl,
    accept?: string,
  ): Promise<T> {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...this.headers(authorization),
        ...(accept ? { accept } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try {
        message = String(
          (JSON.parse(text) as { message?: string }).message ?? text,
        );
      } catch {
        // Not JSON; keep the raw text.
      }
      throw new GitHubError(
        response.status,
        `${method} ${path}: ${response.status} ${message}`,
      );
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
}
