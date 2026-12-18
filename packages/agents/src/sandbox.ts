import { spawn } from "node:child_process";
import { DECOY_ENV, isDecoy } from "@kado/protocol";

/**
 * The dedicated unprivileged user the QA browser (Playwright MCP + Chromium)
 * runs as inside Kado's worker image, separate from both `node` (the worker)
 * and `agent`. `outputDir` is the shared screenshots root (writable by
 * `browser`, readable by `agent` and `node`).
 */
export interface BrowserSandbox {
  readonly user: string;
  readonly home: string;
  /** Worker-owned (`node:browser 2750`) parent folder for per-run qa-secrets.env. */
  readonly secretsDir?: string;
  /** Worker-owned (`node:browser 2755`) parent folder for per-run screenshots. */
  readonly outputDir?: string;
  readonly sudo?: string;
}

/**
 * The unprivileged user an agent runs as inside Kado's worker image, apart
 * from the worker. The worker stays `node`; the agent can't read the
 * worker's config, journal or state, or the worker's own environment in
 * /proc, because those belong to another user. `home` is the agent's HOME.
 */
export interface AgentSandbox {
  readonly user: string;
  readonly home: string;
  /**
   * Dedicated OS user for the QA browser (Playwright MCP), separate from both
   * the worker (`node`) and `agent`.
   */
  readonly browser?: BrowserSandbox;
  /**
   * sudo, by absolute path: the agent can write to folders on its own
   * PATH (the tool cache's shims), so the worker never looks sudo up there.
   * Tests point it at a stand-in.
   */
  readonly sudo?: string;
}

/** Where the image's sudo is. */
export const SUDO = "/usr/bin/sudo";

/**
 * An egress proxy's settings, in both spellings tools read. Set on the
 * worker (Phase 3's Squid), they reach the agent too.
 */
export const PROXY_ENV_NAMES: ReadonlyArray<string> = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
].flatMap((n) => [n, n.toLowerCase()]);

/**
 * The only names an agent inherits from the worker's environment. Anything
 * else (Kado's own settings, model keys, the task role's credentials URI)
 * stays with the worker. The proxy names are here so an egress proxy set on
 * the worker reaches the agent too.
 */
export const AGENT_ENV_NAMES: ReadonlyArray<string> = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "HOSTNAME",
  // The image's own toolchain settings.
  "NODE_VERSION",
  "YARN_VERSION",
  "JAVA_HOME",
  "COREPACK_ENABLE_DOWNLOAD_PROMPT",
  "MISE_YES",
  "PLAYWRIGHT_BROWSERS_PATH",
  "PLAYWRIGHT_MCP_NO_SANDBOX",
  "KADO_PLAYWRIGHT_MCP",
  // Where the agents keep their sessions, shared with the worker so it can
  // save and restore them.
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  // Which model, never how to pay for it.
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  // An egress proxy, when the worker has one.
  ...PROXY_ENV_NAMES,
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
];

/** Prefixes an agent inherits: locale and XDG folders. */
const AGENT_ENV_PREFIXES = ["LC_", "XDG_"];

/**
 * Names an agent never gets, even when Kado's own code sets them for the
 * run: the task role's credentials and metadata endpoints, AWS keys, other
 * clouds' credentials, GitHub tokens (the agent's gh gets its read-only
 * token through its own wrapper), and every KADO_ variable except the ones
 * the agent's own tools read.
 */
export const NEVER_TO_AGENT =
  /^(AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN|BEARER_TOKEN_.*|CONTAINER_.*|WEB_IDENTITY_TOKEN_FILE|ROLE_ARN|ROLE_SESSION_NAME|PROFILE|SHARED_CREDENTIALS_FILE|CONFIG_FILE)|ECS_CONTAINER_METADATA_URI.*|AZURE_.*|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_OAUTH_ACCESS_TOKEN|GOOGLE_API_KEY|GOOGLE_CLOUD_API_KEY|GEMINI_API_KEY|CLOUDSDK_AUTH_.*|CLOUDSDK_CONFIG|GH_TOKEN|GITHUB_TOKEN|KADO_(?!URL$|NOTES_TOKEN$|PLAYWRIGHT_MCP$|CACHE$|REPOSITORY$|WORKSPACE$).*)$/;

/**
 * Model credentials an agent finds in the environment of a machine that
 * has no model proxy: a developer's own key on their computer. Behind the
 * proxy these stay with the worker.
 */
export const MODEL_CREDENTIALS: ReadonlyArray<string> = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];

/**
 * The agent's environment, built from the allowlist rather than the
 * worker's whole environment: the allowed names from `base`, then what
 * Kado sets for this run, minus anything in NEVER_TO_AGENT. With
 * `passCredentials` (no model proxy, as on a developer's own computer) the
 * model keys in `base` go along too.
 */
