import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEnv,
  reapSandbox,
  sandboxedCommand,
  type AgentSandbox,
} from "@kado/agents";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";

/** The part of a repository's `.claude/settings.json` Kado reads. */
const ClaudeRepoSettings = z.object({
  permissions: z.object({ deny: z.unknown().optional() }).optional(),
});

/** `mise env --json`: variables by name. */
const MiseEnv = z.record(z.string(), z.unknown());

/** The part of a devcontainer.json Kado reads. */
const DevContainer = z.object({ postCreateCommand: z.unknown().optional() });

/**
 * Files a repository uses to say which tool versions it needs. mise reads
 * all of them.
 */
const VERSION_FILES = [
  "mise.toml",
  ".mise.toml",
  ".tool-versions",
  ".nvmrc",
  ".node-version",
  ".python-version",
  ".java-version",
  ".ruby-version",
  ".go-version",
  ".terraform-version",
];

/** A repository's own setup runs at most this long. */
const SETUP_TIMEOUT_MS = 20 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** Where a cloud worker keeps package caches: its ephemeral storage, not EFS. */
export const LOCAL_CACHE_DIR = join(tmpdir(), "kado-cache");

/** A repository's own cache folder under the pool's tool cache. */
export const repoCacheDir = (cacheRoot: string, repository: string) =>
  join(cacheRoot, "repos", ...repository.split("/"));

/**
 * Where tools and package caches live across tasks: a pool's EFS on a
 * cloud worker, kept across tasks and containers.
 *
 * Tool versions (mise) are shared by the pool, so each is downloaded once.
 * Package caches (npm, bun, pip, uv, Go, Gradle, Maven, corepack) are the
 * repository's own when one is given: whatever a run leaves in them, such
 * as a tampered tarball, is met again only by that repository's runs, not
 * by every repository the pool serves.
 *
 * EFS charges per GB read or written, and an install moves gigabytes, so on
 * a cloud worker the package caches and mise's download cache go to
 * `localCache` (the container's ephemeral storage) instead. Warm containers
 * still reuse them; only the installed tool versions stay on EFS.
 */
export const toolEnv = (
  cacheRoot: string,
  repoCache: string = cacheRoot,
  localCache?: string,
): Record<string, string> => ({
  MISE_DATA_DIR: join(cacheRoot, "mise"),
  MISE_CACHE_DIR: localCache
    ? join(localCache, "mise-cache")
    : join(cacheRoot, "mise-cache"),
  MISE_YES: "1",
  // Versions from .nvmrc, .python-version and the like count too.
  MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS:
    "node,python,java,ruby,go,terraform",
  npm_config_cache: join(localCache ?? repoCache, "npm"),
  BUN_INSTALL_CACHE_DIR: join(localCache ?? repoCache, "bun"),
  PIP_CACHE_DIR: join(localCache ?? repoCache, "pip"),
  UV_CACHE_DIR: join(localCache ?? repoCache, "uv"),
  GOMODCACHE: join(localCache ?? repoCache, "go", "mod"),
  GOCACHE: join(localCache ?? repoCache, "go", "build"),
  GRADLE_USER_HOME: join(localCache ?? repoCache, "gradle"),
  COREPACK_HOME: join(localCache ?? repoCache, "corepack"),
  PATH: `${join(cacheRoot, "mise", "shims")}:${process.env.PATH ?? ""}`,
});

/** A folder on local disk the agent's user may write to (not on EFS). */
const openDir = async (dir: string) => {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o777).catch(() => undefined);
};

/**
 * Maven and Clojure keep their downloads in ~/.m2, which has no variable:
 * point it at the task repository's cache. The agent's home starts afresh
 * each run (resetAgentHome), so the link is made each run.
 */
const linkMaven = async (cache: string, home = homedir()) => {
  const m2 = join(home, ".m2");
  if (existsSync(m2)) return;
  await mkdir(join(cache, "m2"), { recursive: true });
  await symlink(join(cache, "m2"), m2).catch(() => undefined);
};

/**
 * The agent's home, started afresh before every run from the image's
 * skeleton (KADO_AGENT_SKELETON): a run could otherwise leave settings
 * that steer later runs, including QA runs with logins, such as
 * ~/.claude/settings.json hooks, CLAUDE.md, .bashrc, .npmrc or .gitconfig.
 * Run as the agent's user, who owns everything in it. The only thing a run
 * gets back is its own saved session, which the worker imports afterwards.
 * Without a skeleton (outside Kado's image) nothing is done.
 */
