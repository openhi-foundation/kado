import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { checkModelRequest, type ModelApi } from "./model-request";

/** AWS credentials as the SDK's providers return them. */
export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/**
 * Where the proxy sends model calls, and the credentials it adds. Only the
 * worker holds these; the agent gets a URL on localhost.
 */
export interface ModelUpstreams {
  /** Claude through Bedrock, signed with the worker's own AWS credentials. */
  readonly bedrock?: {
    readonly region: string;
    readonly credentials: () => Promise<AwsCredentials>;
    /** Defaults to bedrock-runtime in the region. */
    readonly endpoint?: string;
  };
  /** Claude through Anthropic's API: an API key or a subscription token. */
  readonly anthropic?: {
    readonly apiKey?: string;
    readonly oauthToken?: string;
    readonly baseUrl?: string;
  };
  /** Codex through OpenAI's API. */
  readonly openai?: { readonly apiKey: string; readonly baseUrl?: string };
  /** OpenCode through OpenRouter's OpenAI-compatible API. */
  readonly openrouter?: { readonly apiKey: string; readonly baseUrl?: string };
  /**
   * A model server on the person's machine that wants a key (`--api-key-env`
   * on a laptop). Without a key the agent talks to the server directly.
   */
  readonly local?: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly api: "openai" | "anthropic";
  };
}

/** OpenRouter's API, OpenAI's shape under /api/v1. */
const OPENROUTER_BASE = "https://openrouter.ai/api";

const ANTHROPIC_ROUTES = [
  { method: "POST", path: /^\/v1\/messages$/ },
  { method: "POST", path: /^\/v1\/messages\/count_tokens$/ },
];
const OPENAI_ROUTES = [
  { method: "POST", path: /^\/v1\/responses$/ },
  { method: "POST", path: /^\/v1\/chat\/completions$/ },
  { method: "GET", path: /^\/v1\/models$/ },
];

/** The only requests the proxy forwards, per upstream: model calls. */
const ROUTES: Record<
  "bedrock" | "anthropic" | "openai" | "openrouter" | "local",
  ReadonlyArray<{ method: string; path: RegExp }>
> = {
  bedrock: [
    {
      method: "POST",
      path: /^\/model\/[^/]+\/(invoke|invoke-with-response-stream|converse|converse-stream|count-tokens)$/,
    },
  ],
  anthropic: ANTHROPIC_ROUTES,
  openai: OPENAI_ROUTES,
  openrouter: OPENAI_ROUTES,
  local: [...ANTHROPIC_ROUTES, ...OPENAI_ROUTES],
};

/** Request headers worth passing on; auth and hop-by-hop ones never are. */
const FORWARDED =
  /^(content-type|accept|anthropic-version|anthropic-beta|openai-beta|x-amzn-bedrock-[\w-]+|user-agent|x-stainless-[\w-]+)$/;

/** A placeholder some agents want in their key variable; never a credential. */
export const PROXY_PLACEHOLDER_KEY = "kado-model-proxy";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** One run's way to the model, valid until the run ends. */
export interface ModelGrant {
  /**
   * The local model server's base URL on the proxy, when the proxy holds
   * its key: the agent gets this and a placeholder key instead.
   */
  readonly localBaseUrl?: string;
  /** The environment that points this agent at the proxy. */
  env(agentId: string): Record<string, string>;
  close(): void;
}

/** OpenCode providers the proxy can carry, by OpenCode's provider name. */
const OPENCODE_PROVIDERS = {
  anthropic: "anthropic",
  openai: "openai",
  openrouter: "openrouter",
  "amazon-bedrock": "bedrock",
} as const;

/**
 * Why this proxy can't carry an agent's model calls, or undefined when it
 * can or the agent reaches no model through Kado (a local model, the fake
 * agent). Checked before a run starts, so a missing route fails the run
 * with its name instead of an agent failing to authenticate halfway.
 */
