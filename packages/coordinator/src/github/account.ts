import { z } from "zod";
import type { AccountToken } from "./boards";

/**
 * The account people assign issues to, signed in to the App once with the
 * device flow. Its user token reaches what both the App and the account can,
 * which is how Kado moves a card on one organization's board for an issue
 * in another. Optional: without it Kado moves same-organization cards only.
 */
export const AccountSecret = z.object({
  login: z.string(),
  clientId: z.string(),
  clientSecret: z.string(),
  accessToken: z.string(),
  accessTokenExpiresAt: z.string(),
  refreshToken: z.string(),
  refreshTokenExpiresAt: z.string(),
  /** Set when GitHub refused the refresh token; sign in again to clear. */
  disconnected: z.string().optional(),
});
export type AccountSecret = z.infer<typeof AccountSecret>;

/** Where the secret lives: Secrets Manager in the cloud, a file locally. */
export interface AccountSecretStore {
  read(): Promise<AccountSecret | undefined>;
  write(secret: AccountSecret): Promise<void>;
}

/** One refresher at a time: GitHub's refresh tokens work once. */
export interface AccountLock {
  acquireLock(
    name: string,
    ttlMs: number,
    waitMs?: number,
  ): Promise<string | undefined>;
  releaseLock(name: string, owner: string): Promise<void>;
}

/** GitHub's answer to a token request, success or not. */
export interface TokenResponse {
  readonly access_token?: string;
  readonly expires_in?: number;
  readonly refresh_token?: string;
  readonly refresh_token_expires_in?: number;
  readonly error?: string;
  readonly error_description?: string;
}

const LOCK = "github-account";
/** Refresh this long before the access token runs out. */
const MARGIN_MS = 5 * 60_000;

/** A token response as the secret to store, or an error naming GitHub's. */
export const secretFrom = (
  previous: Pick<AccountSecret, "login" | "clientId" | "clientSecret">,
  response: TokenResponse,
  now: number,
): AccountSecret => {
  if (!response.access_token || !response.refresh_token) {
    throw new AccountTokenError(
      response.error ?? "no_token",
      response.error_description ?? "GitHub returned no token",
    );
  }
  return {
    login: previous.login,
    clientId: previous.clientId,
    clientSecret: previous.clientSecret,
    accessToken: response.access_token,
    accessTokenExpiresAt: new Date(
      now + (response.expires_in ?? 8 * 3600) * 1000,
    ).toISOString(),
    refreshToken: response.refresh_token,
    refreshTokenExpiresAt: new Date(
      now + (response.refresh_token_expires_in ?? 180 * 86400) * 1000,
    ).toISOString(),
  };
};

export class AccountTokenError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