export const agentEnv = (args: {
  readonly base?: NodeJS.ProcessEnv;
  readonly env?: Record<string, string>;
  readonly sandbox?: AgentSandbox;
  readonly passCredentials?: boolean;
}): Record<string, string> => {
  const base = args.base ?? process.env;
  const allowed = new Set([
    ...AGENT_ENV_NAMES,
    ...(args.passCredentials ? MODEL_CREDENTIALS : []),
  ]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (
      allowed.has(name) ||
      AGENT_ENV_PREFIXES.some((p) => name.startsWith(p))
    ) {
      out[name] = value;
    }
  }
  Object.assign(out, args.env);
  if (args.sandbox) {
    out.HOME = args.sandbox.home;
    out.USER = args.sandbox.user;
    out.LOGNAME = args.sandbox.user;
    // The worktrees belong to the worker; git refuses a repository owned
    // by another user unless told it's safe. Set through the environment,
    // which git counts as command-line config.
    // No automatic gc: it would repack and rewrite packed-refs in the
    // clone's git folder, which is the worker's alone.
    const count = Number(out.GIT_CONFIG_COUNT ?? 0);
    const settings: Array<[string, string]> = [
      ["safe.directory", "*"],
      ["gc.auto", "0"],
      ["maintenance.auto", "false"],
    ];
    settings.forEach(([key, value], i) => {
      out[`GIT_CONFIG_KEY_${count + i}`] = key;
      out[`GIT_CONFIG_VALUE_${count + i}`] = value;
    });
    out.GIT_CONFIG_COUNT = String(count + settings.length);
  }
  for (const name of Object.keys(out)) {
    // The run's decoy goes through, and only a decoy: a real value under
    // its name never does.
    if (name === DECOY_ENV && isDecoy(out[name])) continue;
    if (NEVER_TO_AGENT.test(name)) delete out[name];
  }
  return withLocalNoProxy(out);
};

/**
 * Metadata hosts, which never go on the agent's NO_PROXY: the worker's own
 * NO_PROXY lists them so its AWS SDK reaches the task credentials, but a
 * proxy-aware tool of the agent's should send them to the egress proxy,
 * which refuses them.
 */
const METADATA_NO_PROXY =
  /^(169\.254\.\d{1,3}\.\d{1,3}|\[?fd00:ec2::254\]?|metadata(\.google\.internal)?)$/i;

/**
 * The agent's NO_PROXY: never a metadata host, and with an egress proxy
 * set, the model proxy on localhost is still reached directly.
 */
export const withLocalNoProxy = (
  env: Record<string, string>,
): Record<string, string> => {
  const proxied =
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  const given = env.NO_PROXY ?? env.no_proxy;
  if (!proxied && given === undefined) return env;
  const listed = (given ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h && !METADATA_NO_PROXY.test(h));
  const local = proxied ? ["127.0.0.1", "localhost", "::1"] : [];
  const value = [...new Set([...listed, ...local])].join(",");
  return { ...env, NO_PROXY: value, no_proxy: value };
};

/**
 * Minimal allowlist of environment names for the QA browser (Playwright MCP +
 * Chromium): only locale, browser paths, proxy settings, and TLS roots — never
 * worker credentials, AWS/ECS vars, model keys, or KADO_* secrets.
 */
export const BROWSER_ENV_NAMES: ReadonlyArray<string> = [
  "PATH",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "PLAYWRIGHT_BROWSERS_PATH",
  "PLAYWRIGHT_MCP_NO_SANDBOX",
  ...PROXY_ENV_NAMES,
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
];

/**
 * Builds a sanitized environment for the QA browser process, stripping worker
 * credentials, model keys, and cloud metadata NO_PROXY entries.
 */
export const browserEnv = (args: {
  readonly base?: NodeJS.ProcessEnv;
  readonly sandbox?: BrowserSandbox;
}): Record<string, string> => {
  const base = args.base ?? process.env;
  const allowed = new Set(BROWSER_ENV_NAMES);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (
      allowed.has(name) ||
      AGENT_ENV_PREFIXES.some((p) => name.startsWith(p))
    ) {
      out[name] = value;
    }
  }
  if (args.sandbox) {
    out.HOME = args.sandbox.home;
    out.USER = args.sandbox.user;
    out.LOGNAME = args.sandbox.user;
  }
  for (const name of Object.keys(out)) {
    if (NEVER_TO_AGENT.test(name)) delete out[name];
  }
  return withLocalNoProxy(out);
};

/**
 * Starts the command as the sandbox user. The worker runs as an ordinary
 * user and can't change uid itself, so it goes through sudo, which the
 * image allows for this one target user only. `-E` keeps the environment
 * the worker built (the image's sudoers rule has SETENV for this); sudo
 * still resets PATH, so a small shell sets it back, along with a umask
 * that leaves new files group-writable for the worker, which shares the
 * agent's group.
 */