export const missingModelRoute = (
  serves: ReadonlyArray<string>,
  agentId: string,
  model: string | undefined,
): string | undefined => {
  const has = (name: string) => serves.includes(name);
  if (agentId === "claude" && !has("bedrock") && !has("anthropic")) {
    return "Claude Code has no route through Kado's model proxy: there's neither Bedrock nor an Anthropic key (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN).";
  }
  if (agentId === "codex" && !has("openai")) {
    return "Codex has no route through Kado's model proxy: there's no OPENAI_API_KEY.";
  }
  if (agentId === "opencode" && model) {
    const provider = model.split("/")[0];
    const upstream =
      OPENCODE_PROVIDERS[provider as keyof typeof OPENCODE_PROVIDERS];
    if (!upstream) {
      return `OpenCode's model ${model} uses the provider ${provider}, which Kado's model proxy doesn't carry. It carries anthropic, openai and openrouter, each with Kado's key for it, and amazon-bedrock, signed with the worker's AWS role.`;
    }
    if (!has(upstream)) {
      return `OpenCode's model ${model} goes through ${provider}, and Kado's model proxy has no key for it (${upstream === "openrouter" ? "OPENROUTER_API_KEY" : upstream === "openai" ? "OPENAI_API_KEY" : upstream === "bedrock" ? "AWS credentials with Bedrock" : "ANTHROPIC_API_KEY"}).`;
    }
  }
  return undefined;
};

/**
 * A small HTTP proxy on localhost that adds the model credentials, so the
 * agent never holds a key or AWS credentials. Each run gets its own token,
 * carried in the URL path (Claude Code sends no auth header to Bedrock when
 * told to skip it), and the token stops working when the run ends. Only
 * model calls are forwarded; anything else is refused.
 */
export class ModelProxy {
  private server?: Server;
  private readonly grants = new Map<
    string,
    { readonly label: string; readonly models?: ReadonlySet<string> }
  >();
  private readonly fetch: typeof fetch;
  private readonly proxy?: string;
  private readonly log: (
    message: string,
    data?: Record<string, unknown>,
  ) => void;

  public constructor(
    private readonly upstreams: ModelUpstreams,
    options: {
      fetch?: typeof fetch;
      log?: (message: string, data?: Record<string, unknown>) => void;
      /**
       * The egress proxy, with the pool's credentials: Anthropic's and
       * OpenAI's APIs go through it, named on each request rather than
       * left to the environment. Bedrock never does: it's reached through
       * the VPC's endpoint, which only takes this account's principals.
       */
      proxy?: string;
    } = {},
  ) {
    this.fetch = options.fetch ?? fetch;
    this.proxy = options.proxy;
    this.log = options.log ?? (() => undefined);
  }

  /** Which upstreams it has, for the worker's log; never their values. */
  public get serves(): Array<string> {
    return Object.entries(this.upstreams)
      .filter(([, value]) => Boolean(value))
      .map(([name]) => name);
  }

