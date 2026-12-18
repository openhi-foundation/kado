import { connect } from "node:net";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { AgentsConfig, type AgentSandbox } from "@kado/agents";
import type {
  AwsCredentials,
  ModelUpstreams,
  WorkerConfig,
} from "@kado/worker";
import { z } from "zod";

/**
 * Environment a cloud worker container is given by the CDK construct. Values
 * that are secrets are not here; only the ARNs that hold them.
 */
export interface CloudEnvironment {
  readonly coordinatorUrl: string;
  /** The pool's secret, holding one identity per slot. */
  readonly tokenSecretArn: string;
  readonly poolId?: string;
  /** Which of the pool's identities and journal directories is this one's. */
  readonly slot?: number;
  /** On-demand pools: stop after this long with nothing to do. */
  readonly idleExitMs?: number;
  readonly agentSecretArn?: string;
  /** JSON: { agents?: AgentsConfig }. */
  readonly settings?: string;
  /** A role's own image this container was started from, if not the pool's default. */
  readonly image?: string;
  /**
   * The egress proxy, without credentials (Phase 3's Squid). The worker
   * adds its pool's own from the pool's secret.
   */
  readonly egressProxy?: string;
  /** Hosts reached around the proxy. */
  readonly noProxy?: string;
  /** True once the proxy enforces. */
  readonly egressEnforce?: boolean;
}

export const cloudEnvironment = (
  env: NodeJS.ProcessEnv = process.env,
): CloudEnvironment => {
  const coordinatorUrl = env.KADO_COORDINATOR_URL;
  const tokenSecretArn = env.KADO_WORKER_TOKEN_SECRET_ARN;
  if (!coordinatorUrl || !tokenSecretArn) {
    throw new Error(
      "cloud mode needs KADO_COORDINATOR_URL and KADO_WORKER_TOKEN_SECRET_ARN",
    );
  }
  const slot = env.KADO_SLOT ? Number(env.KADO_SLOT) : undefined;
  if (slot !== undefined && !(Number.isInteger(slot) && slot > 0)) {
    throw new Error(
      `KADO_SLOT must be a positive whole number, not ${env.KADO_SLOT}`,
    );
  }
  return {
    coordinatorUrl,
    tokenSecretArn,
    poolId: env.KADO_POOL || undefined,
    slot,
    // A warm container stays up while idle.
    idleExitMs:
      env.KADO_IDLE_EXIT_MS && env.KADO_WARM !== "1"
        ? Number(env.KADO_IDLE_EXIT_MS)
        : undefined,
    agentSecretArn: env.KADO_AGENT_SECRET_ARN || undefined,
    settings: env.KADO_WORKER_SETTINGS || undefined,
    image: env.KADO_IMAGE || undefined,
    egressProxy: env.KADO_EGRESS_PROXY || undefined,
    noProxy: env.KADO_EGRESS_NO_PROXY || undefined,
    egressEnforce: env.KADO_EGRESS_PROXY
      ? env.KADO_EGRESS_ENFORCE !== "0"
      : undefined,
  };
};

/** The proxy URL with a pool's credentials in it. */
export const proxyUrlWith = (
  url: string,
  credentials: { readonly user: string; readonly password: string } | undefined,
): string => {
  if (!credentials) return url;
  const u = new URL(url);
  u.username = encodeURIComponent(credentials.user);
  u.password = encodeURIComponent(credentials.password);
  return u.toString().replace(/\/$/, "");
};

/**
 * Point this process and everything it starts at the egress proxy: git,
 * npm, pip, Bun's fetch and the agents read these names, in both
 * spellings. The agent's environment allowlist passes them on.
 */
export const useEgressProxy = (
  url: string,
  noProxy: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void => {
  const local = ["localhost", "127.0.0.1", "::1"];
  const bypass = [
    ...new Set([
      ...local,
      ...(noProxy ?? "")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean),
    ]),
  ].join(",");
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY"]) {
    env[name] = url;
    env[name.toLowerCase()] = url;
  }
  env.NO_PROXY = bypass;
  env.no_proxy = bypass;
};

