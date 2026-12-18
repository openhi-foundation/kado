import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ModelSize,
  type AuthConfig,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type JoinResult,
} from "@kado/protocol";
import { kadoHome, WorkerConfig } from "@kado/worker";
import { z } from "zod";
import {
  type StoredSession,
  readJson,
  dropProfile,
  nameForSignIn,
  pickProfile,
  readProfiles,
  saveProfile,
  writePrivate,
} from "./profiles";

export { readJson, type StoredSession, writePrivate } from "./profiles";

/** The session of the profile this run uses (see `pickProfile`), if any. */
export const readSession = async (home = kadoHome()) =>
  pickProfile(await readProfiles(home))?.session;

/** The session token is a credential: readable by its owner only. */
export const writeSession = async (
  session: StoredSession,
  home = kadoHome(),
  profile?: string,
) =>
  saveProfile(
    nameForSignIn(await readProfiles(home), session.url, profile),
    session,
    home,
  );

/** End this run's profile's session on this computer. */
export const removeSession = async (home = kadoHome()) => {
  const picked = pickProfile(await readProfiles(home));
  if (picked) await dropProfile(picked.name, home);
};

export class HttpError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One JSON call to the installation. */
export const callJson = async <T>(
  url: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; fetcher?: typeof fetch } = {},
): Promise<T> => {
  const target = new URL(path, url);
  if (target.origin !== new URL(url).origin) {
    throw new Error(`${path} would leave ${url}; not calling it`);
  }
  const response = await (options.fetcher ?? fetch)(target, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok) {
    throw new HttpError(
      response.status,
      z.string().catch("error").parse(json.error),
      z.string().catch(response.statusText).parse(json.message),
    );
  }
  return json as T;
};

/**
 * Sign in with GitHub, device style: show a code and a link, then poll
 * until the person finishes in any browser (this computer's or another,
 * so it works over SSH).
 */
export const signIn = async (args: {
  readonly url: string;
  readonly machineName?: string;
  /** The installation's own sign-in endpoints, when it said what they are. */
  readonly config?: AuthConfig;
  readonly show: (code: string, link: string) => void;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}): Promise<StoredSession> => {
  const sleep =
    args.sleep ??
    ((ms: number) =>
      new Promise((wake) => {
        setTimeout(wake, ms);
      }));
  const now = args.now ?? Date.now;
  const start = await callJson<DeviceStartResponse>(
    args.url,
    "POST",
    args.config?.signIn.deviceStart ?? "/v1/auth/device",
    {
      body: args.machineName ? { machineName: args.machineName } : {},
      fetcher: args.fetcher,
    },
  );
  args.show(start.userCode, start.verificationUriComplete);
  const deadline = now() + start.expiresIn * 1000;
  while (now() < deadline) {
    await sleep(start.interval * 1000);
    const polled = await callJson<DeviceTokenResponse>(
      args.url,
      "POST",
      args.config?.signIn.deviceToken ?? "/v1/auth/device/token",
      { body: { deviceCode: start.deviceCode }, fetcher: args.fetcher },
    );
    if (polled.status === "approved") {
      return {
        url: args.url,
        token: polled.token,
        login: polled.login,
        expiresAt: polled.expiresAt,
        ...(args.config ? { config: args.config } : {}),
      };
    }
  }
  throw new Error("the sign-in expired; run kado login again");
};

/** Calls as the person signed in on this computer. */
export class UserClient {
  public static async connect(home = kadoHome()): Promise<UserClient> {
    const session = await readSession(home);
    if (!session) throw new Error("not signed in; run kado login");
    return new UserClient(session);
  }

  public constructor(
    public readonly session: StoredSession,
    private readonly fetcher?: typeof fetch,
  ) {}

  public call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return callJson<T>(this.session.url, method, path, {
      token: this.session.token,
      body,
      fetcher: this.fetcher,
    });
  }
}

/**
 * A computer whose request to join a pool waits for an admin: its settings
 * are ready, it has no credentials yet. `kado worker start` waits on it.
 */
export const PendingJoin = z.object({
  requestId: z.string(),
  pool: z.string(),
  sizes: z.array(ModelSize).optional(),
  config: WorkerConfig.omit({ workerId: true, token: true }),
});
export type PendingJoin = z.infer<typeof PendingJoin>;

export const pendingJoinPath = (home = kadoHome()) => join(home, "join.json");

export const readPendingJoin = (home = kadoHome()) =>
  readJson(PendingJoin, pendingJoinPath(home));

export const writePendingJoin = (pending: PendingJoin, home = kadoHome()) =>
  writePrivate(pendingJoinPath(home), pending);

export const removePendingJoin = (home = kadoHome()) =>
  rm(pendingJoinPath(home), { force: true });

/**
 * Poll a join request until an admin decides it: the computer's
 * credentials once approved; an error if denied.
 */
export const waitForApproval = async (
  client: UserClient,
  requestId: string,
  options: {
    readonly sleep?: (ms: number) => Promise<void>;
    readonly intervalMs?: number;
    readonly onWait?: () => void;
  } = {},
): Promise<Extract<JoinResult, { status: "enrolled" }>> => {
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise((wake) => {
        setTimeout(wake, ms);
      }));
  for (;;) {
    const result = await client.call<JoinResult>(
      "GET",
      `/v1/me/join-requests/${encodeURIComponent(requestId)}`,
    );
    if (result.status === "enrolled") return result;
    if (result.status === "denied") {
      throw new Error(`request ${requestId} to join the pool was denied`);
    }
    options.onWait?.();
    await sleep(options.intervalMs ?? 30_000);
  }
};
