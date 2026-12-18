import { describe, expect, it } from "bun:test";
import {
  AccountTokenError,
  GitHubAccountToken,
  type AccountLock,
  type AccountSecret,
  type TokenResponse,
} from "../src";

const NOW = Date.parse("2026-10-27T20:00:00.000Z");

const secret = (expiresInMs: number): AccountSecret => ({
  login: "kado",
  clientId: "Iv1.client",
  clientSecret: "shh",
  accessToken: "ghu_old",
  accessTokenExpiresAt: new Date(NOW + expiresInMs).toISOString(),
  refreshToken: "ghr_old",
  refreshTokenExpiresAt: new Date(NOW + 180 * 86400_000).toISOString(),
});

/** An in-memory lock that waits like the coordinator's does. */
const memoryLock = (): AccountLock => {
  let held: string | undefined;
  let n = 0;
  return {
    acquireLock: async (_name, _ttl, waitMs = 0) => {
      const deadline = Date.now() + waitMs;
      while (held) {
        if (Date.now() >= deadline) return undefined;
        await new Promise((wake) => {
          setTimeout(wake, 5);
        });
      }
      held = `lck_${++n}`;
      return held;
    },
    releaseLock: async (_name, owner) => {
      if (held === owner) held = undefined;
    },
  };
};

const setup = (initial: AccountSecret | undefined) => {
  const store = { secret: initial, writes: 0 };
  const refreshes: Array<string> = [];
  let answer: () => TokenResponse = () => ({
    access_token: `ghu_new${refreshes.length}`,
    expires_in: 28800,
    refresh_token: `ghr_new${refreshes.length}`,
    refresh_token_expires_in: 15897600,
  });
  const logs: Array<Record<string, unknown>> = [];
  const token = new GitHubAccountToken(
    {
      read: async () => store.secret,
      write: async (s) => {
        store.writes++;
        store.secret = s;
      },
    },
    memoryLock(),
    async (s) => {
      refreshes.push(s.refreshToken);
      // Slow enough that a second caller is waiting on the lock meanwhile.
      await new Promise((wake) => {
        setTimeout(wake, 20);
      });
      return answer();
    },
    (line) => logs.push(line),
    () => NOW,
  );
  return {
    token,
    store,
    refreshes,
    logs,
    answer: (fn: () => TokenResponse) => (answer = fn),
  };
};

describe("the account's token", () => {
  it("is absent until connected", async () => {
    expect(await setup(undefined).token.token()).toBeUndefined();
  });

  it("uses a stored token while it is fresh", async () => {
    const { token, refreshes } = setup(secret(3600_000));
    expect(await token.token()).toBe("ghu_old");
    expect(refreshes).toEqual([]);
  });

  it("refreshes once for callers that arrive together, and stores the new pair", async () => {
    const { token, store, refreshes } = setup(secret(60_000));
    const [a, b] = await Promise.all([token.token(), token.token()]);
    expect(refreshes).toEqual(["ghr_old"]);
    expect(a).toBe("ghu_new1");
    expect(b).toBe("ghu_new1");
    expect(store.writes).toBe(1);
    expect(store.secret).toMatchObject({
      refreshToken: "ghr_new1",
      login: "kado",
      clientSecret: "shh",
    });
  });

  it("disconnects when GitHub refuses the refresh token, until signed in again", async () => {
    const { token, store, logs, answer } = setup(secret(-1));
    answer(() => {
      throw new AccountTokenError("bad_refresh_token", "expired");
    });
    expect(await token.token()).toBeUndefined();
    expect(store.secret?.disconnected).toContain("bad_refresh_token");
    expect(logs).toMatchObject([{ msg: "kado.github_account_disconnected" }]);
    expect(await token.token()).toBeUndefined();
  });

  it("throws on other failures, so the caller retries", async () => {
    const { token, answer } = setup(secret(-1));
    answer(() => {
      throw new AccountTokenError("http_502", "bad gateway");
    });
    await expect(token.token()).rejects.toThrow("http_502");
  });
});
