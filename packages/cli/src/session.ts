import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  DeviceStartResponse,
  DeviceTokenResponse,
  JoinResult,
} from "@kado/protocol";
import { kadoHome, type WorkerConfig } from "@kado/worker";

/** Who is signed in from this computer, and to which installation. */
export interface StoredSession {
  readonly url: string;
  readonly token: string;
  readonly login: string;
  readonly expiresAt: string;
}

export const sessionPath = (home = kadoHome()) => join(home, "session.json");

const writePrivate = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
};

const readJson = async <T>(path: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export const readSession = (home = kadoHome()) =>
  readJson<StoredSession>(sessionPath(home));

/** The session token is a credential: readable by its owner only. */
export const writeSession = async (
  session: StoredSession,
  home = kadoHome(),
) => {
  const path = sessionPath(home);
  await writePrivate(path, session);
  return path;
};

export const removeSession = (home = kadoHome()) =>
  rm(sessionPath(home), { force: true });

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
  const response = await (options.fetcher ?? fetch)(new URL(path, url), {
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
      String(json.error ?? "error"),
      String(json.message ?? response.statusText),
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
  readonly show: (code: string, link: string) => void;
  readonly fetcher?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}): Promise<StoredSession> => {
  const sleep =
    args.sleep ?? ((ms: number) => new Promise((wake) => setTimeout(wake, ms)));
  const now = args.now ?? Date.now;
  const start = await callJson<DeviceStartResponse>(
    args.url,
    "POST",
    "/v1/auth/device",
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
      "/v1/auth/device/token",
      { body: { deviceCode: start.deviceCode }, fetcher: args.fetcher },
    );
    if (polled.status === "approved") {
      return {
        url: args.url,
        token: polled.token,
        login: polled.login,
        expiresAt: polled.expiresAt,
      };
    }
  }
  throw new Error("the sign-in expired; run kado auth login again");
};

/** Calls as the person signed in on this computer. */
export class UserClient {
  public static async connect(home = kadoHome()): Promise<UserClient> {
    const session = await readSession(home);
    if (!session) throw new Error("not signed in; run kado auth login");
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
export interface PendingJoin {
  readonly requestId: string;
  readonly pool: string;
  readonly config: Omit<WorkerConfig, "workerId" | "token">;
}

export const pendingJoinPath = (home = kadoHome()) => join(home, "join.json");

export const readPendingJoin = (home = kadoHome()) =>
  readJson<PendingJoin>(pendingJoinPath(home));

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
    ((ms: number) => new Promise((wake) => setTimeout(wake, ms)));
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