export const sandboxedCommand = (
  sandbox: AgentSandbox,
  bin: string,
  argv: ReadonlyArray<string>,
  path: string | undefined,
): { bin: string; argv: Array<string> } => ({
  bin: sandbox.sudo ?? SUDO,
  argv: [
    "-n",
    "-E",
    "-u",
    sandbox.user,
    "--",
    "/bin/sh",
    "-c",
    'umask 002; PATH="$1"; export PATH; shift; exec "$@"',
    "kado-agent",
    path ?? "/usr/local/bin:/usr/bin:/bin",
    bin,
    ...argv,
  ],
});

/** Runs a command and resolves with its exit code; 127 when it can't start. */
export type ExitCodeOf = (
  bin: string,
  argv: ReadonlyArray<string>,
) => Promise<number>;

const exitCodeOf: ExitCodeOf = (bin, argv) =>
  new Promise((resolve) => {
    try {
      const child = spawn(bin, [...argv], { stdio: "ignore" });
      child.on("error", () => resolve(127));
      child.on("close", (code) => resolve(code ?? 1));
    } catch {
      resolve(127);
    }
  });

/** How many times reapSandbox kills before giving up. */
const REAP_ROUNDS = 20;

/**
 * Stops whatever the agent's user has running (a dev server, a watcher, a
 * child sudo didn't pass a kill to, a process that forked while the last
 * pass ran): the worker can't signal another user's processes, so it asks
 * sudo to, as that user. It kills and looks again until `pgrep` finds
 * none, up to a bound. A process that outlived a run could read the next
 * run's command lines, files and logins, so the worker reaps when a run
 * starts, when it ends and after setup, not only when the agent exits.
 * Resolves with whether none are left.
 */
export const reapSandbox = async (
  sandbox: AgentSandbox,
  opts: {
    readonly run?: ExitCodeOf;
    readonly rounds?: number;
    readonly pauseMs?: number;
  } = {},
): Promise<boolean> => {
  const run = opts.run ?? exitCodeOf;
  const sudo = sandbox.sudo ?? SUDO;
  for (let round = 0; round < (opts.rounds ?? REAP_ROUNDS); round++) {
    // pgrep exits 1 when nothing matches. Any other failure means it
    // couldn't look, and the kill is tried once anyway.
    const found = await run("pgrep", ["-u", sandbox.user]);
    if (found === 1) return true;
    await run(sudo, [
      "-n",
      "-u",
      sandbox.user,
      "--",
      "pkill",
      "-KILL",
      "-u",
      sandbox.user,
    ]);
    if (found !== 0) return false;
    await new Promise((resolve) => {
      setTimeout(resolve, opts.pauseMs ?? 50);
    });
  }
  return false;
};

/**
 * Cloud instance metadata services: AWS, Google Cloud and Azure all answer
 * on the first, and AWS also on the second on IPv6 instances.
 */
export const INSTANCE_METADATA: ReadonlyArray<string> = [
  "169.254.169.254",
  "fd00:ec2::254",
];

/**
 * Which instance metadata address, if any, answers the agent's user. It
 * asks as the agent, through sudo like a run, with plain HTTP (never a
 * proxy) and a short timeout; any answer at all counts, since an instance
 * role's credentials are a request or two further. On Fargate and a laptop
 * nothing answers. On a VM it must be blocked for the agent (docs/security.md,
 * "Cloud credentials"). Rejects when the check itself can't run.
 */
export const instanceMetadataAnswers = (
  sandbox: AgentSandbox,
  opts: {
    readonly timeoutMs?: number;
    readonly runtime?: string;
    readonly hosts?: ReadonlyArray<string>;
    /** Tests point it at a local server. */
    readonly port?: number;
  } = {},
): Promise<string | undefined> => {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const hosts = opts.hosts ?? INSTANCE_METADATA;
  const port = opts.port ?? 80;
  const script = `
const hosts = ${JSON.stringify(hosts)};
const ac = new AbortController();
const signal = AbortSignal.any([AbortSignal.timeout(${timeoutMs}), ac.signal]);
Promise.any(
  hosts.map(async (host) => {
    const h = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
    const res = await fetch("http://" + h + ":${port}/", { signal });
    await res.body?.cancel().catch(() => {});
    return host;
  }),
)
  .then((host) => { ac.abort(); process.stdout.write(host); })
  .catch(() => {});`;
  const env = agentEnv({ base: process.env, sandbox });
  for (const name of PROXY_ENV_NAMES) delete env[name];
  const cmd = sandboxedCommand(
    sandbox,
    opts.runtime ?? process.execPath,
    ["-e", script],
    env.PATH,
  );
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const child = spawn(cmd.bin, cmd.argv, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (b: Buffer) => (out += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => (err += b.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `couldn't check instance metadata as ${sandbox.user} (exit ${code}): ${err.trim().slice(-300)}`,
          ),
        );
        return;
      }
      resolve(out.trim() || undefined);
    });
  });
};
