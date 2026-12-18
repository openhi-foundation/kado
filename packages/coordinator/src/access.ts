import { randomInt } from "node:crypto";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  JOIN_STATUSES,
  ModelSize,
  Versions,
  type ApproveJoinBody,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type JoinRequestBody,
  type JoinRequestView,
  type JoinResult,
  type PoolChoice,
} from "@kado/protocol";
import { z } from "zod";
import type { Coordinator } from "./coordinator";
import { CoordinatorError, isConditionalFailure } from "./errors";
import {
  ExchangeVerifier,
  exchangeConfigured,
  isExchangeToken,
} from "./exchange";
import type { GitHubApp } from "./github/app";
import { GitHubError } from "./github/app";
import {
  newId,
  newSecret,
  readState,
  safeEqual,
  sha256,
  signState,
} from "./ids";
import { itemsOfType, key, storedRecord, storedRecords } from "./table";

/** A sign-in from the CLI waits this long for the person to finish it. */
export const DEVICE_LOGIN_TTL_MS = 15 * 60_000;
/** How often the CLI may poll a sign-in. */
export const DEVICE_POLL_SECONDS = 5;
/** A CLI session lasts this long; signing in again starts a new one. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

/** Letters that can't be mistaken for each other or spell much. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

const DEVICE_CODE_PREFIX = "kdc_";
const SESSION_PREFIX = "kus_";

/** `BDWKQTRM`, shown as `BDWK-QTRM`. */
export const newUserCode = (): string =>
  Array.from(
    { length: 8 },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join("");

export const formatUserCode = (code: string) =>
  `${code.slice(0, 4)}-${code.slice(4)}`;

/** What someone typed or followed, as stored: upper case, no dash or spaces. */
export const normalizeUserCode = (value: string | undefined) => {
  const code = (value ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  return code.length === 8 && [...code].every((c) => CODE_ALPHABET.includes(c))
    ? code
    : undefined;
};

/** Someone's standing in an organization (or their own personal account). */
export type OrgRole = "admin" | "member" | "none";

export type OrgRoleCheck = (owner: string, login: string) => Promise<OrgRole>;

/**
 * Whether a login is an admin or member of an owner, as the Kado App sees
 * it: a personal account's owner is its admin; an organization's role is
 * its membership's, when active.
 */
export const orgRoleCheck =
  (app: GitHubApp): OrgRoleCheck =>
  async (owner, login) => {
    if (owner.toLowerCase() === login.toLowerCase()) return "admin";
    let installationId: number;
    try {
      installationId = await app.installationFor(owner);
    } catch {
      return "none";
    }
    try {
      const membership = await app.request<{ role?: string; state?: string }>(
        installationId,
        "GET",
        `/orgs/${encodeURIComponent(owner)}/memberships/${encodeURIComponent(login)}`,
      );
      if (membership.state !== "active") return "none";
      return membership.role === "admin" ? "admin" : "member";
    } catch (error) {
      if (error instanceof GitHubError && [403, 404].includes(error.status)) {
        return "none";
      }
      throw error;
    }
  };

/** Whether the Kado App is installed on an owner. */
export const orgInstalledCheck =
  (app: GitHubApp) =>
  async (owner: string): Promise<boolean> => {
    try {
      await app.installationFor(owner);
      return true;
    } catch {
      return false;
    }
  };

/** The GitHub OAuth sign-in a browser goes through. */
export interface BrowserSignIn {
  url(state: string): string;
  login(code: string): Promise<string>;
}

export interface CliAccessOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly coordinator: Coordinator;
  /** GitHub sign-in; without it, CLI sign-in says it isn't set up. */
  readonly signIn?: BrowserSignIn;
  /** Signs the sign-in's OAuth state; any server-side secret. */
  readonly stateKey: string;
  readonly role: OrgRoleCheck;
  /** Whether the Kado App is installed on an owner; without it, no GitHub-only org counts as served. */
  readonly installed?: (owner: string) => Promise<boolean>;
  /** Accepts OpenHI Gateway exchange JWTs as bearer tokens; off unless given or `KADO_OPENHI_JWKS_URL` is set. */
  readonly exchange?: ExchangeVerifier;
  /** Tells an organization's people a request is waiting, where it can. */
  readonly notify?: (owner: string, text: string) => Promise<void>;
  readonly now?: () => Date;
}

interface DeviceLoginItem {
  readonly code: string;
  readonly secretHash: string;
  readonly machineName?: string;
  readonly status: "pending" | "approved";
  readonly login?: string;
  readonly expiresAt: string;
}

interface SessionItem {
  readonly sessionId: string;
  readonly login: string;
  readonly tokenHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly machineName?: string;
}

export interface Session {
  readonly sessionId: string;
  readonly login: string;
}

/**
 * A join request as stored: what the view shows, and the computer's
 * versions. Rows from before sizes and local were asked lack them.
 */
const JoinItem = z.object({
  requestId: z.string(),
  login: z.string(),
  pool: z.string(),
  owners: z.array(z.string()),
  sizes: z.array(ModelSize).optional(),
  local: z.boolean().optional(),
  localModel: z.string().optional(),
  machineName: z.string(),
  platform: z.string(),
  versions: Versions,
  status: z.enum(JOIN_STATUSES),
  createdAt: z.string(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  workerId: z.string().optional(),
});
type JoinItem = z.infer<typeof JoinItem>;

const readJoin = storedRecord(JoinItem, "join request");
const readJoins = storedRecords(JoinItem, "join request");

const html = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const page = (status: number, title: string, body: string) => ({
  status,
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}code{font-size:1.4em;letter-spacing:.1em}a.button,button{display:inline-block;background:#222;color:#fff;padding:.6em 1.2em;border-radius:6px;text-decoration:none;border:0;font:inherit;cursor:pointer}input{font:inherit;padding:.5em;letter-spacing:.1em;text-transform:uppercase}</style></head><body><h1>${html(title)}</h1>${body}</body></html>`,
});

/**
 * People at the command line: signing in with GitHub, and putting their
 * computers in a pool. An admin of a pool's organizations enrolls a
 * computer at once; anyone else's request waits for such an admin (or an
 * operator) to approve it, and the computer starts once it is.
 */
export class CliAccess {
  private readonly now: () => Date;
  private exchange: ExchangeVerifier | undefined;

  public constructor(private readonly options: CliAccessOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /* -------------------------------------------------------------------- */
  /* Signing in                                                           */
  /* -------------------------------------------------------------------- */

  /** Start a sign-in; `baseUrl` is where people reach this installation. */
  public async startDevice(
    baseUrl: string,
    machineName?: string,
  ): Promise<DeviceStartResponse> {
    if (!this.options.signIn) {
      throw new CoordinatorError(
        "not_found",
        "signing in from the CLI needs the Kado App's OAuth client; ask the operator to run kado github connect-oauth",
      );
    }
    const code = newUserCode();
    const secret = newSecret();
    const expires = new Date(this.now().getTime() + DEVICE_LOGIN_TTL_MS);
    try {
      await this.options.client.send(
        new PutCommand({
          TableName: this.options.tableName,
          Item: {
            ...key.deviceLogin(code),
            type: "device_login",
            code,
            secretHash: sha256(secret),
            ...(machineName ? { machineName } : {}),
            status: "pending",
            expiresAt: expires.toISOString(),
            expiresAtEpoch: Math.floor(expires.getTime() / 1000) + 3_600,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("conflict", "try again");
      }
      throw error;
    }
    const base = baseUrl.replace(/\/+$/, "");
    return {
      deviceCode: `${DEVICE_CODE_PREFIX}${code}.${secret}`,
      userCode: formatUserCode(code),
      verificationUri: `${base}/v1/auth/device`,
      verificationUriComplete: `${base}/v1/auth/device?code=${formatUserCode(code)}`,
      expiresIn: DEVICE_LOGIN_TTL_MS / 1000,
      interval: DEVICE_POLL_SECONDS,
    };
  }

  /**
   * The page a sign-in link opens: the code to check against the terminal,
   * and the way on to GitHub. Without a code, a form to type one.
   */
  public async devicePage(query: Record<string, string | undefined>) {
    const code = normalizeUserCode(query.code);
    const form = (note: string) =>
      page(
        200,
        "Sign in to Kado",
        `${note}<form method="get"><p><label>Code from your terminal<br><input name="code" autocomplete="off" maxlength="9" placeholder="XXXX-XXXX"></label></p><p><button>Continue</button></p></form>`,
      );
    if (!code) {
      return form(
        query.code ? "<p>That doesn't look like a sign-in code.</p>" : "",
      );
    }
    const login = await this.getDeviceLogin(code);
    if (!login || login.status !== "pending") {
      return form(
        "<p>That code has expired or was already used. Run <code>kado login</code> again.</p>",
      );
    }
    const state = signState(
      this.options.stateKey,
      { kind: "cli", code },
      Date.parse(login.expiresAt),
    );
    const machine = login.machineName
      ? ` on <strong>${html(login.machineName)}</strong>`
      : "";
    return page(
      200,
      "Sign in to Kado",
      `<p>You're signing in to the Kado command line${machine}.</p><p>Check that your terminal shows this code:</p><p><code>${formatUserCode(code)}</code></p><p>If it doesn't, close this page.</p><p><a class="button" href="${html(this.options.signIn!.url(state))}">Continue with GitHub</a></p>`,
    );
  }

  /** Whether an OAuth callback's state is one of this class's sign-ins. */
  public owns(state: string | undefined): boolean {
    const payload = readState(
      this.options.stateKey,
      state,
      this.now().getTime(),
    );
    return payload?.kind === "cli";
  }

  /** GitHub sent someone back: record who signed in for the waiting CLI. */
  public async complete(query: Record<string, string | undefined>) {
    const payload = readState(
      this.options.stateKey,
      query.state,
      this.now().getTime(),
    );
    const code = payload?.kind === "cli" ? payload.code : undefined;
    if (!code) {
      return page(400, "Sign-in expired", "<p>Run kado login again.</p>");
    }
    if (!query.code) {
      return page(400, "Sign-in canceled", "<p>Nothing was signed in.</p>");
    }
    const login = await this.options.signIn!.login(query.code);
    try {
      await this.options.client.send(
        new UpdateCommand({
          TableName: this.options.tableName,
          Key: key.deviceLogin(code),
          UpdateExpression: "SET #status = :approved, login = :login",
          ConditionExpression:
            "attribute_exists(pk) AND #status = :pending AND expiresAt > :now",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":approved": "approved",
            ":pending": "pending",
            ":login": login,
            ":now": this.now().toISOString(),
          },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        return page(
          400,
          "Sign-in expired",
          "<p>That sign-in expired or was already used. Run <code>kado login</code> again.</p>",
        );
      }
      throw error;
    }
    return page(
      200,
      `Signed in as ${login}`,
      "<p>You can close this tab and go back to your terminal.</p>",
    );
  }

  /** The CLI's poll: pending until the person finishes, then a session once. */
  public async pollDevice(deviceCode: string): Promise<DeviceTokenResponse> {
    const parsed = this.parseDeviceCode(deviceCode);
    const login = parsed ? await this.getDeviceLogin(parsed.code) : undefined;
    if (
      !parsed ||
      !login ||
      !safeEqual(login.secretHash, sha256(parsed.secret))
    ) {
      throw new CoordinatorError("unauthorized", "unknown sign-in");
    }
    if (login.expiresAt <= this.now().toISOString()) {
      throw new CoordinatorError(
        "bad_request",
        "the sign-in expired; run kado login again",
      );
    }
    if (login.status !== "approved" || !login.login) {
      return { status: "pending" };
    }
    // Only one poll gets the session.
    try {
      await this.options.client.send(
        new DeleteCommand({
          TableName: this.options.tableName,
          Key: key.deviceLogin(parsed.code),
          ConditionExpression: "#status = :approved",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":approved": "approved" },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError("unauthorized", "unknown sign-in");
      }
      throw error;
    }
    const session = await this.createSession(login.login, login.machineName);
    return { status: "approved", ...session, login: login.login };
  }

  public async authenticate(token: string): Promise<Session> {
    if (isExchangeToken(token)) {
      // Fail closed: without an injected verifier or an explicit
      // `KADO_OPENHI_JWKS_URL`, never trust (or call out to) a Gateway.
      if (!this.options.exchange && !exchangeConfigured()) {
        throw new CoordinatorError(
          "unauthorized",
          "OpenHI sign-in is not enabled on this installation",
        );
      }
      const identity = await (
        this.options.exchange ?? (this.exchange ??= new ExchangeVerifier())
      ).verify(token);
      // Namespaced, so an OpenHI subject can't pass for a GitHub login.
      return {
        sessionId: `exchange:${identity.sub}`,
        login: `openhi:${identity.sub}`,
      };
    }
    const parsed = this.parseSession(token);
    if (!parsed) throw new CoordinatorError("unauthorized", "invalid session");
    const { Item } = await this.options.client.send(
      new GetCommand({
        TableName: this.options.tableName,
        Key: key.session(parsed.id),
      }),
    );
    const session = Item as SessionItem | undefined;
    if (!session || !safeEqual(session.tokenHash, sha256(parsed.secret))) {
      throw new CoordinatorError("unauthorized", "invalid session");
    }
    if (session.expiresAt <= this.now().toISOString()) {
      throw new CoordinatorError(
        "unauthorized",
        "the session expired; run kado login",
      );
    }
    return { sessionId: session.sessionId, login: session.login };
  }

  public async signOut(session: Session): Promise<void> {
    await this.options.client.send(
      new DeleteCommand({
        TableName: this.options.tableName,
        Key: key.session(session.sessionId),
      }),
    );
  }

  /* -------------------------------------------------------------------- */
  /* Joining a pool                                                       */
  /* -------------------------------------------------------------------- */

  /** Whether the Kado App is installed on an owner, so Kado serves it. */
  public installed(owner: string): Promise<boolean> {
    return this.options.installed?.(owner) ?? Promise.resolve(false);
  }

  /** A person's standing in an organization. */
  public roleOf(owner: string, login: string): Promise<OrgRole> {
    return this.options.role(owner, login);
  }

  /** Pools whose organizations this person belongs to, and where they're admin. */
  public async pools(login: string): Promise<Array<PoolChoice>> {
    const choices: Array<PoolChoice> = [];
    for (const [pool, owners] of await this.poolOwners()) {
      const roles = await Promise.all(
        owners.map((owner) => this.options.role(owner, login)),
      );
      if (roles.every((r) => r === "none")) continue;
      choices.push({
        pool,
        owners,
        admin: roles.every((r) => r === "admin"),
      });
    }
    return choices;
  }

  /** Put a computer in a pool: at once for an admin, or as a request. */
  public async join(login: string, body: JoinRequestBody): Promise<JoinResult> {
    const choice = (await this.pools(login)).find((c) => c.pool === body.pool);
    if (!choice) {
      throw new CoordinatorError(
        "not_found",
        `no pool ${body.pool} for ${login}: it must take work for an organization you belong to`,
      );
    }
    if (choice.admin) {
      const enrolled = await this.options.coordinator.enrollMember(
        body,
        { pool: body.pool, sizes: body.sizes, local: body.local },
        login,
      );
      return {
        status: "enrolled",
        ...enrolled,
        pool: body.pool,
        sizes: body.sizes,
        local: body.local,
      };
    }
    const requestId = newId("jrq");
    const item: JoinItem = {
      requestId,
      login,
      pool: body.pool,
      owners: [...choice.owners],
      sizes: body.sizes,
      local: body.local,
      ...(body.localModel ? { localModel: body.localModel } : {}),
      machineName: body.machineName,
      platform: body.platform,
      versions: body.versions,
      status: "pending",
      createdAt: this.now().toISOString(),
    };
    await this.options.client.send(
      new PutCommand({
        TableName: this.options.tableName,
        Item: { ...key.joinRequest(requestId), type: "join_request", ...item },
      }),
    );
    for (const owner of choice.owners) {
      await this.options
        .notify?.(
          owner,
          `*${login}* asked to add their computer *${body.machineName}* to Kado's *${body.pool}* pool, for ${describeJoin(body)}. An admin of ${owner} can approve it with \`kado worker approve ${requestId}\`.`,
        )
        .catch(() => undefined);
    }
    return { status: "pending", requestId };
  }

  /**
   * The requester's poll: pending, denied, or, once approved, the
   * computer's credentials, handed over once.
   */
  public async requestStatus(
    login: string,
    requestId: string,
  ): Promise<JoinResult> {
    const request = await this.getJoin(requestId);
    if (!request || request.login.toLowerCase() !== login.toLowerCase()) {
      throw new CoordinatorError("not_found", `no request ${requestId}`);
    }
    if (request.status === "pending") return { status: "pending", requestId };
    if (request.status === "denied") return { status: "denied", requestId };
    if (request.status === "enrolled") {
      throw new CoordinatorError(
        "conflict",
        `request ${requestId} already enrolled ${request.workerId ?? "a computer"}`,
      );
    }
    // Approved: take it, so a second poll can't enroll a second computer.
    await this.transition(requestId, "approved", "enrolled", {});
    try {
      const enrolled = await this.options.coordinator.enrollMember(
        request,
        {
          pool: request.pool,
          sizes: sizesOf(request),
          local: request.local !== false,
        },
        request.decidedBy ?? login,
      );
      await this.options.client.send(
        new UpdateCommand({
          TableName: this.options.tableName,
          Key: key.joinRequest(requestId),
          UpdateExpression: "SET workerId = :w",
          ExpressionAttributeValues: { ":w": enrolled.workerId },
        }),
      );
      return {
        status: "enrolled",
        ...enrolled,
        pool: request.pool,
        sizes: sizesOf(request),
        local: request.local !== false,
      };
    } catch (error) {
      await this.transition(requestId, "enrolled", "approved", {}).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /** Requests waiting on this person, or every one for an operator. */
  public async pending(login?: string): Promise<Array<JoinRequestView>> {
    const waiting = (await this.listJoins()).filter(
      (r) => r.status === "pending",
    );
    if (login === undefined) return waiting.map(view);
    const mine: Array<JoinRequestView> = [];
    for (const request of waiting) {
      if (await this.isAdminOfPool(request.pool, login)) {
        mine.push(view(request));
      }
    }
    return mine;
  }

  /**
   * Approve or deny a request, as an admin of every organization the pool
   * takes work for (checked again now), or as an operator (no login).
   */
  public async decide(
    requestId: string,
    approve: boolean,
    login?: string,
    change: ApproveJoinBody = {},
  ): Promise<JoinRequestView> {
    const request = await this.getJoin(requestId);
    if (!request) {
      throw new CoordinatorError("not_found", `no request ${requestId}`);
    }
    if (
      login !== undefined &&
      !(await this.isAdminOfPool(request.pool, login))
    ) {
      throw new CoordinatorError(
        "forbidden",
        `only an admin of ${request.owners.join(", ")} can decide this`,
      );
    }
    const decidedBy = login ?? "operator";
    await this.transition(
      requestId,
      "pending",
      approve ? "approved" : "denied",
      {
        decidedBy,
        decidedAt: this.now().toISOString(),
        // An approver may narrow what the computer takes.
        ...(approve && change.sizes
          ? { sizes: [...new Set(change.sizes)] }
          : {}),
        ...(approve && change.local !== undefined
          ? { local: change.local }
          : {}),
      },
    );
    return view((await this.getJoin(requestId))!);
  }

  /* -------------------------------------------------------------------- */

  private async isAdminOfPool(pool: string, login: string) {
    const owners = (await this.poolOwners()).get(pool) ?? [];
    if (owners.length === 0) return false;
    const roles = await Promise.all(
      owners.map((owner) => this.options.role(owner, login)),
    );
    return roles.every((r) => r === "admin");
  }

  /** Each active pool and the owners whose work it takes. */
  private async poolOwners(): Promise<Map<string, Array<string>>> {
    const c = this.options.coordinator;
    const active = new Set(
      (await c.pools.list())
        .filter((p) => p.status === "active")
        .map((p) => p.poolId),
    );
    const found = new Map<string, Array<string>>();
    for (const owner of await c.pools.listOwners()) {
      for (const pool of new Set([
        owner.poolId,
        ...Object.values(owner.sizes ?? {}),
      ])) {
        if (!pool || !active.has(pool)) continue;
        found.set(pool, [...(found.get(pool) ?? []), owner.owner]);
      }
    }
    return found;
  }

  private async transition(
    requestId: string,
    from: string,
    to: string,
    extra: Record<string, unknown>,
  ) {
    const names = Object.keys(extra);
    try {
      await this.options.client.send(
        new UpdateCommand({
          TableName: this.options.tableName,
          Key: key.joinRequest(requestId),
          UpdateExpression: `SET #status = :to${names.map((_n, i) => `, #x${i} = :x${i}`).join("")}`,
          ConditionExpression: "#status = :from",
          ExpressionAttributeNames: {
            "#status": "status",
            ...Object.fromEntries(names.map((n, i) => [`#x${i}`, n])),
          },
          ExpressionAttributeValues: {
            ":to": to,
            ":from": from,
            ...Object.fromEntries(names.map((n, i) => [`:x${i}`, extra[n]])),
          },
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        throw new CoordinatorError(
          "conflict",
          `request ${requestId} is no longer ${from}`,
        );
      }
      throw error;
    }
  }

  private async getJoin(requestId: string): Promise<JoinItem | undefined> {
    const { Item } = await this.options.client.send(
      new GetCommand({
        TableName: this.options.tableName,
        Key: key.joinRequest(requestId),
      }),
    );
    return Item ? readJoin(Item) : undefined;
  }

  private async listJoins(): Promise<Array<JoinItem>> {
    const items = readJoins(
      await itemsOfType(
        this.options.client,
        this.options.tableName,
        "join_request",
      ),
    );
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private async getDeviceLogin(
    code: string,
  ): Promise<DeviceLoginItem | undefined> {
    const { Item } = await this.options.client.send(
      new GetCommand({
        TableName: this.options.tableName,
        Key: key.deviceLogin(code),
      }),
    );
    return Item as DeviceLoginItem | undefined;
  }

  private async createSession(login: string, machineName?: string) {
    const sessionId = newId("ses");
    const secret = newSecret();
    const now = this.now();
    const expires = new Date(now.getTime() + SESSION_TTL_MS);
    const item: SessionItem = {
      sessionId,
      login,
      tokenHash: sha256(secret),
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      ...(machineName ? { machineName } : {}),
    };
    await this.options.client.send(
      new PutCommand({
        TableName: this.options.tableName,
        Item: {
          ...key.session(sessionId),
          type: "session",
          ...item,
          expiresAtEpoch: Math.floor(expires.getTime() / 1000) + 86_400,
        },
      }),
    );
    return {
      token: `${SESSION_PREFIX}${sessionId}.${secret}`,
      expiresAt: item.expiresAt,
    };
  }

  private parseDeviceCode(value: string) {
    if (!value.startsWith(DEVICE_CODE_PREFIX)) return undefined;
    const [code, secret] = value.slice(DEVICE_CODE_PREFIX.length).split(".");
    return normalizeUserCode(code) && secret ? { code, secret } : undefined;
  }

  private parseSession(value: string) {
    if (!value.startsWith(SESSION_PREFIX)) return undefined;
    const [id, secret] = value.slice(SESSION_PREFIX.length).split(".");
    return id && secret ? { id, secret } : undefined;
  }
}

/** A request's sizes; small when it has none. */
const sizesOf = (item: Pick<JoinItem, "sizes">): Array<ModelSize> =>
  item.sizes?.length ? [...item.sizes] : ["small"];

/** What a join asks for, as an approver reads it. */
export const describeJoin = (
  join: Pick<JoinRequestBody, "sizes" | "local" | "localModel">,
): string =>
  `${join.sizes.join(", ")} work, ${join.local ? `on its local model${join.localModel ? ` ${join.localModel}` : ""} where a role allows it` : "no local model"}`;

const view = (item: JoinItem): JoinRequestView => ({
  requestId: item.requestId,
  login: item.login,
  pool: item.pool,
  owners: item.owners,
  sizes: sizesOf(item),
  local: item.local !== false,
  ...(item.localModel ? { localModel: item.localModel } : {}),
  machineName: item.machineName,
  platform: item.platform,
  status: item.status,
  createdAt: item.createdAt,
  ...(item.decidedBy ? { decidedBy: item.decidedBy } : {}),
  ...(item.decidedAt ? { decidedAt: item.decidedAt } : {}),
  ...(item.workerId ? { workerId: item.workerId } : {}),
});