  public async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.log("model proxy error", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent) reply(res, 502, "the model proxy failed");
        else res.destroy();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Loopback only: nothing outside this machine reaches it.
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
  }

  public async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.grants.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  public get url(): string {
    const address = this.server?.address() as AddressInfo | null | undefined;
    if (!address) throw new Error("the model proxy isn't started");
    return `http://127.0.0.1:${address.port}`;
  }

  /**
   * A token for one run; `label` names it in the log, such as the attempt.
   * With `models`, only those model ids are forwarded: the run's own, its
   * fallback and the small model Claude Code uses for its housekeeping.
   * Without, the run's model isn't known here and any is.
   */
  public open(label: string, models?: ReadonlyArray<string>): ModelGrant {
    const token = randomBytes(24).toString("hex");
    const allowed = (models ?? []).map(modelKey).filter(Boolean);
    this.grants.set(token, {
      label,
      ...(allowed.length ? { models: new Set(allowed) } : {}),
    });
    const base = `${this.url}/${token}`;
    const local = this.upstreams.local;
    return {
      env: (agentId) => this.agentEnv(agentId, base),
      ...(local
        ? {
            localBaseUrl:
              local.api === "anthropic" ? `${base}/local` : `${base}/local/v1`,
          }
        : {}),
      close: () => {
        this.grants.delete(token);
      },
    };
  }

  /**
   * What points one agent at the proxy. Claude Code takes Bedrock's or
   * Anthropic's base URL; Codex takes OpenAI's. OpenCode gets its
   * providers' base URLs in its inline config, with placeholder keys.
   * Others get nothing: they reach no model through Kado's credentials.
   */
  private agentEnv(agentId: string, base: string): Record<string, string> {
    const { bedrock, anthropic, openai, openrouter } = this.upstreams;
    if (agentId === "opencode") {
      const provider: Record<string, unknown> = {};
      const options = (baseURL: string) => ({
        options: { baseURL, apiKey: PROXY_PLACEHOLDER_KEY },
      });
      if (anthropic) provider.anthropic = options(`${base}/anthropic/v1`);
      if (openai) provider.openai = options(`${base}/openai/v1`);
      if (openrouter) provider.openrouter = options(`${base}/openrouter/v1`);
      // The proxy signs Bedrock calls: the agent holds no AWS credentials.
      // OpenCode's Bedrock loader needs some credential, and without one it
      // walks the AWS chain (profile, keys, container, instance role). A
      // bearer key keeps it off the chain; the proxy re-signs, so the
      // placeholder never reaches AWS.
      if (bedrock) {
        provider["amazon-bedrock"] = {
          options: {
            baseURL: `${base}/bedrock`,
            apiKey: PROXY_PLACEHOLDER_KEY,
            region: bedrock.region,
          },
        };
      }
      return Object.keys(provider).length
        ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider }) }
        : {};
    }
    if (agentId === "claude" && bedrock) {
      return {
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_BEDROCK_BASE_URL: `${base}/bedrock`,
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
        AWS_REGION: bedrock.region,
      };
    }
    if (agentId === "claude" && anthropic) {
      return {
        ANTHROPIC_BASE_URL: `${base}/anthropic`,
        ANTHROPIC_AUTH_TOKEN: PROXY_PLACEHOLDER_KEY,
      };
    }
    if (agentId === "codex" && openai) {
      return {
        OPENAI_BASE_URL: `${base}/openai/v1`,
        OPENAI_API_KEY: PROXY_PLACEHOLDER_KEY,
      };
    }
    return {};
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const [, token, upstream, ...rest] = url.pathname.split("/");
    const grant = token ? this.grants.get(token) : undefined;
    if (!grant) {
      reply(res, 403, "this run has no model access here");
      return;
    }
    const path = `/${rest.join("/")}`;
    const method = req.method ?? "GET";
    const name = upstream as keyof typeof ROUTES;
    if (
      !(name in ROUTES) ||
      !this.upstreams[name] ||
      !ROUTES[name].some((r) => r.method === method && r.path.test(path))
    ) {
      reply(res, 404, "not a model request");
      return;
    }
    let body = await readBody(req);
    if (!body) {
      reply(res, 413, "request too large");
      return;
    }
    // The person's own local server serves the model they set up.
    if (grant.models && name !== "local") {
      const model = modelOf(name, path, body);
      if (model !== undefined && !grant.models.has(modelKey(model))) {
        this.log("model proxy refused a model", {
          run: grant.label,
          model: model.slice(0, 200),
        });
        reply(res, 403, `this run can't use the model ${model.slice(0, 200)}`);
        return;
      }
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (FORWARDED.test(key) && typeof value === "string") {
        headers[key] = value;
      }
    }
    // The body and betas, against what the agents actually send: nothing
    // that makes the provider reach a host for the run.
    const api = apiOf(name, method, path);
    if (api) {
      const check = checkModelRequest(api, body, headers["anthropic-beta"]);
      if (check.dropped.length) {
        this.log("model proxy dropped unknown betas", {
          run: grant.label,
          betas: check.dropped.join(",").slice(0, 300),
        });
      }
      if (check.refusal) {
        this.log("kado.guard", {
          decision: "deny",
          rule: "model-request",
          tool: "model-proxy",
          run: grant.label,
          reason: check.refusal.slice(0, 300),
        });
        reply(
          res,
          400,
          `Kado's model proxy refused this request: ${check.refusal}. Model calls from a Kado run can't use tools or features the provider runs itself (web search or fetch, MCP servers, code execution, remote files), since those reach hosts outside the run's egress allowlist.`,
        );
        return;
      }
      if (check.betas) {
        if (check.betas.length) {
          headers["anthropic-beta"] = check.betas.join(",");
        } else {
          delete headers["anthropic-beta"];
        }
      }
      if (check.body) body = check.body;
    }
    const target = await this.target(name, path, url.search, headers, body);
    const response = await this.fetch(target.url, {
      method,
      headers: target.headers,
      ...(method === "GET" ? {} : { body: new Uint8Array(body) }),
      // Bun's fetch takes the proxy per request.
      ...(this.proxy && name !== "bedrock" && name !== "local"
        ? { proxy: this.proxy }
        : {}),
    } as RequestInit);
    const out: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      // fetch has already decoded the body.
      if (
        !/^(content-encoding|content-length|transfer-encoding|connection)$/i.test(
          key,
        )
      ) {
        out[key] = value;
      }
    });
    res.writeHead(response.status, out);
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  }

  /** The upstream URL and headers, with the credentials added. */
  private async target(
    name: keyof typeof ROUTES,
    path: string,
    search: string,
    headers: Record<string, string>,
    body: Buffer,
  ): Promise<{ url: string; headers: Record<string, string> }> {
    if (name === "bedrock") {
      const bedrock = this.upstreams.bedrock!;
      // Every header sent is signed, so only those a runtime won't change.
      const kept = Object.fromEntries(
        Object.entries(headers).filter(([key]) =>
          /^(content-type|accept|anthropic-[\w-]+|x-amzn-bedrock-[\w-]+)$/.test(
            key,
          ),
        ),
      );
      const url = new URL(
        `${(bedrock.endpoint ?? `https://bedrock-runtime.${bedrock.region}.amazonaws.com`).replace(/\/+$/, "")}${path}${search}`,
      );
      const signed = signV4({
        method: "POST",
        url,
        headers: kept,
        body,
        credentials: await bedrock.credentials(),
        region: bedrock.region,
        service: "bedrock",
      });
      return { url: url.toString(), headers: signed };
    }
    if (name === "anthropic") {
      const anthropic = this.upstreams.anthropic!;
      const base = (anthropic.baseUrl ?? "https://api.anthropic.com").replace(
        /\/+$/,
        "",
      );
      const auth: Record<string, string> = anthropic.apiKey
        ? { "x-api-key": anthropic.apiKey }
        : {
            authorization: `Bearer ${anthropic.oauthToken ?? ""}`,
            "anthropic-beta": [
              ...(headers["anthropic-beta"]?.split(",").map((b) => b.trim()) ??
                []),
              "oauth-2025-04-20",
            ]
              .filter((b, i, all) => b && all.indexOf(b) === i)
              .join(","),
          };
      return {
        url: `${base}${path}${search}`,
        headers: { ...headers, ...auth },
      };
    }
    if (name === "local") {
      const local = this.upstreams.local!;
      const base = local.baseUrl.replace(/\/+$/, "");
      // An OpenAI-style base usually ends in /v1 already.
      const rest = /\/v1$/.test(base) ? path.replace(/^\/v1/, "") : path;
      return {
        url: `${base}${rest}${search}`,
        headers: {
          ...headers,
          authorization: `Bearer ${local.apiKey}`,
          "x-api-key": local.apiKey,
        },
      };
    }
    const keyed =
      name === "openrouter"
        ? this.upstreams.openrouter!
        : this.upstreams.openai!;
    const fallback =
      name === "openrouter" ? OPENROUTER_BASE : "https://api.openai.com";
    const base = (keyed.baseUrl ?? fallback).replace(/\/+$/, "");
    return {
      url: `${base}${path}${search}`,
      headers: { ...headers, authorization: `Bearer ${keyed.apiKey}` },
    };
  }
}

