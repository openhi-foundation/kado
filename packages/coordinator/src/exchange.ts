import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { JsonValue } from "@kado/protocol";
import { z } from "zod";
import { CoordinatorError } from "./errors";
import { readKeyDocument } from "./key-document";

/** Where OpenHI Gateway publishes the keys that sign its exchange tokens. */
export const DEFAULT_OPENHI_JWKS_URL =
  "https://api.openhi.org/.well-known/jwks.json";

/** The `typ` header of a token the OpenHI Gateway's `/v1/auth/exchange` issues. */
export const EXCHANGE_TOKEN_TYPE = "openhi-exchange+jwt";
/** The `aud` claim of an exchange token meant for Kado. */
export const EXCHANGE_AUDIENCE = "kado";

/** The JWKS URL: `KADO_OPENHI_JWKS_URL` for dev and self-hosted, else the default. */
export const openHiJwksUrl = (env: NodeJS.ProcessEnv = process.env): string =>
  env.KADO_OPENHI_JWKS_URL?.trim() || DEFAULT_OPENHI_JWKS_URL;

/** Whether exchange auth is switched on: only when `KADO_OPENHI_JWKS_URL` is set. */
export const exchangeConfigured = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => Boolean(env.KADO_OPENHI_JWKS_URL?.trim());

/** The issuer to expect: `KADO_OPENHI_ISSUER`, else the origin of the JWKS URL. */
export const openHiIssuer = (
  env: NodeJS.ProcessEnv = process.env,
  jwksUrl: string = openHiJwksUrl(env),
): string => env.KADO_OPENHI_ISSUER?.trim() || new URL(jwksUrl).origin;

export interface ExchangeIdentity {
  /** The OpenHI user the token was issued to. */
  readonly sub: string;
  readonly deviceId?: string;
  readonly entitlements?: JsonValue;
}

export interface ExchangeVerifierOptions {
  readonly jwksUrl?: string;
  /** The `iss` claim to require; default `KADO_OPENHI_ISSUER` or the JWKS URL's origin. */
  readonly issuer?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  /** How long a fetched key set is used before it's fetched again. */
  readonly cacheMs?: number;
  /** Least time between fetches, so unknown `kid`s can't hammer the Gateway. */
  readonly minRefetchMs?: number;
  /** How long to wait for the Gateway's answer before giving up (default 5s). */
  readonly fetchTimeoutMs?: number;
}

interface Jwk extends JsonWebKey {
  kid?: string;
  use?: string;
}

/** A token's header, as far as it's read; each field is checked where it's used. */
const TokenHeader = z.object({
  typ: z.unknown().optional(),
  alg: z.unknown().optional(),
  kid: z.unknown().optional(),
});

/** A token's claims, as far as they're read; each is checked where it's used. */
const TokenClaims = z.object({
  aud: z.unknown().optional(),
  iss: z.unknown().optional(),
  sub: z.unknown().optional(),
  exp: z.unknown().optional(),
  nbf: z.unknown().optional(),
  device_id: z.unknown().optional(),
  entitlements: JsonValue.optional(),
});

const decode = <S extends z.ZodType>(schema: S, part: string): z.output<S> =>
  schema.parse(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));

/** Whether a bearer token is shaped like an exchange token (header `typ` only; not verified). */
export const isExchangeToken = (token: string): boolean => {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    return decode(TokenHeader, parts[0]).typ === EXCHANGE_TOKEN_TYPE;
  } catch {
    return false;
  }
};

const ALGORITHMS: Record<
  string,
  { hash: string; ec: boolean; kty: string } | undefined
> = {
  RS256: { hash: "sha256", ec: false, kty: "RSA" },
  ES256: { hash: "sha256", ec: true, kty: "EC" },
};

const unauthorized = (message: string) =>
  new CoordinatorError("unauthorized", message);

/** Verifies OpenHI Gateway exchange JWTs against its published JWKS. */
export class ExchangeVerifier {
  private keys: Array<Jwk> | undefined;
  private fetchedAt = 0;
  /** When the Gateway was last asked, whether or not it answered. */
  private attemptedAt: number | undefined;
  private loading: Promise<Array<Jwk>> | undefined;

  public constructor(private readonly options: ExchangeVerifierOptions = {}) {}

  private now() {
    return (this.options.now?.() ?? new Date()).getTime();
  }

  /** One fetch at a time: concurrent callers share the one in flight. */
  private load(): Promise<Array<Jwk>> {
    if (!this.loading) {
      this.attemptedAt = this.now();
      this.loading = this.fetchKeys().finally(() => {
        this.loading = undefined;
      });
    }
    return this.loading;
  }