/** POST to GitHub's OAuth token endpoint, as the App's OAuth client. */
export const requestToken = async (
  webUrl: string,
  body: Record<string, string>,
): Promise<TokenResponse> => {
  const response = await fetch(`${webUrl}/login/oauth/access_token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new AccountTokenError(
      "http_" + response.status,
      await response.text(),
    );
  }
  return (await response.json()) as TokenResponse;
};

export class GitHubAccountToken implements AccountToken {
  private cached?: { token: string; expiresAt: number };

  public constructor(
    private readonly store: AccountSecretStore,
    private readonly lock: AccountLock,
    private readonly refresh: (secret: AccountSecret) => Promise<TokenResponse>,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly now: () => number = Date.now,
  ) {}

  public async token(): Promise<string | undefined> {
    if (this.cached && this.fresh(this.cached.expiresAt)) {
      return this.cached.token;
    }
    const secret = await this.store.read();
    if (!secret || secret.disconnected) return undefined;
    if (this.fresh(Date.parse(secret.accessTokenExpiresAt))) {
      return this.remember(secret);
    }

    const owner = await this.lock.acquireLock(LOCK, 30_000, 10_000);
    if (!owner) {
      // Another refresher held on past the wait; it stored a new token, or
      // the next call tries again.
      const again = await this.store.read();
      return again &&
        !again.disconnected &&
        this.fresh(Date.parse(again.accessTokenExpiresAt))
        ? this.remember(again)
        : undefined;
    }
    try {
      // Someone may have refreshed while this waited for the lock.
      const current = await this.store.read();
      if (!current || current.disconnected) return undefined;
      if (this.fresh(Date.parse(current.accessTokenExpiresAt))) {
        return this.remember(current);
      }
      let next: AccountSecret;
      try {
        next = secretFrom(current, await this.refresh(current), this.now());
      } catch (error) {
        if (
          error instanceof AccountTokenError &&
          error.code === "bad_refresh_token"
        ) {
          // Signing in again is the only way back; until then, same-org only.
          await this.store.write({ ...current, disconnected: error.message });
          this.log({
            msg: "kado.github_account_disconnected",
            login: current.login,
            error: error.message,
          });
          return undefined;
        }
        throw error;
      }
      await this.store.write(next);
      this.log({ msg: "kado.github_account_refreshed", login: next.login });
      return this.remember(next);
    } finally {
      await this.lock.releaseLock(LOCK, owner);
    }
  }

  private fresh(expiresAt: number): boolean {
    return Number.isFinite(expiresAt) && expiresAt - MARGIN_MS > this.now();
  }

  private remember(secret: AccountSecret): string {
    this.cached = {
      token: secret.accessToken,
      expiresAt: Date.parse(secret.accessTokenExpiresAt),
    };
    return secret.accessToken;
  }
}

/** The refresh call for a stored secret. */
export const refreshWith =
  (webUrl: string) =>
  (secret: AccountSecret): Promise<TokenResponse> =>
    requestToken(webUrl, {
      client_id: secret.clientId,
      client_secret: secret.clientSecret,
      grant_type: "refresh_token",
      refresh_token: secret.refreshToken,
    }).then((response) => {
      if (response.error) {
        throw new AccountTokenError(
          response.error,
          response.error_description ?? response.error,
        );
      }
      return response;
    });

/**
 * Sign the account in to the App with the device flow: GitHub shows a code,
 * the account enters it at the verification page, and this polls until it
 * does. Returns the secret to store, for whichever user signed in.
 */
export const signInWithDevice = async (args: {
  readonly webUrl: string;
  readonly apiUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly show: (code: string, url: string) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<AccountSecret> => {
  const now = args.now ?? Date.now;
  const sleep =
    args.sleep ??
    ((ms: number) =>
      new Promise((wake) => {
        setTimeout(wake, ms);
      }));
  const response = await fetch(`${args.webUrl}/login/device/code`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ client_id: args.clientId }),
  });
  const device = (await response.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    interval?: number;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !device.device_code || !device.user_code) {
    throw new AccountTokenError(
      device.error ?? `http_${response.status}`,
      device.error_description ??
        "GitHub refused the device flow; turn on Enable Device Flow in the App's settings",
    );
  }
  args.show(
    device.user_code,
    device.verification_uri ?? `${args.webUrl}/login/device`,
  );

  let interval = (device.interval ?? 5) * 1000;
  const deadline = now() + (device.expires_in ?? 900) * 1000;
  while (now() < deadline) {
    await sleep(interval);
    const token = await requestToken(args.webUrl, {
      client_id: args.clientId,
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (token.error === "authorization_pending") continue;
    if (token.error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (token.error) {
      throw new AccountTokenError(
        token.error,
        token.error_description ?? token.error,
      );
    }
    const user = await fetch(`${args.apiUrl}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `token ${token.access_token ?? ""}`,
      },
    });
    const { login } = (await user.json()) as { login?: string };
    if (!user.ok || !login) {
      throw new AccountTokenError(
        `http_${user.status}`,
        "could not read who signed in",
      );
    }
    return secretFrom(
      { login, clientId: args.clientId, clientSecret: args.clientSecret },
      token,
      now(),
    );
  }
  throw new AccountTokenError(
    "expired_token",
    "the code expired; run it again",
  );
};