/** Which body shape a forwarded request carries, for its check. */
const apiOf = (
  upstream: keyof typeof ROUTES,
  method: string,
  path: string,
): ModelApi | undefined => {
  if (method !== "POST" || upstream === "local") return undefined;
  if (upstream === "bedrock") {
    if (/\/(converse|converse-stream)$/.test(path)) return "bedrock-converse";
    if (/\/count-tokens$/.test(path)) return "bedrock-count-tokens";
    return "bedrock-invoke";
  }
  if (upstream === "anthropic") return "anthropic-messages";
  if (/\/responses$/.test(path)) return "openai-responses";
  return upstream === "openrouter" ? "openrouter-chat" : "openai-chat";
};

/**
 * A model id as the proxy compares it: Claude Code's `[1m]` style suffix
 * is never sent, and Bedrock's id may come URL-encoded in the path.
 */
const modelKey = (model: string): string =>
  model
    .trim()
    .replace(/\[[^\]]*\]$/, "")
    .toLowerCase();

/**
 * The model a request names: Bedrock's in the path, Anthropic's and
 * OpenAI's in the JSON body. Undefined for a request that names none,
 * such as OpenAI's model list.
 */
const modelOf = (
  upstream: keyof typeof ROUTES,
  path: string,
  body: Buffer,
): string | undefined => {
  if (upstream === "bedrock") {
    const segment = /^\/model\/([^/]+)\//.exec(path)?.[1];
    if (!segment) return undefined;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }
  if (!body.length) return undefined;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
    // A body that names no model, or not as text, is refused as unknown.
    return typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
};