  private async fetchKeys(): Promise<Array<Jwk>> {
    const url = this.options.jwksUrl ?? openHiJwksUrl();
    let body: { keys?: Array<Jwk> };
    try {
      const response = await (this.options.fetch ?? fetch)(url, {
        redirect: "error",
        signal: AbortSignal.timeout(this.options.fetchTimeoutMs ?? 5_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = (await readKeyDocument(response)) as { keys?: Array<Jwk> };
    } catch (error) {
      throw unauthorized(
        `could not fetch the OpenHI signing keys: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(body?.keys)) {
      throw unauthorized("could not read the OpenHI signing keys");
    }
    this.keys = body.keys;
    this.fetchedAt = this.now();
    return this.keys;
  }

  private async keyFor(kid: string | undefined): Promise<Jwk> {
    const cacheMs = this.options.cacheMs ?? 10 * 60_000;
    const minRefetchMs = this.options.minRefetchMs ?? 30_000;
    const find = (keys: Array<Jwk>) =>
      keys.find((k) => (kid ? k.kid === kid : keys.length === 1));
    if (this.keys && this.now() - this.fetchedAt < cacheMs) {
      const hit = find(this.keys);
      if (hit) return hit;
    }
    // Unknown kid (the keys may have rotated), stale cache, or no keys yet:
    // fetch, but never more often than minRefetchMs, failures included.
    if (
      this.loading === undefined &&
      this.attemptedAt !== undefined &&
      this.now() - this.attemptedAt < minRefetchMs
    ) {
      throw unauthorized(
        this.keys
          ? "unknown signing key"
          : "the OpenHI signing keys are unavailable",
      );
    }
    const key = find(await this.load());
    if (!key) throw unauthorized("unknown signing key");
    return key;
  }

  public async verify(token: string): Promise<ExchangeIdentity> {
    const parts = token.split(".");
    if (parts.length !== 3) throw unauthorized("invalid token");
    let header: z.infer<typeof TokenHeader>;
    let claims: z.infer<typeof TokenClaims>;
    try {
      header = decode(TokenHeader, parts[0]);
      claims = decode(TokenClaims, parts[1]);
    } catch {
      throw unauthorized("invalid token");
    }
    if (header?.typ !== EXCHANGE_TOKEN_TYPE) {
      throw unauthorized("wrong token type");
    }
    const algorithm =
      typeof header.alg === "string" && Object.hasOwn(ALGORITHMS, header.alg)
        ? ALGORITHMS[header.alg]
        : undefined;
    if (!algorithm) throw unauthorized("unsupported token algorithm");

    const jwk = await this.keyFor(
      typeof header.kid === "string" ? header.kid : undefined,
    );
    if (jwk.use !== undefined && jwk.use !== "sig") {
      throw unauthorized("signing key is not for signatures");
    }
    if (jwk.kty !== algorithm.kty || (algorithm.ec && jwk.crv !== "P-256")) {
      throw unauthorized("signing key does not match the token algorithm");
    }
    if (
      (jwk as { alg?: unknown }).alg !== undefined &&
      (jwk as { alg?: unknown }).alg !== header.alg
    ) {
      throw unauthorized("signing key does not match the token algorithm");
    }
    let valid = false;
    try {
      valid = verify(
        algorithm.hash,
        Buffer.from(`${parts[0]}.${parts[1]}`),
        {
          key: createPublicKey({ key: jwk, format: "jwk" }),
          ...(algorithm.ec ? { dsaEncoding: "ieee-p1363" as const } : {}),
        },
        Buffer.from(parts[2], "base64url"),
      );
    } catch {
      valid = false;
    }
    if (!valid) throw unauthorized("invalid token signature");

    const aud = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (!aud.includes(EXCHANGE_AUDIENCE)) {
      throw unauthorized("token is not for Kado");
    }
    const nowSeconds = this.now() / 1000;
    if (
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= nowSeconds
    ) {
      throw unauthorized("the token expired");
    }
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" ||
        !Number.isFinite(claims.nbf) ||
        claims.nbf > nowSeconds)
    ) {
      throw unauthorized("the token isn't valid yet");
    }
    const issuer =
      this.options.issuer ??
      openHiIssuer(process.env, this.options.jwksUrl ?? openHiJwksUrl());
    if (claims.iss !== issuer) throw unauthorized("wrong token issuer");
    if (typeof claims.sub !== "string" || !claims.sub) {
      throw unauthorized("invalid token");
    }
    return {
      sub: claims.sub,
      ...(typeof claims.device_id === "string"
        ? { deviceId: claims.device_id }
        : {}),
      ...(claims.entitlements !== undefined
        ? { entitlements: claims.entitlements }
        : {}),
    };
  }
}
