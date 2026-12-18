import {
  createHash,
  createHmac,
  createSign,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { OPENCODE_WATCHER_IGNORE } from "@kado/agents";
import { checkEgress, runControls } from "@kado/protocol";
import type { Control, EgressControl } from "@kado/protocol";
import { z } from "zod";
import type { ModelApi } from "./model-request";
import { checkModelRequest, GEMINI_MODEL_PATTERN } from "./model-request";

const StreamChunk = z.discriminatedUnion("done", [
  z.object({ done: z.literal(true), value: z.undefined().optional() }),
  z.object({ done: z.literal(false), value: z.instanceof(Uint8Array) }),
]);

/** Google access-token provider with optional cache invalidation for 401 retries. */
export type GoogleTokenProvider = (() => Promise<string>) & {
  invalidate?: () => void;
};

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
  /**
   * Gemini through Vertex AI, with an access token minted from the worker's
   * own Google identity (Workload Identity / application default
   * credentials). The agent never holds it.
   */
  readonly vertex?: {
    readonly project: string;
    readonly location: string;
    readonly token: GoogleTokenProvider;
    /** Defaults to the location's aiplatform.googleapis.com host. */
    readonly endpoint?: string;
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

const GEMINI_MODEL_ID = new RegExp(`^${GEMINI_MODEL_PATTERN}$`);

const GCP_REGION = /^[a-z]+-[a-z]+\d+$/;

const vertexHost = (location: string): string => {
  if (location === "global") {
    return "https://aiplatform.googleapis.com";
  }

  if (location === "us" || location === "eu") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }

  if (GCP_REGION.test(location)) {
    return `https://${location}-aiplatform.googleapis.com`;
  }

  throw new Error(`unsupported Vertex location: ${location}`);
};

/**
 * Gemini on Vertex, as the agent addresses the proxy: the project and
 * location are the worker's, never the agent's.
 */
const VERTEX_PATH = new RegExp(
  `^/v1(?:beta1)?/(?:publishers/google/)?models/(${GEMINI_MODEL_PATTERN}):(generateContent|streamGenerateContent|countTokens)$`,
);

/** The only requests the proxy forwards, per upstream: model calls. */
const ROUTES: Record<
  "bedrock" | "anthropic" | "openai" | "openrouter" | "vertex" | "local",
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
  vertex: [{ method: "POST", path: VERTEX_PATH }],
  local: [...ANTHROPIC_ROUTES, ...OPENAI_ROUTES],
};

/** Request headers worth passing on; auth and hop-by-hop ones never are. */
const FORWARDED =
  /^(content-type|accept|anthropic-version|anthropic-beta|openai-beta|x-amzn-bedrock-[\w-]+|x-goog-api-client|user-agent|x-stainless-[\w-]+)$/;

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
  env(agentId: string, model?: string): Record<string, string>;
  close(): void;
}

/** OpenCode providers the proxy can carry, by OpenCode's provider name. */
const OPENCODE_PROVIDERS = new Map<string, keyof typeof ROUTES>([
  ["anthropic", "anthropic"],
  ["openai", "openai"],
  ["openrouter", "openrouter"],
  ["amazon-bedrock", "bedrock"],
  ["google-vertex", "vertex"],
]);

const MISSING_KEY_NAMES: Record<string, string> = {
  vertex: "a Google identity with Vertex AI",
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  bedrock: "AWS credentials with Bedrock",
  anthropic: "ANTHROPIC_API_KEY",
};

const vertexOpenCodeModelId = (model: string): string => {
  const slash = model.indexOf("/");

  if (slash === -1) {
    return "";
  }

  return model
    .slice(slash + 1)
    .trim()
    .replace(/\[[^\]]*\]$/, "");
};