const reply = (res: ServerResponse, status: number, message: string) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { type: "kado_model_proxy", message } }));
};

const readBody = (req: IncomingMessage): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });

const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as SigV4 wants it. */
const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * AWS Signature Version 4 for one request, as the AWS SDK signs it for a
 * service other than S3: the path's segments encoded once more, every
 * header sent signed. Returns the headers to send.
 */
export const signV4 = (args: {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer;
  credentials: AwsCredentials;
  region: string;
  service: string;
  now?: Date;
}): Record<string, string> => {
  const amzDate = (args.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(args.headers)) {
    headers[key.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  }
  const payload = sha256(args.body);
  headers.host = args.url.host;
  headers["x-amz-date"] = amzDate;
  headers["x-amz-content-sha256"] = payload;
  if (args.credentials.sessionToken) {
    headers["x-amz-security-token"] = args.credentials.sessionToken;
  }
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const path = args.url.pathname
    .split("/")
    .map((segment) => encode(segment))
    .join("/");
  const query = [...args.url.searchParams.entries()]
    .map(([k, v]) => [encode(k), encode(v)])
    .sort(([a, x], [b, y]) =>
      a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
    )
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    args.method,
    path || "/",
    query,
    canonicalHeaders,
    signedHeaders,
    payload,
  ].join("\n");
  const scope = `${day}/${args.region}/${args.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join(
    "\n",
  );
  const key = [args.region, args.service, "aws4_request"].reduce<Buffer>(
    (k, part) => hmac(k, part),
    hmac(`AWS4${args.credentials.secretAccessKey}`, day),
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${args.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
};