const secrets = (client?: SecretsManagerClient) =>
  client ?? new SecretsManagerClient({});

/** A secret kept as a JSON object, read field by field by its callers. */
const JsonSecret = z.record(z.string(), z.unknown());

/** The pool's worker settings, from KADO_WORKER_SETTINGS. */
const CloudSettings = z.object({ agents: AgentsConfig.optional() });

const readJsonSecret = async (
  arn: string,
  client?: SecretsManagerClient,
): Promise<Record<string, unknown>> => {
  const { SecretString } = await secrets(client).send(
    new GetSecretValueCommand({ SecretId: arn }),
  );
  try {
    const parsed = JsonSecret.safeParse(JSON.parse(SecretString ?? "{}"));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
};

export interface CloudIdentity {
  readonly workerId: string;
  readonly token: string;
  /** The pool's egress proxy credentials, when it has an egress proxy. */
  readonly proxy?: { readonly user: string; readonly password: string };
}

/**
 * This slot's identity from the pool's secret, which the provisioner writes
 * before it starts the container; undefined if the slot has none yet.
 */
export const readCloudIdentity = async (
  arn: string,
  slot: number,
  client?: SecretsManagerClient,
): Promise<CloudIdentity | undefined> => {
  const value = await readJsonSecret(arn, client);
  const slots = (value.slots ?? {}) as Record<string, Record<string, unknown>>;
  const entry = slots[String(slot)];
  const proxy = value.proxy as Record<string, unknown> | undefined;
  return typeof entry?.token === "string" && typeof entry.workerId === "string"
    ? {
        token: entry.token,
        workerId: entry.workerId,
        ...(typeof proxy?.user === "string" &&
        typeof proxy.password === "string"
          ? { proxy: { user: proxy.user, password: proxy.password } }
          : {}),
      }
    : undefined;
};

/** Whether something answers on the proxy's port, within a few seconds. */
export const proxyReachable = (
  url: string,
  timeoutMs = 3000,
): Promise<boolean> =>
  new Promise((resolve) => {
    const u = new URL(url);
    const socket = connect({
      host: u.hostname,
      port: Number(u.port || 3128),
    });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"];

/**
 * While egress only logs, nothing Kado runs may depend on Squid: a task
 * restart or a bad deploy must not stop the pools. So every half minute
 * this checks the proxy, and while it can't be reached takes the proxy
 * names out of this process's environment, so git, npm and the agents
 * started from here go direct, as the security group still allows. They
 * come back once it answers. Enforcing never calls this: the security
 * group leaves no direct way, and runs wait for the proxy.
 */
export const followEgressProxy = async (args: {
  readonly url: string;
  readonly env: NodeJS.ProcessEnv;
  readonly reachable?: (url: string) => Promise<boolean>;
  readonly log?: (message: string) => void;
  readonly everyMs?: number;
}): Promise<{ check: () => Promise<boolean>; stop: () => void }> => {
  const reachable = args.reachable ?? proxyReachable;
  let up: boolean | undefined;
  const check = async () => {
    const now = await reachable(args.url);
    if (now === up) return now;
    up = now;
    for (const name of PROXY_NAMES) {
      if (now) args.env[name] = args.url;
      else delete args.env[name];
    }
    args.log?.(
      now
        ? "egress proxy answers again: logging through it"
        : "egress proxy can't be reached; egress only logs, so going direct",
    );
    return now;
  };
  await check();
  const timer = setInterval(() => void check(), args.everyMs ?? 30_000);
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
};

/**
 * The slot's identity, and the egress proxy set up for this process with
 * the pool's own credentials. The worker's AWS calls (Secrets Manager, and
 * Bedrock in the model proxy) never use the proxy: they go to the VPC's
 * endpoints, which only take this account's principals, and NO_PROXY
 * names them. So the secret is read directly, before the proxy is set.
 *
 * While egress only logs, the worker's own calls to the coordinator go
 * around the proxy too, and the proxy is followed (`followEgressProxy`),
 * so a Squid restart can't stop a pool. Enforcing, everything goes
 * through it and waits when it's down.
 */
export const startEgress = async (args: {
  readonly environment: CloudEnvironment;
  readonly slot: number;
  readonly client?: SecretsManagerClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly reachable?: (url: string) => Promise<boolean>;
  readonly log?: (message: string) => void;
}): Promise<{
  identity?: CloudIdentity;
  proxyUrl?: string;
  stop?: () => void;
}> => {
  const { environment, slot } = args;
  const identity = await readCloudIdentity(
    environment.tokenSecretArn,
    slot,
    args.client,
  );
  const proxy = environment.egressProxy;
  if (!proxy) return { identity };
  const proxyUrl = proxyUrlWith(proxy, identity?.proxy);
  const env = args.env ?? process.env;
  const noProxy = environment.egressEnforce
    ? environment.noProxy
    : [environment.noProxy, new URL(environment.coordinatorUrl).hostname]
        .filter(Boolean)
        .join(",");
  useEgressProxy(proxyUrl, noProxy, env);
  if (environment.egressEnforce) return { identity, proxyUrl };
  const { stop } = await followEgressProxy({
    url: proxyUrl,
    env,
    ...(args.reachable ? { reachable: args.reachable } : {}),
    ...(args.log ? { log: args.log } : {}),
  });
  return { identity, proxyUrl, stop };
};

/**
 * Names an agent credential may have. Anything that could redirect the worker
 * itself (AWS, Kado, PATH, HOME) is refused.
 */
const PROTECTED = /^(AWS_|KADO_|PATH$|HOME$|NODE_|BUN_)/;

export const agentEnvironment = (
  values: Record<string, unknown>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, string] =>
        /^[A-Z][A-Z0-9_]*$/.test(entry[0]) &&
        !PROTECTED.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].length > 0,
    ),
  );