export const resetAgentHome = async (args: {
  readonly sandbox: AgentSandbox;
  readonly skeleton?: string;
  readonly signal?: AbortSignal;
}): Promise<boolean> => {
  const skeleton = args.skeleton ?? process.env.KADO_AGENT_SKELETON;
  if (!skeleton || !existsSync(skeleton)) return false;
  const signal = args.signal ?? new AbortController().signal;
  // The worker writes into the agent's home too, as its own user: a probe
  // such as `codex --version` (CODEX_HOME/tmp) and a restored session
  // (~/.claude/projects). The agent's user can't chmod or empty those, so
  // the worker takes its own files away first. Best effort: whatever is
  // left, the reset below reports.
  await run(
    "/bin/sh",
    [
      "-c",
      'find "$1" -mindepth 1 -user "$(id -u)" -prune -exec rm -rf {} + 2>/dev/null; exit 0',
      "kado-reset-worker-files",
      args.sandbox.home,
    ],
    { cwd: "/", env: {}, signal, timeoutMs: 120_000 },
  );
  const script = [
    "set -e",
    'home="$1"; skeleton="$2"',
    // Whatever modes the last run left, its owner can take it all away.
    'chmod -R u+rwX "$home"',
    'find "$home" -mindepth 1 -maxdepth 1 -exec rm -rf {} +',
    'cp -R -p "$skeleton"/. "$home"/',
    // The agent's own global git config, so every git process it starts
    // (a repo's own scripts with a scrubbed environment too) trusts the
    // checkouts, which the worker made.
    'git config --file "$home/.gitconfig" --add safe.directory "*"',
  ].join("\n");
  const done = await run(
    "/bin/sh",
    ["-c", script, "kado-reset-home", args.sandbox.home, skeleton],
    {
      cwd: "/",
      env: {},
      signal,
      timeoutMs: 120_000,
      sandbox: args.sandbox,
    },
  );
  if (done.code !== 0) {
    throw new Error(
      `couldn't start the agent's home afresh (exit ${done.code}): ${done.tail}`,
    );
  }
  return true;
};

export interface Prepared {
  /** Added to the agent's environment; PATH goes in `path` instead. */
  readonly env: Record<string, string>;
  /** Folders to put first on the agent's PATH, such as mise's shims. */
  readonly path: ReadonlyArray<string>;
  /** What happened, for the agent's prompt. */
  readonly lines: ReadonlyArray<string>;
  /** Commands the repositories' own Claude Code settings deny. */
  readonly denied: ReadonlyArray<string>;
}

/**
 * The shell commands a repository's committed `.claude/settings.json` denies,
 * such as `rm` or `git clean -f`. Deny rules hold even when Kado runs the
 * agent with permissions bypassed, so the agent hears them up front.
 */
export const deniedCommands = async (dir: string): Promise<Array<string>> => {
  const raw = await readFile(
    join(dir, ".claude", "settings.json"),
    "utf8",
  ).catch(() => undefined);
  if (!raw) return [];
  let deny: unknown;
  try {
    deny = ClaudeRepoSettings.parse(JSON.parse(raw)).permissions?.deny;
  } catch {
    return [];
  }
  if (!Array.isArray(deny)) return [];
  const commands = deny.flatMap((rule) => {
    const match =
      typeof rule === "string" ? /^Bash\((.+)\)$/.exec(rule.trim()) : null;
    const command = match?.[1].replace(/(:\*|\s+\*|\*)$/, "").trim();
    return command ? [command] : [];
  });
  return [...new Set(commands)];
};

/** The agent's PATH: Kado's own commands, then the tools, then the system. */
export const agentPath = (
  prepared: Pick<Prepared, "path">,
  extra: ReadonlyArray<string>,
  system = process.env.PATH ?? "",
) => [...extra, ...prepared.path, system].filter(Boolean).join(":");

/**
 * Get the workspace's repositories ready before the agent starts: the tool
 * versions each one names, then its own setup. Nothing here fails the run;
 * whatever didn't work is told to the agent, which can carry on or fix it.
 */
