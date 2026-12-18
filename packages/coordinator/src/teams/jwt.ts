import { createPublicKey, createVerify, type JsonWebKey } from "node:crypto";
import { readKeyDocument } from "../key-document";

/** Where the Bot Framework publishes its OpenID metadata (public cloud). */
export const BOT_FRAMEWORK_OPENID =
  "https://login.botframework.com/v1/.well-known/openidconfiguration";
const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";
/** Seconds of clock difference tolerated on `exp` and `nbf`. */
const CLOCK_SKEW_SECONDS = 300;
const KEYS_TTL_MS = 24 * 60 * 60 * 1000;
/** The least time between refetches caused by an unknown key id. */
const REFETCH_MIN_MS = 60 * 1000;
/** Longest an OpenID or JWKS fetch may take. */
const FETCH_TIMEOUT_MS = 10_000;

/** Raised when a request's token isn't one the Bot Framework issued for this bot. */
export class TeamsTokenRejected extends Error {}

export interface TeamsVerifierOptions {
  /** The Bot App ID: the only audience a token may carry. */
  readonly appId: string;
  readonly metadataUrl?: string;
  readonly issuer?: string;
  /** The channel a signing key must be endorsed for. */
  readonly channel?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface Jwk extends JsonWebKey {
  kid?: string;
  endorsements?: Array<string>;
}

const decode = (part: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(
    Buffer.from(part, "base64url").toString("utf8"),
  );
  if (!value || typeof value !== "object") throw new Error("not an object");
  return value as Record<string, unknown>;
};

/**
 * Verifies the bearer token the Bot Framework sends with every activity:
 * RS256 signature against the keys in its OpenID metadata (cached, and
 * refetched once when a token names an unknown key id), `iss`, `aud` equal
 * to the Bot App ID, `exp`/`nbf`, `tid` equal to the activity's tenant, `serviceurl` equal to the
 * activity's serviceUrl, and a signing key endorsed for the channel.
 */
export class TeamsTokenVerifier {
  /** The tail-slash-insensitive form a serviceUrl is compared in. */
  private static sameUrl(a: unknown, b: string | undefined) {
    return (
      typeof a === "string" &&
      !!b &&
      a.replace(/\/+$/, "").toLowerCase() ===
        b.replace(/\/+$/, "").toLowerCase()
    );
  }

  private keys = new Map<string, Jwk>();
  private fetchedAt = 0;
  /** When a fetch was last tried, whether or not it worked. */
  private attemptedAt = 0;
  private inflight?: Promise<void>;

  public constructor(private readonly options: TeamsVerifierOptions) {
    if (!options.appId?.trim()) {
      throw new Error("TeamsTokenVerifier needs a non-empty Bot App ID");
    }
  }

  /** The keys must come from https on the metadata's own origin or a Bot Framework host. */
  private checkJwksUri(uri: string, metadataUrl: string) {
    const url = new URL(uri);
    const trusted =
      url.origin === new URL(metadataUrl).origin ||
      url.hostname === "botframework.com" ||
      url.hostname.endsWith(".botframework.com");
    if (url.protocol !== "https:" || !trusted) {
      throw new Error("jwks_uri isn't an https Bot Framework address");
    }
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private async refresh(): Promise<void> {
    const get = this.options.fetch ?? fetch;
    const init = () => ({
      redirect: "error" as const,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const metadataUrl = this.options.metadataUrl ?? BOT_FRAMEWORK_OPENID;
    const meta = await get(metadataUrl, init());
    if (!meta.ok) throw new Error(`OpenID metadata answered ${meta.status}`);
    const { jwks_uri } = (await readKeyDocument(meta)) as { jwks_uri?: string };
    if (!jwks_uri) throw new Error("OpenID metadata has no jwks_uri");
    this.checkJwksUri(jwks_uri, metadataUrl);
    const res = await get(jwks_uri, init());
    if (!res.ok) throw new Error(`JWKS answered ${res.status}`);
    const { keys } = (await readKeyDocument(res)) as { keys?: Array<Jwk> };
    this.keys = new Map(
      (keys ?? []).flatMap((k) => (k.kid ? [[k.kid, k] as const] : [])),
    );
    this.fetchedAt = this.now();
  }

  private async keyFor(kid: string): Promise<Jwk | undefined> {
    const stale = this.now() - this.fetchedAt > KEYS_TTL_MS;
    if ((stale || !this.keys.has(kid)) && this.canRefetch()) {
      this.attemptedAt = this.now();
      this.inflight ??= this.refresh().finally(() => {
        this.inflight = undefined;
      });
      try {
        await this.inflight;
      } catch (error) {
        // Past the TTL the old keys are still the best we have; serve them
        // until a retry works. With none cached, there's nothing to serve.
        if (!this.keys.size) throw error;
      }
    } else if (this.inflight) {
      await this.inflight.catch(() => undefined);
    }
    return this.keys.get(kid);
  }

  /** Failed attempts count: metadata being down mustn't be fetched per request. */
  private canRefetch() {
    return !this.attemptedAt || this.now() - this.attemptedAt >= REFETCH_MIN_MS;
  }

  /** Resolves when the token is valid for this tenant; throws `TeamsTokenRejected` otherwise. */
  public async verify(
    token: string | undefined,
    tenantId: string | undefined,
    serviceUrl: string | undefined,
  ): Promise<Record<string, unknown>> {
    const reject = (why: string) => new TeamsTokenRejected(why);
    const parts = token?.split(".") ?? [];
    if (parts.length !== 3) throw reject("no token");
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = decode(parts[0]);
      claims = decode(parts[1]);
    } catch {
      throw reject("malformed token");
    }
    if (header.alg !== "RS256" || typeof header.kid !== "string") {
      throw reject("unsupported token algorithm");
    }
    let jwk: Jwk | undefined;
    try {
      jwk = await this.keyFor(header.kid);
    } catch {
      throw reject("signing keys unavailable");
    }
    if (!jwk) throw reject("unknown signing key");
    if (!jwk.endorsements?.includes(this.options.channel ?? "msteams")) {
      throw reject("signing key isn't endorsed for this channel");
    }
    let valid: boolean;
    try {
      if (jwk.kty !== "RSA") throw new Error("not an RSA key");
      valid = createVerify("RSA-SHA256")
        .update(`${parts[0]}.${parts[1]}`)
        .verify(
          createPublicKey({ key: jwk, format: "jwk" }),
          Buffer.from(parts[2], "base64url"),
        );
    } catch {
      throw reject("unusable signing key");
    }
    if (!valid) throw reject("bad signature");
    if (claims.iss !== (this.options.issuer ?? BOT_FRAMEWORK_ISSUER)) {
      throw reject("wrong issuer");
    }
    const aud = claims.aud;
    if (aud !== this.options.appId) throw reject("wrong audience");
    const nowSeconds = this.now() / 1000;
    if (
      typeof claims.exp !== "number" ||
      claims.exp + CLOCK_SKEW_SECONDS < nowSeconds
    ) {
      throw reject("token expired");
    }
    if (
      typeof claims.nbf !== "number" ||
      claims.nbf - CLOCK_SKEW_SECONDS > nowSeconds
    ) {
      throw reject("token not yet valid");
    }
    if (
      !tenantId ||
      typeof claims.tid !== "string" ||
      claims.tid.toLowerCase() !== tenantId.toLowerCase()
    ) {
      throw reject("token tenant doesn't match the activity");
    }
    if (!TeamsTokenVerifier.sameUrl(claims.serviceurl, serviceUrl)) {
      throw reject("token serviceUrl doesn't match the activity");
    }
    return claims;
  }
}