const missingOpenCodeRoute = (
  serves: ReadonlyArray<string>,
  model: string,
): string | undefined => {
  const provider = model.split("/")[0];
  const upstream = OPENCODE_PROVIDERS.get(provider);

  if (!upstream) {
    return `OpenCode's model ${model} uses the provider ${provider}, which Kado's model proxy doesn't carry. It carries anthropic, openai and openrouter, each with Kado's key for it, amazon-bedrock, signed with the worker's AWS role, and google-vertex, with a token from the worker's Google identity.`;
  }

  if (
    upstream === "vertex" &&
    !GEMINI_MODEL_ID.test(vertexOpenCodeModelId(model))
  ) {
    return `OpenCode's model ${model} uses ${provider}, and Kado's Vertex route only carries Gemini models (gemini-*).`;
  }

  if (!serves.includes(upstream)) {
    return `OpenCode's model ${model} goes through ${provider}, and Kado's model proxy has no key for it (${MISSING_KEY_NAMES[upstream]}).`;
  }

  return undefined;
};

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
  if (
    agentId === "claude" &&
    !serves.includes("bedrock") &&
    !serves.includes("anthropic")
  ) {
    return "Claude Code has no route through Kado's model proxy: there's neither Bedrock nor an Anthropic key (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN).";
  }

  if (agentId === "codex" && !serves.includes("openai")) {
    return "Codex has no route through Kado's model proxy: there's no OPENAI_API_KEY.";
  }

  if (agentId === "opencode" && model) {
    return missingOpenCodeRoute(serves, model);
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
    {
      readonly label: string;
      readonly models?: ReadonlySet<string>;
      readonly owner?: string;
      readonly protectedData?: boolean;
    }
  >();
  private readonly fetch: typeof fetch;
  private readonly proxy?: string;
  private readonly controls: ReadonlyArray<Control>;
  private readonly egressControls: ReadonlyArray<EgressControl>;
  private readonly protectedData: boolean;
  private readonly retryDelaysMs: ReadonlyArray<number>;
  private readonly upstreamTimeoutMs: number;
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
      /**
       * The product's controls, asked about each request that names a
       * model (kind "model", the model id), including a laptop's local
       * server. A deny or a hold refuses it: there's no one to ask
       * mid-request.
       */
      controls?: ReadonlyArray<Control>;
      /**
       * The product's egress controls, checked against the upstream target
       * hostname before credentials are sent upstream. A refusal, malformed
       * verdict, or throwing control fails closed with 403.
       */
      egressControls?: ReadonlyArray<EgressControl>;
      /** Whether payloads proxied by default may carry protected data. */
      protectedData?: boolean;
      /** Backoff delays (ms) for retrying transient upstream 429/5xx responses. */
      retryDelaysMs?: ReadonlyArray<number>;
      /** Timeout (ms) for each upstream fetch attempt. */
      upstreamTimeoutMs?: number;
    } = {},
  ) {
    this.controls = options.controls ?? [];
    this.egressControls = options.egressControls ?? [];
    this.protectedData = options.protectedData ?? false;
    this.fetch = options.fetch ?? fetch;
    this.proxy = options.proxy;
    this.retryDelaysMs = options.retryDelaysMs ?? [1500, 4000];
    this.upstreamTimeoutMs =
      options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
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
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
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
   * `context` attaches optional tenant metadata (`owner`, `protectedData`)
   * passed to product `egressControls` (overriding the proxy's default).
   */
  public open(
    label: string,
    models?: ReadonlyArray<string>,
    context?: { readonly owner?: string; readonly protectedData?: boolean },
  ): ModelGrant {
    const token = randomBytes(24).toString("hex");
    const allowed = (models ?? []).map(modelKey).filter(Boolean);
    const entry: {
      label: string;
      models?: ReadonlySet<string>;
      owner?: string;
      protectedData?: boolean;
    } = { label };

    if (allowed.length) {
      entry.models = new Set(allowed);
    }

    if (context?.owner !== undefined) {
      entry.owner = context.owner;
    }

    if (context?.protectedData !== undefined) {
      entry.protectedData = context.protectedData;
    }

    this.grants.set(token, entry);
    const base = `${this.url}/${token}`;
    const local = this.upstreams.local;
    return {
      env: (agentId, model) => this.agentEnv(agentId, base, model),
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
  private agentEnv(
    agentId: string,
    base: string,
    model?: string,
  ): Record<string, string> {
    const { bedrock, anthropic, openai, openrouter, vertex } = this.upstreams;
    if (agentId === "opencode") {
      const providers: Record<string, unknown> = {};
      const settings = (baseURL: string) => ({
        settings: { baseURL, apiKey: PROXY_PLACEHOLDER_KEY },
      });
      if (anthropic) providers.anthropic = settings(`${base}/anthropic/v1`);
      if (openai) providers.openai = settings(`${base}/openai/v1`);
      if (openrouter) providers.openrouter = settings(`${base}/openrouter/v1`);
      // The proxy signs Bedrock calls: the agent holds no AWS credentials.
      // OpenCode's Bedrock loader needs some credential, and without one it
      // walks the AWS chain (profile, keys, container, instance role). A
      // bearer key keeps it off the chain; the proxy re-signs, so the
      // placeholder never reaches AWS.
      if (bedrock) {
        providers["amazon-bedrock"] = {
          settings: {
            baseURL: `${base}/bedrock`,
            apiKey: PROXY_PLACEHOLDER_KEY,
            region: bedrock.region,
          },
          // OpenCode rejects models missing from its bundled catalog, such
          // as newer inference profiles; register the run's own.
          ...(bedrockModelId(model)
            ? { models: { [bedrockModelId(model)!]: {} } }
            : {}),
        };
      }
      // Gemini through Vertex: the proxy adds the token and picks the
      // project and location, so the agent sets neither.
      if (vertex) {
        providers["google-vertex"] = {
          settings: {
            baseURL: `${base}/vertex/v1`,
            apiKey: PROXY_PLACEHOLDER_KEY,
            project: vertex.project,
            location: vertex.location,
          },
        };
      }
      // Point OpenCode's internal title helper call at the run's own model so
      // it doesn't fall back to a default small model (such as Bedrock Haiku)
      // that this run's model-proxy grant refuses.
      return Object.keys(providers).length
        ? {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              providers,
              ...(model ? { agents: { title: { model } } } : {}),
              // LSP and an unbounded file watcher OOM-kill worker containers.
              lsp: false,
              watcher: {
                ignore: OPENCODE_WATCHER_IGNORE,
              },
            }),
          }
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
        CODEX_API_KEY: PROXY_PLACEHOLDER_KEY,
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
      !Object.hasOwn(ROUTES, name) ||
      !this.upstreams[name] ||
      !ROUTES[name].some((r) => r.method === method && r.path.test(path))
    ) {
      reply(res, 404, "not a model request");
      return;
    }
    // The agent holds only the placeholder. Anything else in a credential
    // header is a real token the agent shouldn't have: refuse, don't swap it.
    if (name === "vertex") {
      const sent = [
        req.headers.authorization?.replace(/^Bearer\s+/i, ""),
        req.headers["x-goog-api-key"],
      ].flat();
      if (sent.some((v) => v && !tokensEqual(v, PROXY_PLACEHOLDER_KEY))) {
        this.log("model proxy refused a credential", { run: grant.label });
        reply(
          res,
          401,
          "this run holds only Kado's placeholder key; the proxy adds the Google credentials",
        );
        return;
      }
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
    if (this.controls.length) {
      const model = modelOf(name, path, body);
      if (model !== undefined) {
        const verdict = await runControls(
          { controls: this.controls },
          { kind: "model", subject: model.slice(0, 200) },
        ).catch((error: unknown) => ({
          verdict: "deny" as const,
          reason: `a control failed: ${error instanceof Error ? error.message : String(error)}`,
        }));
        if (verdict.verdict !== "allow") {
          const reason =
            verdict.verdict === "deny" || verdict.verdict === "hold"
              ? verdict.reason
              : "returned an unexpected verdict";
          this.log("kado.guard", {
            decision: "deny",
            rule: "product-control",
            tool: "model-proxy",
            run: grant.label,
            reason: reason.slice(0, 300),
          });
          reply(
            res,
            403,
            `the product's controls ${verdict.verdict === "hold" ? "hold" : "refuse"} the model ${model.slice(0, 200)}: ${reason}`,
          );
          return;
        }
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
      const check = checkModelRequest(
        api,
        body,
        headers["anthropic-beta"],
        name === "bedrock" ? modelOf(name, path, body) : undefined,
      );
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

    const egressRefusal = await this.checkUpstreamEgress(name, grant);

    if (egressRefusal) {
      this.log("kado.guard", {
        decision: "deny",
        rule: "egress-control",
        tool: "model-proxy",
        run: grant.label,
        reason: egressRefusal.slice(0, 300),
      });
      reply(
        res,
        403,
        `the product's egress controls refuse this request: ${egressRefusal}`,
      );

      return;
    }

    await withClientAbort(req, res, (clientSignal) =>
      this.forwardRequest({
        name,
        method,
        path,
        search: url.search,
        headers,
        body,
        runLabel: grant.label,
        res,
        clientSignal,
      }),
    );
  }

  private async forwardRequest(upstream: UpstreamFetchRequest): Promise<void> {
    const response = await this.fetchWithRetries(upstream);

    if (!response) {
      return;
    }

    if (upstream.res.destroyed || upstream.res.writableEnded) {
      await response.body?.cancel().catch(() => undefined);

      return;
    }

    await this.pipeUpstreamResponse(response, upstream);
  }

  private async fetchAttempt(
    upstream: UpstreamFetchRequest,
  ): Promise<Response> {
    const target = await this.target(
      upstream.name,
      upstream.path,
      upstream.search,
      upstream.headers,
      upstream.body,
    );
    const init: RequestInit & { proxy?: string } = {
      method: upstream.method,
      headers: target.headers,
      signal: AbortSignal.any([
        AbortSignal.timeout(this.upstreamTimeoutMs),
        upstream.clientSignal,
      ]),
    };

    // A local server's key is scoped to its configured endpoint.
    if (upstream.name === "local") init.redirect = "error";

    if (upstream.method !== "GET") {
      init.body = new Uint8Array(upstream.body);
    }

    // Bun's fetch takes the proxy per request.
    if (this.proxy && !UNPROXIED_UPSTREAMS.has(upstream.name)) {
      init.proxy = this.proxy;
    }

    return this.fetch(target.url, init);
  }

  private isClientConnected(upstream: UpstreamFetchRequest): boolean {
    return (
      !upstream.clientSignal.aborted &&
      !upstream.res.destroyed &&
      !upstream.res.writableEnded
    );
  }

  private shouldRetry(
    response: Response,
    attempt: number,
    upstream: UpstreamFetchRequest,
  ): boolean {
    if (attempt >= this.retryDelaysMs.length) {
      return false;
    }

    if (!this.isClientConnected(upstream)) {
      return false;
    }

    return RETRYABLE_UPSTREAM_STATUS.has(response.status);
  }

  private canRefreshVertexToken(
    upstream: UpstreamFetchRequest,
    response: Response,
    refreshedVertexToken: boolean,
  ): boolean {
    if (upstream.name !== "vertex" || response.status !== 401) {
      return false;
    }

    if (refreshedVertexToken || !this.upstreams.vertex?.token.invalidate) {
      return false;
    }

    return this.isClientConnected(upstream);
  }

  private async refreshVertexToken(
    upstream: UpstreamFetchRequest,
    response: Response,
  ): Promise<void> {
    await response.body?.cancel().catch(() => undefined);
    this.upstreams.vertex?.token.invalidate?.();
    this.log("model proxy refreshing expired Google token", {
      run: upstream.runLabel,
    });
  }

  private async attemptUpstream(
    upstream: UpstreamFetchRequest,
  ): Promise<Response | undefined> {
    return this.fetchAttempt(upstream).catch((error: unknown) => {
      if (upstream.clientSignal.aborted) {
        return undefined;
      }

      throw error;
    });
  }

  private async waitBeforeRetry(
    response: Response,
    attempt: number,
    upstream: UpstreamFetchRequest,
  ): Promise<boolean> {
    const delay = retryDelayMs(
      response.headers.get("retry-after"),
      this.retryDelaysMs[attempt],
    );
    this.log("model proxy retrying upstream error", {
      run: upstream.runLabel,
      upstream: upstream.name,
      status: response.status,
      attempt: attempt + 1,
      delayMs: delay,
    });
    await response.body?.cancel().catch(() => undefined);

    return sleepUntilClosed(delay, upstream.clientSignal);
  }

  private async fetchWithRetries(
    upstream: UpstreamFetchRequest,
    attempt = 0,
    refreshedVertexToken = false,
  ): Promise<Response | undefined> {
    const response = await this.attemptUpstream(upstream);

    if (!response) {
      return undefined;
    }

    if (this.canRefreshVertexToken(upstream, response, refreshedVertexToken)) {
      await this.refreshVertexToken(upstream, response);

      return this.fetchWithRetries(upstream, attempt, true);
    }

    if (!this.shouldRetry(response, attempt, upstream)) {
      return response;
    }

    const ok = await this.waitBeforeRetry(response, attempt, upstream);

    return ok
      ? this.fetchWithRetries(upstream, attempt + 1, refreshedVertexToken)
      : undefined;
  }

  private async pipeUpstreamResponse(
    response: Response,
    upstream: UpstreamFetchRequest,
  ): Promise<void> {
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

    if (!response.ok) {
      try {
        this.log("model proxy upstream error", {
          run: upstream.runLabel,
          upstream: upstream.name,
          status: response.status,
          body: sanitizeErrorBody(await response.clone().text()),
        });
      } catch {
        // The log is a diagnostic; never fail the call over it.
      }
    }

    upstream.res.writeHead(response.status, out);

    if (!response.body) {
      upstream.res.end();

      return;
    }

    await streamResponseBody(
      response.body,
      upstream.res,
      upstream.clientSignal,
    );
  }

  private upstreamBaseUrl(name: keyof typeof ROUTES): string {
    if (name === "bedrock" && this.upstreams.bedrock) {
      const bedrock = this.upstreams.bedrock;

      return (
        bedrock.endpoint ??
        `https://bedrock-runtime.${bedrock.region}.amazonaws.com`
      ).replace(/\/+$/, "");
    }

    if (name === "vertex" && this.upstreams.vertex) {
      const vertex = this.upstreams.vertex;

      return (vertex.endpoint ?? vertexHost(vertex.location)).replace(
        /\/+$/,
        "",
      );
    }

    if (name === "anthropic" && this.upstreams.anthropic) {
      return (
        this.upstreams.anthropic.baseUrl ?? "https://api.anthropic.com"
      ).replace(/\/+$/, "");
    }

    return this.keyedOrLocalBaseUrl(name);
  }

  private keyedOrLocalBaseUrl(name: keyof typeof ROUTES): string {
    if (name === "local" && this.upstreams.local) {
      return this.upstreams.local.baseUrl.replace(/\/+$/, "");
    }

    if (name === "openrouter" && this.upstreams.openrouter) {
      return (this.upstreams.openrouter.baseUrl ?? OPENROUTER_BASE).replace(
        /\/+$/,
        "",
      );
    }

    if (name === "openai" && this.upstreams.openai) {
      return (
        this.upstreams.openai.baseUrl ?? "https://api.openai.com"
      ).replace(/\/+$/, "");
    }

    throw new Error(`upstream ${name} is not configured`);
  }

  private async checkUpstreamEgress(
    name: keyof typeof ROUTES,
    grant: {
      readonly owner?: string;
      readonly protectedData?: boolean;
    },
  ): Promise<string | undefined> {
    if (!this.egressControls.length) {
      return undefined;
    }

    try {
      const host = new URL(this.upstreamBaseUrl(name)).hostname;
      const verdict = await checkEgress(this.egressControls, {
        owner: grant.owner ?? "",
        host,
        purpose: "model",
        protectedData: grant.protectedData ?? this.protectedData,
      });

      return verdict.allow ? undefined : verdict.reason;
    } catch (error) {
      return `an egress control failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** The upstream URL and headers, with the credentials added. */
  private async target(
    name: keyof typeof ROUTES,
    path: string,
    search: string,
    headers: Record<string, string>,
    body: Buffer,
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const base = this.upstreamBaseUrl(name);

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
      const url = new URL(`${base}${path}${search}`);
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
    if (name === "vertex") {
      const vertex = this.upstreams.vertex!;
      const match = VERTEX_PATH.exec(path)!;
      const kept = Object.fromEntries(
        Object.entries(headers).filter(([key]) =>
          /^(content-type|accept|x-goog-api-client|user-agent)$/.test(key),
        ),
      );
      return {
        url: `${base}/v1/projects/${encodeURIComponent(vertex.project)}/locations/${encodeURIComponent(vertex.location)}/publishers/google/models/${match[1]}:${match[2]}${new URLSearchParams(search).get("alt") === "sse" ? "?alt=sse" : ""}`,
        headers: { ...kept, authorization: `Bearer ${await vertex.token()}` },
      };
    }
    if (name === "anthropic") {
      const anthropic = this.upstreams.anthropic!;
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
    return {
      url: `${base}${path}${search}`,
      headers: { ...headers, authorization: `Bearer ${keyed.apiKey}` },
    };
  }
}

const DEFAULT_GOOGLE_TOKEN_TIMEOUT_MS = 10_000;

const DEFAULT_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

const AuthorizedUserAdc = z.object({
  type: z.literal("authorized_user"),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  refresh_token: z.string().min(1),
  token_uri: z.url().optional(),
});

const ServiceAccountAdc = z.object({
  type: z.literal("service_account"),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  token_uri: z.url().optional(),
});

const AdcCredentials = z.discriminatedUnion("type", [
  AuthorizedUserAdc,
  ServiceAccountAdc,
]);

type AdcCredentialsData = z.infer<typeof AdcCredentials>;

const GoogleTokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
});

interface GoogleTokenFetchContext {
  readonly doFetch: typeof fetch;
  readonly host: string;
  readonly now: () => number;
  readonly timeoutMs: number;
  readonly credentialsPath?: string;
}

const base64UrlJson = (value: Record<string, string | number>): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const parseGoogleTokenResponse = async (
  response: Response,
  sourceLabel: string,
  nowMs: number,
): Promise<{ token: string; expires: number }> => {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${sourceLabel} refused a token (${response.status})`);
  }

  const parsed = GoogleTokenResponse.safeParse(await response.json());

  if (!parsed.success) {
    throw new Error("no access token from Google");
  }

  return {
    token: parsed.data.access_token,
    expires: nowMs + Math.max(0, (parsed.data.expires_in ?? 0) - 60) * 1000,
  };
};

const loadAdcCredentials = async (
  credentialsPath: string,
): Promise<AdcCredentialsData> => {
  let raw: string;

  try {
    raw = await readFile(credentialsPath, "utf8");
  } catch (error: unknown) {
    throw new Error(`failed to read Google credentials at ${credentialsPath}`, {
      cause: error,
    });
  }

  let parsedJson: ReturnType<typeof AdcCredentials.safeParse>;

  try {
    parsedJson = AdcCredentials.safeParse(JSON.parse(raw));
  } catch (error: unknown) {
    throw new Error(
      `invalid JSON in Google credentials at ${credentialsPath}`,
      { cause: error },
    );
  }

  if (!parsedJson.success) {
    throw new Error(`unsupported Google credentials at ${credentialsPath}`);
  }

  return parsedJson.data;
};

const postOAuthForm = (
  ctx: GoogleTokenFetchContext,
  tokenUri: string,
  params: Record<string, string>,
): Promise<Response> =>
  ctx.doFetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });

const signServiceAccountJwt = (
  adc: z.infer<typeof ServiceAccountAdc>,
  nowMs: number,
): string => {
  const tokenUri = adc.token_uri ?? DEFAULT_OAUTH_TOKEN_URI;
  const iat = Math.floor(nowMs / 1000);
  const signingInput = [
    base64UrlJson({ alg: "RS256", typ: "JWT" }),
    base64UrlJson({
      iss: adc.client_email,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: tokenUri,
      iat,
      exp: iat + 3600,
    }),
  ].join(".");
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(adc.private_key, "base64url");

  return `${signingInput}.${signature}`;
};

const fetchAdcToken = async (
  credentialsPath: string,
  ctx: GoogleTokenFetchContext,
): Promise<{ token: string; expires: number }> => {
  const adc = await loadAdcCredentials(credentialsPath);
  const tokenUri = adc.token_uri ?? DEFAULT_OAUTH_TOKEN_URI;
  const response =
    adc.type === "authorized_user"
      ? await postOAuthForm(ctx, tokenUri, {
          grant_type: "refresh_token",
          client_id: adc.client_id,
          client_secret: adc.client_secret,
          refresh_token: adc.refresh_token,
        })
      : await postOAuthForm(ctx, tokenUri, {
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: signServiceAccountJwt(adc, ctx.now()),
        });

  return parseGoogleTokenResponse(response, "Google OAuth", ctx.now());
};

const fetchMetadataToken = async (
  ctx: GoogleTokenFetchContext,
): Promise<{ token: string; expires: number }> => {
  const response = await ctx.doFetch(
    `http://${ctx.host}/computeMetadata/v1/instance/service-accounts/default/token`,
    {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    },
  );

  return parseGoogleTokenResponse(
    response,
    "the Google metadata server",
    ctx.now(),
  );
};

const fetchGoogleToken = (
  ctx: GoogleTokenFetchContext,
): Promise<{ token: string; expires: number }> =>
  ctx.credentialsPath
    ? fetchAdcToken(ctx.credentialsPath, ctx)
    : fetchMetadataToken(ctx);

const createSingleFlightTokenProvider = (
  ctx: GoogleTokenFetchContext,
): GoogleTokenProvider => {
  let cached: { token: string; expires: number } | undefined;
  let inflight: Promise<string> | undefined;
  let generation = 0;

  const startMint = (): Promise<string> => {
    const myGen = generation;
    const run = fetchGoogleToken(ctx)
      .then((entry) => {
        if (myGen === generation) {
          cached = entry;
        }

        return entry.token;
      })
      .finally(() => {
        if (inflight === run) {
          inflight = undefined;
        }
      });

    inflight = run;

    return run;
  };

  const mint: GoogleTokenProvider = () => {
    if (cached && cached.expires > ctx.now()) {
      return Promise.resolve(cached.token);
    }

    return inflight ?? startMint();
  };

  mint.invalidate = () => {
    generation++;
    cached = undefined;
    inflight = undefined;
  };

  return mint;
};

/**
 * An access token for the worker's own Google identity, from
 * `GOOGLE_APPLICATION_CREDENTIALS` (authorized_user or service_account)
 * when set, or the metadata server that Workload Identity / GCE answers on.
 * Cached until a minute before it expires, with single-flight dedupe and
 * generation-fenced invalidation.
 */
export const googleAccessToken = (
  options: {
    fetch?: typeof fetch;
    host?: string;
    now?: () => number;
    timeoutMs?: number;
    credentialsPath?: string;
  } = {},
): GoogleTokenProvider => {
  const credentialsPath =
    options.credentialsPath ??
    (options.host ? undefined : process.env.GOOGLE_APPLICATION_CREDENTIALS);

  return createSingleFlightTokenProvider({
    doFetch: options.fetch ?? fetch,
    host: options.host ?? "metadata.google.internal",
    now: options.now ?? Date.now,
    timeoutMs: options.timeoutMs ?? DEFAULT_GOOGLE_TOKEN_TIMEOUT_MS,
    credentialsPath,
  });
};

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
  if (upstream === "vertex") {
    return path.endsWith(":countTokens")
      ? "vertex-count-tokens"
      : "vertex-generate-content";
  }
  if (upstream === "anthropic") return "anthropic-messages";
  if (/\/responses$/.test(path)) {
    return upstream === "openrouter"
      ? "openrouter-responses"
      : "openai-responses";
  }
  return upstream === "openrouter" ? "openrouter-chat" : "openai-chat";
};

/** The Bedrock model id in a run's `amazon-bedrock/<id>` model, if it is one. */
const bedrockModelId = (model?: string): string | undefined => {
  const match = /^amazon-bedrock\/(.+)$/i.exec(model?.trim() ?? "");
  return match?.[1].replace(/\[[^\]]*\]$/, "") || undefined;
};