/**
 * Kado's own agent credentials (an Anthropic API key, a Claude subscription
 * token, an OpenAI key, and so on). They stay in this process, for the
 * model proxy: they never go into the environment agents are started
 * from.
 */
export const loadAgentCredentials = async (
  arn: string | undefined,
  client?: SecretsManagerClient,
): Promise<Record<string, string>> => {
  if (!arn) return {};
  return agentEnvironment(await readJsonSecret(arn, client));
};

/**
 * What the model proxy forwards to and with which credentials: Bedrock
 * with this process's own AWS credentials when Claude Code uses Bedrock,
 * Anthropic's, OpenAI's and OpenRouter's APIs when there's a key for them,
 * and a keyed local model server. A provider not here has no route: a run
 * that needs one fails before it starts, naming it.
 */
export const modelUpstreams = (args: {
  readonly credentials: Record<string, string | undefined>;
  readonly env?: NodeJS.ProcessEnv;
  readonly aws?: () => Promise<AwsCredentials>;
  /** Mints a token from the worker's Google identity, for Gemini on Vertex. */
  readonly google?: () => Promise<string>;
  /**
   * A laptop's local model server, when it wants a key: the key stays
   * with the model proxy, and the agent gets the proxy's URL.
   */
  readonly local?: {
    readonly baseUrl: string;
    readonly api?: "openai" | "anthropic";
    readonly apiKey?: string;
  };
}): ModelUpstreams => {
  const env = args.env ?? process.env;
  const { credentials: c } = args;
  const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  return {
    ...(env.CLAUDE_CODE_USE_BEDROCK === "1" && region && args.aws
      ? { bedrock: { region, credentials: args.aws } }
      : {}),
    ...(c.ANTHROPIC_API_KEY || c.CLAUDE_CODE_OAUTH_TOKEN
      ? {
          anthropic: {
            ...(c.ANTHROPIC_API_KEY
              ? { apiKey: c.ANTHROPIC_API_KEY }
              : { oauthToken: c.CLAUDE_CODE_OAUTH_TOKEN }),
          },
        }
      : {}),
    ...(c.OPENAI_API_KEY ? { openai: { apiKey: c.OPENAI_API_KEY } } : {}),
    // OpenCode's OpenRouter models.
    ...(c.OPENROUTER_API_KEY
      ? { openrouter: { apiKey: c.OPENROUTER_API_KEY } }
      : {}),
    // Gemini through Vertex AI, with the worker's own Google identity.
    ...(env.GOOGLE_CLOUD_PROJECT && args.google
      ? {
          vertex: {
            project: env.GOOGLE_CLOUD_PROJECT,
            location: env.GOOGLE_CLOUD_LOCATION ?? "global",
            token: args.google,
          },
        }
      : {}),
    ...(args.local?.apiKey
      ? {
          local: {
            baseUrl: args.local.baseUrl,
            apiKey: args.local.apiKey,
            api: args.local.api ?? "openai",
          },
        }
      : {}),
  };
};