export const prepareEnvironment = async (args: {
  /** The task's repository first, then the workspace's others. */
  readonly repositories: ReadonlyArray<{ name: string; dir: string }>;
  /** Shared tool cache (a cloud worker's EFS); absent on a laptop. */
  readonly cacheRoot?: string;
  /**
   * Local disk for package caches and mise's download cache, kept off the
   * shared tool cache because EFS bills per GB moved. Cloud workers only.
   */
  readonly localCacheRoot?: string;
  /** The folder holding every repository of the workspace. */
  readonly workspaceDir: string;
  /** Run repositories' own setup; cloud workers do, laptops opt in. */
  readonly runSetup: boolean;
  readonly signal: AbortSignal;
  readonly log: (message: string, data?: Record<string, JsonValue>) => void;
  /**
   * Run the tools and setup as this user, with the agent's environment:
   * a repository's setup is its own code, as untrusted as the agent.
   */
  readonly sandbox?: AgentSandbox;
}): Promise<Prepared> => {
  const cacheRoot = args.cacheRoot;
  const repoCache = (name: string) =>
    cacheRoot ? repoCacheDir(cacheRoot, name) : undefined;
  // The agent's caches are the task repository's.
  const taskCache = repoCache(args.repositories[0]?.name ?? "");
  const localRoot = args.localCacheRoot;
  const localCache = (name: string) =>
    localRoot ? repoCacheDir(localRoot, name) : undefined;
  const taskLocal = localCache(args.repositories[0]?.name ?? "");
  const env: Record<string, string> = cacheRoot
    ? toolEnv(
        cacheRoot,
        args.repositories.length ? taskCache : cacheRoot,
        args.repositories.length ? taskLocal : localRoot,
      )
    : {};
  if (cacheRoot) {
    await mkdir(join(cacheRoot, "mise"), { recursive: true });
    if (localRoot) await openDir(localRoot);
    await linkMaven(
      (args.repositories.length ? taskLocal : localRoot) ??
        (args.repositories.length ? taskCache! : cacheRoot),
      args.sandbox?.home,
    );
  }
  const sandbox = args.sandbox ? { sandbox: args.sandbox } : {};
  const lines: Array<string> = [];
  const mise = await run("mise", ["--version"], {
    cwd: process.cwd(),
    env,
    signal: args.signal,
    timeoutMs: 10_000,
    ...sandbox,
  });
  const haveMise = mise.code === 0;

  let toolVars: Record<string, string> = {};
  for (const [index, repo] of args.repositories.entries()) {
    const cache = repoCache(repo.name);
    const local = localCache(repo.name);
    const repoEnv = {
      ...env,
      ...(cacheRoot && cache
        ? {
            ...toolEnv(cacheRoot, cache, local),
            KADO_CACHE: local ?? cache,
          }
        : {}),
      // The repository's own mise config is trusted: it's the code under
      // work, which the agent runs anyway.
      MISE_TRUSTED_CONFIG_PATHS: repo.dir,
    };
    if (repoEnv.KADO_CACHE) {
      await mkdir(repoEnv.KADO_CACHE, { recursive: true });
      // Local disk isn't an access point: the agent's user needs to write.
      if (local) await openDir(local);
    }

    const versionFiles = VERSION_FILES.filter((f) =>
      existsSync(join(repo.dir, f)),
    );
    if (haveMise && versionFiles.length) {
      const installed = await run("mise", ["install"], {
        cwd: repo.dir,
        env: repoEnv,
        signal: args.signal,
        timeoutMs: INSTALL_TIMEOUT_MS,
        ...sandbox,
      });
      lines.push(
        installed.code === 0
          ? `- ${repo.name}: installed the tool versions in ${versionFiles.join(", ")} with mise.`
          : `- ${repo.name}: \`mise install\` failed (${versionFiles.join(", ")}):\n${indent(installed.tail)}`,
      );
      args.log("environment tools", {
        repository: repo.name,
        files: versionFiles,
        code: installed.code,
      });
      // What mise sets for the task's repository beyond PATH, such as
      // JAVA_HOME for a pinned JDK, which Maven, Gradle and Clojure read.
      if (index === 0 && installed.code === 0) {
        toolVars = await miseEnv(repo.dir, repoEnv, args.signal, args.sandbox);
      }
    }

    if (!args.runSetup) continue;
    const setup = await setupOf(repo.dir);
    if (!setup) continue;
    const ran = await run(setup.command, setup.args, {
      cwd: repo.dir,
      env: {
        ...repoEnv,
        KADO_REPOSITORY: repo.name,
        KADO_WORKSPACE: args.workspaceDir,
      },
      signal: args.signal,
      timeoutMs: SETUP_TIMEOUT_MS,
      ...sandbox,
    });
    lines.push(
      ran.code === 0
        ? `- ${repo.name}: ran its setup (${setup.from}).`
        : `- ${repo.name}: its setup (${setup.from}) failed${ran.timedOut ? " (timed out)" : ""}; fix what you need before relying on it:\n${indent(ran.tail)}`,
    );
    args.log("environment setup", {
      repository: repo.name,
      from: setup.from,
      code: ran.code,
    });
  }
  const denied = new Set<string>();
  for (const repo of args.repositories) {
    for (const command of await deniedCommands(repo.dir)) denied.add(command);
  }
  const { PATH: _path, ...rest } = env;
  return {
    env: { ...rest, ...toolVars },
    path: args.cacheRoot ? [join(args.cacheRoot, "mise", "shims")] : [],
    lines,
    denied: [...denied],
  };
};