/** An upstream error body for the log: credentials masked, length capped. */
const sanitizeErrorBody = (text: string): string =>
  text
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]")
    .replace(/(bearer\s+)[\w.~+/=-]+/gi, "$1[redacted]")
    .replace(
      /("?(?:secret[\w-]*|access[_-]?key[\w-]*|session[_-]?token|token|api[_-]?key|authorization|password|signature)"?\s*[:=]\s*)("[^"]*"|[^\s,&;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]")
    .slice(0, 500);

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
/** The model a provider's request body names. */
const ModelField = z.object({ model: z.unknown().optional() });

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
  if (upstream === "vertex") return VERTEX_PATH.exec(path)?.[1];
  if (!body.length) return undefined;
  try {
    const parsed = ModelField.parse(JSON.parse(body.toString("utf8")));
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

const DEFAULT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;

const UNPROXIED_UPSTREAMS: ReadonlySet<keyof typeof ROUTES> = new Set([
  "bedrock",
  "local",
]);

const RETRYABLE_UPSTREAM_STATUS = new Set([429, 500, 502, 503, 504]);

const MAX_RETRY_AFTER_MS = 10_000;

interface UpstreamFetchRequest {
  readonly name: keyof typeof ROUTES;
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
  readonly runLabel: string;
  readonly res: ServerResponse;
  readonly clientSignal: AbortSignal;
}

const waitForDrain = (
  res: ServerResponse,
  signal: AbortSignal,
): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted || res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    const finish = (ok: boolean) => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const onAbort = () => finish(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });

const streamResponseBody = async (
  body: NonNullable<Response["body"]>,
  res: ServerResponse,
  clientSignal: AbortSignal,
): Promise<void> => {
  const reader = body.getReader();

  try {
    let chunk = StreamChunk.parse(await reader.read());

    while (!chunk.done) {
      if (!res.write(chunk.value)) {
        const ready = await waitForDrain(res, clientSignal);
        if (!ready) {
          await reader.cancel().catch(() => undefined);
          return;
        }
      }
      chunk = StreamChunk.parse(await reader.read());
    }
  } catch (error) {
    if (clientSignal.aborted) {
      await reader.cancel().catch(() => undefined);

      return;
    }

    throw error;
  }

  res.end();
};

const tokensEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");

  return left.length === right.length && timingSafeEqual(left, right);
};

const withClientAbort = async <T>(
  req: IncomingMessage,
  res: ServerResponse,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();

  if (res.destroyed || res.writableEnded) {
    controller.abort();
  }

  const onAborted = () => {
    controller.abort();
  };
  const onResClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  req.on("aborted", onAborted);
  res.on("close", onResClose);

  try {
    return await run(controller.signal);
  } finally {
    req.off("aborted", onAborted);
    res.off("close", onResClose);
  }
};

const retryDelayMs = (
  retryAfter: string | null,
  fallbackMs: number,
): number => {
  if (fallbackMs <= 0) return 0;
  const trimmed = retryAfter?.trim();
  if (trimmed) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
    }
  }
  return fallbackMs;
};

const sleepUntilClosed = async (
  ms: number,
  signal: AbortSignal,
): Promise<boolean> => {
  if (signal.aborted) {
    return false;
  }

  if (ms <= 0) {
    return true;
  }

  try {
    await sleep(ms, undefined, { signal });
    return !signal.aborted;
  } catch {
    return false;
  }
};