/**
 * This process's AWS credentials as the SDK finds them (the task role, on
 * a pool), for signing Bedrock calls in the model proxy.
 */
export const awsCredentials = (
  client: SecretsManagerClient = new SecretsManagerClient({}),
): (() => Promise<AwsCredentials>) => {
  const provider = client.config.credentials;
  return async () => {
    const found = await provider();
    return {
      accessKeyId: found.accessKeyId,
      secretAccessKey: found.secretAccessKey,
      ...(found.sessionToken ? { sessionToken: found.sessionToken } : {}),
    };
  };
};

/**
 * The agent's user in Kado's worker image, which sets KADO_AGENT_USER;
 * undefined anywhere else.
 */
export const agentSandbox = (
  env: NodeJS.ProcessEnv = process.env,
): AgentSandbox | undefined => {
  const user = env.KADO_AGENT_USER;
  if (!user) return undefined;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) {
    throw new Error(`KADO_AGENT_USER isn't a user name: ${user}`);
  }
  const browserUser = env.KADO_BROWSER_USER;
  if (browserUser && !/^[a-z_][a-z0-9_-]{0,31}$/.test(browserUser)) {
    throw new Error(`KADO_BROWSER_USER isn't a user name: ${browserUser}`);
  }
  const browser = browserUser
    ? {
        user: browserUser,
        home: env.KADO_BROWSER_HOME || `/home/${browserUser}`,
        ...(env.KADO_BROWSER_SECRETS_DIR
          ? { secretsDir: env.KADO_BROWSER_SECRETS_DIR }
          : {}),
        ...(env.KADO_BROWSER_OUTPUT_DIR
          ? { outputDir: env.KADO_BROWSER_OUTPUT_DIR }
          : {}),
      }
    : undefined;
  return {
    user,
    home: env.KADO_AGENT_HOME || `/home/${user}`,
    ...(browser ? { browser } : {}),
  };
};

export const cloudWorkerConfig = (args: {
  environment: CloudEnvironment;
  identity: CloudIdentity;
  machineName: string;
}): WorkerConfig => {
  const settings = args.environment.settings
    ? CloudSettings.parse(JSON.parse(args.environment.settings))
    : {};
  return {
    kind: "cloud",
    coordinatorUrl: args.environment.coordinatorUrl,
    workerId: args.identity.workerId,
    token: args.identity.token,
    machineName: args.machineName,
    // Cloud workers clone from the checkout each claim brings.
    repositories: {},
    agents: settings.agents,
    commitAuthor: { name: "Kado", email: "kado@localhost" },
    // Started for a role's own image: it takes only that role's work.
    ...(args.environment.image ? { image: args.environment.image } : {}),
  };
};

/**
 * The worker's log: readable JSON, except Kado's security lines
 * (`kado.guard`, `kado.decoy_hit`), which go out on one line each, with
 * the pool, so CloudWatch's metric filters can read them.
 */
export const workerLog =
  (pool?: string, out: (line: string) => void = console.log) =>
  (message: string, data?: Record<string, unknown>) => {
    if (!message.startsWith("kado.")) {
      out(JSON.stringify({ msg: message, ...data }, null, 2));
      return;
    }
    out(JSON.stringify({ msg: message, ...data, ...(pool ? { pool } : {}) }));
  };