/** The variables mise sets in a folder, except PATH. */
const miseEnv = async (
  dir: string,
  env: Record<string, string>,
  signal: AbortSignal,
  sandbox?: AgentSandbox,
): Promise<Record<string, string>> => {
  const out = await run("mise", ["env", "--json"], {
    cwd: dir,
    env,
    signal,
    timeoutMs: 30_000,
    keepAll: true,
    ...(sandbox ? { sandbox } : {}),
  });
  if (out.code !== 0) return {};
  try {
    const vars = MiseEnv.parse(JSON.parse(out.output));
    return Object.fromEntries(
      Object.entries(vars).filter(
        (entry): entry is [string, string] =>
          entry[0] !== "PATH" && typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
};

/**
 * A repository's setup: `.kado/setup.sh`, or else its devcontainer's
 * `postCreateCommand` (a string, a list, or named commands run in turn).
 */
export const setupOf = async (
  dir: string,
): Promise<
  { command: string; args: Array<string>; from: string } | undefined
> => {
  if (existsSync(join(dir, ".kado", "setup.sh"))) {
    return {
      command: "bash",
      args: [".kado/setup.sh"],
      from: ".kado/setup.sh",
    };
  }
  for (const path of [
    ".devcontainer/devcontainer.json",
    ".devcontainer.json",
  ]) {
    if (!existsSync(join(dir, path))) continue;
    let config: z.infer<typeof DevContainer>;
    try {
      config = DevContainer.parse(
        JSON.parse(stripJsonComments(await readFile(join(dir, path), "utf8"))),
      );
    } catch {
      return undefined;
    }
    const command = config.postCreateCommand;
    const from = `${path} postCreateCommand`;
    if (typeof command === "string" && command.trim()) {
      return { command: "sh", args: ["-c", command], from };
    }
    if (Array.isArray(command) && command.length) {
      return {
        command: "sh",
        args: ["-c", command.map((part) => shellQuote(String(part))).join(" ")],
        from,
      };
    }
    if (command && typeof command === "object") {
      const steps = Object.values(command as Record<string, unknown>).map(
        (step) =>
          Array.isArray(step)
            ? step.map((part) => shellQuote(String(part))).join(" ")
            : String(step),
      );
      if (steps.length) {
        return { command: "sh", args: ["-c", steps.join(" && ")], from };
      }
    }
  }
  return undefined;
};

/** devcontainer.json allows comments and trailing commas. */
const stripJsonComments = (text: string) =>
  text
    .replace(
      /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (_m: string, s: string | undefined) => s ?? "",
    )
    .replace(/,(\s*[}\]])/g, "$1");

const shellQuote = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

/** Run a command; its exit code and the end of its output. */
const run = (
  command: string,
  args: ReadonlyArray<string>,
  opts: {
    cwd: string;
    env: Record<string, string>;
    signal: AbortSignal;
    timeoutMs: number;
    /** Keep all of stdout, for output to parse. */
    keepAll?: boolean;
    sandbox?: AgentSandbox;
  },
): Promise<{ code: number; tail: string; timedOut: boolean; output: string }> =>
  new Promise((resolve) => {
    let output = "";
    let stdout = "";
    let timedOut = false;
    let child;
    try {
      if (opts.sandbox) {
        // The agent's allowlisted environment, as the agent's user.
        const env = agentEnv({
          env: opts.env,
          sandbox: opts.sandbox,
          passCredentials: false,
        });
        const sandboxed = sandboxedCommand(
          opts.sandbox,
          command,
          args,
          env.PATH,
        );
        child = spawn(sandboxed.bin, sandboxed.argv, {
          cwd: opts.cwd,
          env,
          signal: opts.signal,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } else {
        child = spawn(command, [...args], {
          cwd: opts.cwd,
          env: { ...process.env, ...opts.env },
          signal: opts.signal,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
    } catch (error) {
      resolve({ code: 127, tail: String(error), timedOut: false, output: "" });
      return;
    }
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4_000);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (opts.keepAll) stdout += chunk.toString("utf8");
      keep(chunk);
    });
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, opts.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: 127,
        tail: `${output}\n${error.message}`.trim(),
        timedOut,
        output: stdout,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const result = {
        code: code ?? 1,
        tail: output.trim().split("\n").slice(-20).join("\n"),
        timedOut,
        output: stdout,
      };
      // A setup step that failed or ran out of time may have left its
      // children running as the agent's user; none outlive it. One that
      // worked may have started a service the run needs, so it's left.
      if (opts.sandbox && (result.code !== 0 || timedOut)) {
        void reapSandbox(opts.sandbox).then(() => resolve(result));
      } else {
        resolve(result);
      }
    });
  });
