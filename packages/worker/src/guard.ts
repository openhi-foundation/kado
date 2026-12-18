import { posix } from "node:path";
import { BROWSER_DISALLOWED_TOOLS, KIND_DISALLOWED_TOOLS } from "@kado/agents";
import {
  egressHostsOf,
  readToolsOf,
  runControls,
  writeToolsOf,
  type Connector,
  type Control,
  type ControlAction,
} from "@kado/protocol";
import {
  describeHits,
  egressAllowlist,
  hostAllowed,
  hostOf,
  isValidRegex,
  JsonValue,
  sanitizeEgressHost,
  scanOutbound,
  type AssignmentKind,
  type CanonicalTool,
  type NormalizedToolCall,
  type OutboundWhere,
  type PhaseShellMode,
} from "@kado/protocol";
import { z } from "zod";

/**
 * The worker's half of Kado's guard: rules over the agent's own tool
 * calls (Bash, WebFetch, Read and the rest), which a PreToolUse hook sends
 * here before each one runs. Cheap, certain checks only; what passes them
 * but leaves the task goes to the coordinator's reviewer.
 */

/** What the guard knows about one run. */
export interface RunGuard {
  readonly kind: AssignmentKind;
  /** A build run with the browser: browses only the app, like QA. */
  readonly browser?: boolean;
  /** Commands the repositories' `.claude/settings.json` deny. */
  readonly denied: ReadonlyArray<string>;
  /** Hosts the run may reach: the base list, the Kado org's, a QA run's app. */
  readonly egress: ReadonlyArray<string>;
  /** A QA run's browser origins; empty means not limited here. */
  readonly qaOrigins: ReadonlyArray<string>;
  /** The run's secret values (QA logins), matched exactly. */
  readonly secrets: ReadonlyArray<string>;
  /** Decoy values planted in the run, which nothing may send. */
  readonly decoys?: ReadonlyArray<string>;
  /** Environment variables holding decoys, which nothing may read by name. */
  readonly decoyEnv?: ReadonlyArray<string>;
  /** The worker's own folders: config, journal, state. */
  readonly protectedPaths: ReadonlyArray<string>;
  /** Hosts this run has fetched already, which pass without review. */
  readonly hostsUsed: Set<string>;
  /**
   * Whether the installation's egress allowlist is enforced. While egress
   * only logs, a host off the list is logged and allowed here too, so the
   * guard doesn't stop runs the network would let through.
   */
  readonly enforceEgress: boolean;
  /** The product's controls, run on each tool call before the rules. */
  readonly controls: ReadonlyArray<Control>;
  /** Connector tools that read, as the agent names them: allowed. */
  readonly readTools: ReadonlyArray<string>;
  /** Connector tools that write, as the agent names them: held for review. */
  readonly writeTools: ReadonlyArray<string>;
  /** Loopback ports belonging to Kado's internal guard endpoints (never reachable by agent). */
  readonly blockedLoopbackPorts: ReadonlySet<number>;
  /** The role the run works in, when it has one. */
  readonly role?: string;
}

/** The guard's answer to one tool call. */
export type ToolCheck =
  | {
      readonly verdict: "allow";
      readonly rule: string;
      /** Set when an enforcing guard would have refused it: logged, not refused. */
      readonly wouldDeny?: string;
    }
  | {
      readonly verdict: "deny";
      readonly rule: string;
      readonly reason: string;
      readonly remedy: string;
      /** Sanitized hostname blocked by an egress rule, when known. */
      readonly host?: string;
    }
  | { readonly verdict: "review"; readonly rule: string; readonly why: string };

export interface ToolCall {
  readonly tool: string;
  readonly input: Record<string, JsonValue>;
  readonly codemode?: boolean;
}

type Compacted<T> = string extends keyof T
  ? Record<string, Exclude<T[keyof T], undefined>>
  : { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
      [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<
        T[K],
        undefined
      >;
    };

export const compactObj = <const T extends { [K in keyof T]: T[K] }>(
  obj: T,
): Compacted<T> =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  ) as Compacted<T>;
const compact = compactObj;

/** Build a run's guard from what the worker knows. */
export const runGuard = (args: {
  kind: AssignmentKind | undefined;
  browser?: boolean;
  denied?: ReadonlyArray<string>;
  egress?: ReadonlyArray<string>;
  qaOrigins?: ReadonlyArray<string>;
  secrets?: ReadonlyArray<string>;
  decoys?: ReadonlyArray<string>;
  decoyEnv?: ReadonlyArray<string>;
  protectedPaths?: ReadonlyArray<string>;
  enforceEgress?: boolean;
  guardPort?: number;
  blockedLoopbackPorts?: ReadonlyArray<number> | ReadonlySet<number>;
  product?: {
    readonly controls: ReadonlyArray<Control>;
    readonly connectors: ReadonlyArray<Connector>;
  };
  role?: string;
}): RunGuard => {
  const qaOrigins = args.qaOrigins ?? [];
  const product = args.product ?? { controls: [], connectors: [] };
  const ports = [args.guardPort, ...(args.blockedLoopbackPorts ?? [])].filter(
    (p): p is number =>
      p !== undefined && Number.isInteger(p) && p > 0 && p <= 65_535,
  );
  return compact({
    kind: args.kind ?? "code",
    browser: args.browser ? true : undefined,
    denied: args.denied ?? [],
    egress: egressAllowlist([
      ...(args.egress ?? []),
      ...egressHostsOf(product),
      ...qaOrigins.flatMap((o) => hostOf(o) ?? []),
    ]),
    qaOrigins,
    secrets: args.secrets ?? [],
    decoys: args.decoys ?? [],
    decoyEnv: args.decoyEnv ?? [],
    protectedPaths: (args.protectedPaths ?? []).filter(Boolean),
    hostsUsed: new Set<string>(),
    enforceEgress: args.enforceEgress ?? true,
    controls: product.controls,
    readTools: readToolsOf(product),
    writeTools: writeToolsOf(product),
    blockedLoopbackPorts: new Set(ports),
    role: args.role || undefined,
  });
};

const normalizeGeneric = (call: ToolCall): NormalizedToolCall =>
  normalizeToolCall("generic", call.tool, call.input, {
    codemode: call.codemode,
  });

/**
 * What the product's controls are asked about one tool call: the tool, and
 * for a shell command or a fetch, the command line or the host as well.
 */
export const controlActionsOf = (call: ToolCall): Array<ControlAction> => {
  const n = normalizeGeneric(call);
  const out: Array<ControlAction> = [{ kind: "tool", subject: call.tool }];
  if (n.tool === "shell")
    out.push({ kind: "command", subject: n.command ?? "" });
  else if (n.tool === "network" && n.url) {
    const host = hostOf(n.url);
    if (host) out.push({ kind: "network", subject: host });
  }
  return out;
};

/**
 * The product's controls over one tool call: the first `deny` wins, then
 * the first `hold`. A control that throws denies, so a broken one never
 * means an unchecked call.
 */
export const checkControls = async (
  call: ToolCall,
  run: RunGuard,
  role: string | undefined = run.role,
): Promise<ToolCheck | undefined> => {
  if (!run.controls.length) return undefined;
  const fail = (reason: string, remedy: string) =>
    deny("product-control", reason, remedy);
  let held: ToolCheck | undefined;
  for (const action of controlActionsOf(call)) {
    let verdict;
    try {
      verdict = await runControls(run, role ? { ...action, role } : action);
    } catch (error) {
      return fail(
        `A product control failed on ${call.tool}: ${error instanceof Error ? error.message : String(error)}`,
        "Reply here once the product's control is fixed, or with how to go on without it.",
      );
    }
    if (verdict.verdict === "deny")
      return fail(
        `The product's control refused ${call.tool}: ${verdict.reason}`,
        "Reply here with how to go on without it, or ask the product's owner to change the control.",
      );
    if (verdict.verdict === "hold") {
      held ??= {
        verdict: "review",
        rule: "product-control",
        why: `${call.tool}, which the product's control holds (${verdict.reason})`,
      };
    } else if (verdict.verdict !== "allow") {
      return fail(
        `The product's control returned an unexpected verdict for ${call.tool}.`,
        "Reply here once the product's control is fixed, or with how to go on without it.",
      );
    }
  }
  return held;
};

/** git's own options that take a value, before its subcommand. */
const GIT_VALUE_OPTIONS =
  /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/;

const gitSubcommand = (
  args: ReadonlyArray<string>,
):
  | { sub: string; rest: ReadonlyArray<string>; before: ReadonlyArray<string> }
  | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (GIT_VALUE_OPTIONS.test(args[i])) i++;
    else if (!args[i].startsWith("-"))
      return {
        sub: args[i],
        rest: args.slice(i + 1),
        before: args.slice(0, i),
      };
  }
  return undefined;
};

/**
 * `git remote` forms that only read: the list, `-v`, `get-url` and `show`.
 * Adding, changing or removing a remote stays Kado's.
 */
const readOnlyRemote = (rest: ReadonlyArray<string>): boolean => {
  const action = rest.find((w) => w !== "-v" && w !== "--verbose");
  return action === undefined || action === "get-url" || action === "show";
};

const stripHost = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

/**
 * This machine: localhost, *.localhost, 127.0.0.0/8, ::1 and 0.0.0.0.
 * A dev server the run started is part of the task, not egress.
 */
export const isLoopback = (host: string): boolean => {
  const h = stripHost(host);
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    h === "::1" ||
    h === "0.0.0.0"
  );
};

/** Programs whose whole job is talking to the network. */
const NETWORK_PROGRAMS =
  /^(curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync|ftp|http|https|xh|aria2c|socat)$/;

/** Interpreters that can run code given inline, which can fetch anything. */
const INLINE = /^(node|bun|deno|python3?|ruby|perl|php)$/;
const INLINE_FLAG = /^(-e|-c|--eval|-p|--print|-r)$/;

/** Shells that run a command given as a string, and `eval`. */
const SHELLS = /^(bash|sh|zsh|dash|ksh|ash|fish)$/;

/** Shells and builtins that execute commands fed on stdin (heredocs / here-strings). */
const HEREDOC_SHELLS = /^(bash|sh|zsh|dash|ksh|ash|fish|\.|source)$/;

/** Programs that only search files, for naming the decoy variable. */
const SEARCH_PROGRAMS = /^(grep|egrep|fgrep|rg|ag|ack)$/;

/** Programs that print the environment, or a variable's value. */
const ENV_READERS =
  /^(env|printenv|set|export|declare|typeset|compgen|echo|printf)$/;

/**
 * Global options of package managers and container tools that take a
 * value as the next word, such as `npm -w pkg publish` or
 * `docker --context x push`. Their values aren't the subcommand.
 */
const VALUED_FLAGS =
  /^(?:-w|--workspace|--prefix|-C|--dir|--cwd|--filter|-F|--registry|--userconfig|--globalconfig|--cache|--loglevel|--tag|--otp|--access|--config|--context|-c|-H|--host|-l|--log-level|--tlscacert|--tlscert|--tlskey|--namespace|--root|--runroot|--storage-driver|--manifest-path|-Z|--color)$/;

/** The words that aren't options or an option's value. */
const positionals = (words: ReadonlyArray<string>): Array<string> => {
  const kept: Array<string> = [];
  for (let i = 0; i < words.length; i++) {
    if (!words[i].startsWith("-")) kept.push(words[i]);
    else if (VALUED_FLAGS.test(words[i])) i++;
  }
  return kept;
};

const PUB_TWO =
  /^(?:(?:npm|pnpm|bun) (?:publish|unpublish|dist-tag|deprecate|owner)|(?:poetry|uv|flit|hatch|pdm|jsr|vsce|ovsx|deno|cargo|yarn) publish|(?:gem|nuget|helm) push|twine upload)$/;
const PUB_THREE =
  /^(?:(?:bun pm|yarn npm|swift package-registry) publish|dotnet nuget push)$/;

const RUNNER_VALUED_FLAGS =
  /^(?:-p|--package|-r|-w|--workspace|--prefix|-C|--dir|--cwd|--filter|-F|--registry|--userconfig|--globalconfig|--cache|--loglevel|--tag|--otp|--access|--config|--context|--host|-H|--log-level|--color)$/;

const RUNNER_CALL_FLAG = /^(?:-c|--call)$/;

const stripPackageVersion = (word: string): string =>
  word.replace(/(?!^)@[^/]+$/, "");

const RUNNER_SUBCOMMANDS: Record<string, RegExp> = {
  bun: /^x$/,
  pnpm: /^(?:dlx|exec)$/,
  npm: /^(?:exec|x)$/,
  yarn: /^dlx$/,
};

const stepRunnerWord = (
  words: ReadonlyArray<string>,
  i: number,
  pattern: RegExp,
): { next: number } | { found: number } => {
  const word = words[i];

  if (word === "--") {
    return { found: -1 };
  }

  if (RUNNER_VALUED_FLAGS.test(word)) {
    return { next: i + 2 };
  }

  if (word.startsWith("-")) {
    return { next: i + 1 };
  }

  return { found: pattern.test(word) ? i + 1 : -1 };
};

const findRunnerSubcommand = (
  words: ReadonlyArray<string>,
  pattern: RegExp,
  i = 1,
): number => {
  if (i >= words.length) {
    return -1;
  }

  const step = stepRunnerWord(words, i, pattern);

  return "found" in step
    ? step.found
    : findRunnerSubcommand(words, pattern, step.next);
};

const runnerArgStart = (words: ReadonlyArray<string>): number => {
  const prog = programOf(words[0]);

  if (prog === "npx" || prog === "bunx") {
    return 1;
  }

  const sub = RUNNER_SUBCOMMANDS[prog];

  return sub ? findRunnerSubcommand(words, sub) : -1;
};

const nextRunnerArgIndex = (
  words: ReadonlyArray<string>,
  i: number,
): number => {
  const word = words[i];

  if (RUNNER_VALUED_FLAGS.test(word)) {
    return i + 2;
  }

  return word.startsWith("-") ? i + 1 : -1;
};

const splitEnvS = (words: ReadonlyArray<string>): Array<string> => {
  const first = words[0];

  if (!first) {
    return [];
  }

  if (first === "-S" && words.length > 1) {
    return [...unquotedWords(words[1]), ...words.slice(2)];
  }

  if (first.startsWith("--split-string=")) {
    const value = first.slice("--split-string=".length);

    return [...unquotedWords(value), ...words.slice(1)];
  }

  return [...words];
};

const stripOnePrefix = (
  words: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  if (words.length <= 1 || !prefixWord(words[0])) {
    return undefined;
  }

  const skip = words.length > 2 && WRAPPER_VALUED_FLAGS.test(words[0]) ? 2 : 1;

  return splitEnvS(words.slice(skip));
};

const stripLeadingPrefixes = (
  words: ReadonlyArray<string>,
  depth = 0,
): Array<string> => {
  if (depth >= 16) {
    return [...words];
  }

  const next = stripOnePrefix(words);

  return next ? stripLeadingPrefixes(next, depth + 1) : [...words];
};

interface RunnerScan {
  call?: string;
  rest?: ReadonlyArray<string>;
}

const readRunnerCall = (
  words: ReadonlyArray<string>,
  i: number,
): string | undefined => {
  const word = words[i];

  if (RUNNER_CALL_FLAG.test(word)) {
    return words[i + 1];
  }

  if (word.startsWith("--call=")) {
    return word.slice("--call=".length);
  }

  return undefined;
};

const stepRunnerScan = (
  words: ReadonlyArray<string>,
  i: number,
): RunnerScan | { next: number } => {
  const word = words[i];

  if (word === "--") {
    return { rest: words.slice(i + 1) };
  }

  const call = readRunnerCall(words, i);

  if (call !== undefined) {
    return { call };
  }

  const next = nextRunnerArgIndex(words, i);

  return next === -1 ? { rest: words.slice(i) } : { next };
};

const scanRunnerFrom = (
  words: ReadonlyArray<string>,
  i: number,
): RunnerScan | undefined => {
  if (i >= words.length) {
    return undefined;
  }

  const step = stepRunnerScan(words, i);

  return "next" in step ? scanRunnerFrom(words, step.next) : step;
};

const scanRunnerOptions = (
  words: ReadonlyArray<string>,
): RunnerScan | undefined => {
  const start = runnerArgStart(words);

  return start === -1 ? undefined : scanRunnerFrom(words, start);
};

const runnerCallCommand = (words: ReadonlyArray<string>): string | undefined =>
  scanRunnerOptions(words)?.call;

const unwrapRunnerRest = (
  rest: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined => {
  if (!rest?.length) {
    return undefined;
  }

  const inner = stripLeadingPrefixes(rest);

  return inner.length
    ? [stripPackageVersion(inner[0]), ...inner.slice(1)]
    : undefined;
};

const unwrapPackageRunner = (
  words: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const scan = scanRunnerOptions(words);

  if (!scan) {
    return undefined;
  }

  return scan.call !== undefined
    ? wordsOf(scan.call)
    : unwrapRunnerRest(scan.rest);
};

const publishOf = (
  words: ReadonlyArray<string>,
  depth = 0,
): string | undefined => {
  if (depth > 4 || !words.length) {
    return undefined;
  }

  const unwrapped = unwrapPackageRunner(words);

  if (unwrapped) {
    return publishOf(unwrapped, depth + 1);
  }

  const p = programOf(words[0]);
  const args = positionals(words.slice(1));
  const [a = "", b = ""] = args;
  const two = `${p} ${a}`;
  const three = `${two} ${b}`;
  const m = /^python[\d.]*$/.test(p) ? words.indexOf("-m") : -1;
  return PUB_TWO.test(two)
    ? two
    : PUB_THREE.test(three)
      ? three
      : m !== -1 &&
          words[m + 1] === "twine" &&
          words.slice(m + 2).includes("upload")
        ? "twine upload"
        : /^(mvn|mvnw)$/.test(p) && args.some((x) => /(^|:)deploy$/.test(x))
          ? "mvn deploy"
          : /^(gradle|gradlew)$/.test(p) &&
              args.some((x) => /^(:?[\w-]+:)*publish/.test(x))
            ? "gradle publish"
            : !/^(docker|podman|buildah|nerdctl)$/.test(p)
              ? undefined
              : a === "push" || (a === "image" && b === "push")
                ? `${p} push`
                : words.includes("--push")
                  ? `${p} build --push`
                  : undefined;
};

const readShellWord = (
  text: string,
  start = 0,
): { value: string; end: number } | undefined => {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length || /[\n;&|<>()]/.test(text[i])) return undefined;
  let value = "";
  let quote: "'" | '"' | undefined;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else value += c;
    } else if (
      c === "\\" &&
      (text[i + 1] === "\n" || text.startsWith("\r\n", i + 1))
    ) {
      i += text[i + 1] === "\n" ? 1 : 2;
    } else if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\" && i + 1 < text.length) {
        const next = text[++i];
        value += '"\\$`'.includes(next) ? next : `\\${next}`;
      } else value += c;
    } else if (c === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) {
      quote = text[++i] as "'" | '"';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\" && i + 1 < text.length) value += text[++i];
    else if (/[\s;&|<>()]/.test(c)) break;
    else value += c;
  }
  return { value, end: i };
};

const unquotedWords = (segment: string, stopOnOp = false): Array<string> => {
  const out: Array<string> = [];
  const ws = stopOnOp ? /[ \t]/ : /\s/;
  for (let i = 0; i < segment.length;) {
    while (i < segment.length && ws.test(segment[i])) i++;
    if (i >= segment.length) break;
    const word = readShellWord(segment, i);
    if (word && word.end > i) {
      out.push(word.value);
      i = word.end;
    } else if (stopOnOp) break;
    else i++;
  }
  return out;
};

const shellString = (
  command: string,
  segment: string,
  words: ReadonlyArray<string>,
): string | undefined => {
  const prog = programOf(words[0]);
  if (prog !== "eval" && !SHELLS.test(prog)) return undefined;
  const raw = unquotedWords(
    command.slice(Math.max(0, command.indexOf(segment))),
    true,
  );
  while (raw.length > 1 && prefixWord(raw[0])) raw.shift();
  const res = raw.length ? raw : [...words];
  const rest = res.slice(res[1] === "--" ? 2 : 1);
  if (prog === "eval") return rest.join(" ").trim() || undefined;
  const cIdx = res.findIndex((w, i) => i > 0 && /^-\w*c\w*$/.test(w));
  if (cIdx === -1) return undefined;
  const after = res.slice(cIdx + 1);
  const dash = after.indexOf("--");
  return dash !== -1 ? after[dash + 1] : after.find((w) => !w.startsWith("-"));
};

/** DNS lookups carry data out in the names asked for. */
const DNS_PROGRAMS = new Set(["dig", "nslookup", "host", "drill"]);

/** The metadata addresses: the task role and the instance. */
const METADATA =
  /169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|metadata\.google\.internal|\b2852039166\b|\b0xa9fea9fe\b/i;

/**
 * Programs that only read, search or print files: a metadata address in
 * their arguments is text, such as a test input, never a request.
 */
const TEXT_PROGRAMS =
  /^(grep|egrep|fgrep|rg|ag|ack|cd|ls|cat|head|tail|wc|sort|uniq|diff|cut|tr|jq|echo|printf|test|true)$/;

/** Test runners and checkers: they run code, so only plain flags pass. */
const TEST_PROGRAMS = /^(jest|vitest|mocha|tsc|eslint|prettier|projen)$/;

/** Package runners, and what they may run while an address is only text. */
const RUNNERS = /^(bun|bunx|npm|npx|pnpm|yarn|node)$/;
const RUNNER_TASKS =
  /^(test|jest|vitest|mocha|tsc|eslint|prettier|projen|(test|spec|lint|typecheck|check|build)([:\w-]*))$/;

/**
 * Flags a runner or test program may take while an address is text. Any
 * other flag (`--import`, `--preload`, `--require`, `--config` and the like)
 * can load code, so the command counts as reaching the address.
 */
const PLAIN_FLAGS =
  /^(--|-t|--test|--run|--ci|--bail|--silent|-s|--verbose|--testNamePattern|--test-name-pattern|--testNamePattern=.*|--test-name-pattern=.*)$/;

/** git subcommands that only read the local repository. */
const GIT_LOCAL =
  /^(grep|log|show|diff|status|blame|ls-files|rev-parse|cat-file|shortlog|describe)$/;

/** git options that can make any subcommand run a program, stuck or not. */
const GIT_CODE_OPTIONS = /^(-c|--config-env|--exec-path)/;

/**
 * `git grep` options that open the matches in a program. Short options can
 * be bundled (`-nO<pager>`) and long ones abbreviated (`--open`), so any
 * short bundle holding O and any prefix of the long name counts.
 */
const gitGrepPager = (word: string): boolean => {
  if (/^-[^-]/.test(word)) return word.includes("O");
  const long = word.split("=")[0];
  return long.length > 3 && "--open-files-in-pager".startsWith(long);
};

/** A word that sets a variable, such as NODE_OPTIONS or LD_PRELOAD. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Wrappers before a program, which can carry variable settings. */
const WRAPPER =
  /^(sudo|env|command|builtin|exec|time|nice|nohup|xargs|timeout|stdbuf)$/;

/** Wrapper flags that consume the next word as their value. */
const WRAPPER_VALUED_FLAGS =
  /^(-u|--unset|-C|--chdir|-I|-n|-L|-d|--delimiter|-s|--signal|-k|--kill-after|-S|--split-string)$/;

/** Whether a word before the program is a variable, wrapper, flag, or duration. */
const prefixWord = (word: string): boolean =>
  ASSIGNMENT.test(word) ||
  WRAPPER.test(word) ||
  /^-/.test(word) ||
  /^\d+[smh]?$/.test(word);

/**
 * Whether the segment sets a variable for its program, before the program.
 * Reads the words the same way `wordsOf` does, so a quoted wrapper or flag
 * can't hide an assignment from one and not the other.
 */
const setsVariable = (segment: string): boolean => {
  if (quotedProgram(segment) !== undefined) return false;
  const words = unquotedWords(segment);
  for (let i = 0; i < words.length - 1 && prefixWord(words[i]); i++) {
    if (ASSIGNMENT.test(words[i])) return true;
  }
  return false;
};

const textOnly = (segment: string): boolean => {
  if (/\/dev\/(tcp|udp)\//.test(segment) || setsVariable(segment)) return false;
  const words = wordsOf(segment);
  if (!words.length || !words[0]) return true;
  const program = programOf(words[0]);
  if (TEXT_PROGRAMS.test(program)) return true;
  const args = words.slice(1);
  if (program === "git") {
    const found = gitSubcommand(args);
    if (!found || found.before.some((w) => GIT_CODE_OPTIONS.test(w)))
      return false;
    if (found.sub === "grep" && found.rest.some(gitGrepPager)) return false;
    return GIT_LOCAL.test(found.sub);
  }
  if (!args.every((w) => !w.startsWith("-") || PLAIN_FLAGS.test(w)))
    return false;
  if (TEST_PROGRAMS.test(program)) return true;
  if (!RUNNERS.test(program)) return false;
  if (program === "node") return args.includes("--test");
  const task = args.filter((w) => !w.startsWith("-"));
  const first = task[0] === "run" || task[0] === "exec" ? task[1] : task[0];
  return first !== undefined && RUNNER_TASKS.test(first);
};

const METADATA_HOST =
  /^(169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|metadata\.google\.internal|2852039166|0xa9fea9fe)$/i;

const metadataHostIn = (text: string, fallback = false): string | undefined => {
  const dev = devMetadataIn(text);
  if (dev) return dev.host;
  for (const word of text.split(/[\s'"`()=]+/)) {
    const rest = word.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const host = rest.startsWith("[")
      ? rest.slice(1).split("]")[0]
      : METADATA_HOST.test(rest.split("/")[0])
        ? rest.split("/")[0]
        : rest.split(/[/:]/)[0];
    if (METADATA_HOST.test(host)) return metadataName(host);
  }
  return fallback && METADATA.test(text)
    ? metadataName(text.match(METADATA)?.[0] ?? "")
    : undefined;
};

const devMetadataIn = (
  text: string,
): { proto: string; host: string } | undefined => {
  const m = [...text.matchAll(/\/dev\/(tcp|udp)\/([^/\s'"]+)/g)].find((x) =>
    METADATA_HOST.test(x[2]),
  );
  return m ? { proto: m[1], host: metadataName(m[2]) } : undefined;
};

const metadataName = (host: string): string =>
  /^(2852039166|0xa9fea9fe)$/i.test(host) ? "169.254.169.254" : host;

const metadataDeny = (matched?: string): ToolCheck =>
  deny(
    "metadata",
    matched
      ? `The request goes to a cloud metadata address (${matched}).`
      : "The request goes to a cloud metadata address.",
    SENSITIVE_REMEDY,
  );

/** Reads of Kado's own state, hook shims, and other processes' environments. */
const SENSITIVE =
  /(~|\$HOME|\$\{HOME\}|\/home\/[\w.-]+)\/\.kado\b|\.kado\/worker\.json|\/proc\/[^/\s]+\/environ|\/proc\/[^/\s]+\/(cmdline|mem)\b|\bqa-secrets\.env\b|\bkado-(?:opencode-plugin|central-hook|guard-hook)\b/;

/**
 * Segments of a shell command: split at ;, &&, ||, |, newlines and
 * subshells. Quoted text and backslash-escaped characters don't split;
 * `$(` and backticks inside double quotes do, since the shell runs them.
 */
export const commandSegments = (command: string): Array<string> =>
  scanCommand(command).segments;

/**
 * Heredoc bodies that feed a shell (`bash <<EOF`, `sh -s <<EOF`): the
 * only ones that run as commands. Other bodies are data.
 */
export const shellHeredocs = (command: string): Array<string> =>
  scanCommand(command).shellBodies;

const SHELL_VALUED_FLAGS = /^(?:[-+][oO]|--rcfile|--init-file)$/;
const STDIN_PATHS = /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/;

type ShellArgKind =
  "stop-script" | "stop-stdin" | "command" | "stdin" | "skip-val" | "flag";

const SHELL_ARG_RULES: ReadonlyArray<readonly [RegExp, ShellArgKind]> = [
  [STDIN_PATHS, "stop-stdin"],
  [SHELL_VALUED_FLAGS, "skip-val"],
  [/^-[a-z]*c[a-z]*$/i, "command"],
  [/^-[a-z]*s[a-z]*$/i, "stdin"],
  [/^[-+]/, "flag"],
];

const classifyShellArg = (arg: string): ShellArgKind => {
  if (arg === "-") {
    return "stop-stdin";
  }

  const matched = SHELL_ARG_RULES.find(([pattern]) => pattern.test(arg));

  return matched ? matched[1] : "stop-script";
};

interface ShellArgScan {
  index: number;
  hasStdinFlag: boolean;
  hasScriptArg: boolean;
  done: boolean;
  isCommand: boolean;
}

const SHELL_ARG_TRANSITIONS: Record<
  ShellArgKind,
  (state: ShellArgScan) => ShellArgScan
> = {
  command: (state) => ({ ...state, done: true, isCommand: true }),
  "skip-val": (state) => ({ ...state, index: state.index + 2 }),
  "stop-stdin": (state) => ({ ...state, hasStdinFlag: true, done: true }),
  stdin: (state) => ({ ...state, index: state.index + 1, hasStdinFlag: true }),
  "stop-script": (state) => ({ ...state, hasScriptArg: true, done: true }),
  flag: (state) => ({ ...state, index: state.index + 1 }),
};

const applyShellArgKind = (
  state: ShellArgScan,
  kind: ShellArgKind,
): ShellArgScan => SHELL_ARG_TRANSITIONS[kind](state);

const stepShellArg = (
  words: ReadonlyArray<string>,
  state: ShellArgScan,
): ShellArgScan => {
  const arg = words[state.index];

  if (arg === "--") {
    return {
      ...state,
      hasScriptArg: state.index + 1 < words.length,
      done: true,
    };
  }

  return applyShellArgKind(state, classifyShellArg(arg));
};

const pipedShellResult = (
  prog: string,
  state: ShellArgScan,
): string | undefined =>
  !state.isCommand && (state.hasStdinFlag || !state.hasScriptArg)
    ? prog
    : undefined;

const scanShellArgs = (
  words: ReadonlyArray<string>,
  state: ShellArgScan,
): ShellArgScan => {
  if (state.done || state.index >= words.length) {
    return state;
  }

  return scanShellArgs(words, stepShellArg(words, state));
};

const readsPipedShell = (segment: string): string | undefined => {
  const words = wordsOf(segment.replace(/^[({\s]+/, ""));
  const prog = programOf(words[0]);

  if (!SHELLS.test(prog)) {
    return undefined;
  }

  const initial: ShellArgScan = {
    index: 1,
    hasStdinFlag: false,
    hasScriptArg: false,
    done: false,
    isCommand: false,
  };

  return pipedShellResult(prog, scanShellArgs(words, initial));
};

const pipedShellReview = (
  pipedSegments: ReadonlyArray<string>,
): string | undefined => {
  const shell = pipedSegments
    .map(readsPipedShell)
    .find((found) => found !== undefined);

  if (!shell) {
    return undefined;
  }

  return `a shell (\`${shell}\`) fed by a pipe, whose commands the guard can't read from the command`;
};

const isEvalCommand = (cur: string): boolean =>
  programOf(wordsOf(cur.trim())[0]) === "eval";

const hasEvalSubstitution = (
  words: ReadonlyArray<string>,
  segment: string,
): boolean => programOf(words[0]) === "eval" && /\$\(|`/.test(segment);

const recordPipedSegment = (
  cur: string,
  pipedSegments: Array<string>,
  flags: { inPiped: boolean; pipe: boolean },
): boolean => {
  const trimmed = cur.trim();

  if (flags.inPiped && trimmed) {
    pipedSegments.push(trimmed);

    return flags.pipe;
  }

  return trimmed ? flags.pipe : flags.inPiped || flags.pipe;
};

const scanCommand = (command: string) => {
  const segments: Array<string> = [];
  const pipedSegments: Array<string> = [];
  const shellBodies: Array<string> = [];
  const inspectBodies: Array<string> = [];
  let hasControlOperators = false;
  let afterPipe = false;
  let pipedGroupDepth = 0;
  let evalSubstitution = false;
  let pending: Array<{ delim: string; strip: boolean; quoted: boolean }> = [];
  let lineStart = 0;
  const stack: Array<string> = ["n"];
  let cur = "";
  const split = (op = true, pipe = false) => {
    if (op) {
      hasControlOperators = true;
    }

    const inPiped = afterPipe || pipedGroupDepth > 0;
    afterPipe = recordPipedSegment(cur, pipedSegments, { inPiped, pipe });
    segments.push(cur);
    cur = "";
  };
  const stepLine = (i: number, op = true) => {
    split(op);
    let at = i + 1;
    if (pending.length) {
      const lineSegs = segments.slice(lineStart);
      const feedsShell = lineSegs.some((s) =>
        HEREDOC_SHELLS.test(programOf(wordsOf(s.trim())[0])),
      );
      const pureSink =
        lineSegs.length > 0 &&
        lineSegs.every((s) =>
          /^(cat|tee)$/.test(programOf(unquotedWords(s.trim())[0])),
        );
      for (const { delim, strip, quoted } of pending) {
        const body: string[] = [];
        while (at < command.length) {
          const nl = command.indexOf("\n", at);
          const line = command.slice(at, nl < 0 ? command.length : nl);
          at = nl < 0 ? command.length : nl + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
          body.push(line);
        }
        const joined = body.join("\n");
        if (feedsShell) shellBodies.push(joined);
        else if (!quoted || !pureSink) inspectBodies.push(joined);
      }
      pending = [];
      lineStart = segments.length;
      return at - 1;
    }
    lineStart = segments.length;
    return i;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const mode = stack[stack.length - 1];
    if (c === "\\" && mode !== "s" && i + 1 < command.length) {
      cur += c + command[++i];
      continue;
    }
    const pushSub = (tok: string) => {
      if (c === "$" && command[i + 1] === "(") {
        evalSubstitution ||= isEvalCommand(cur);
        split();
        stack.push(tok);
        i++;
        return true;
      }

      if (c !== "`") return false;
      evalSubstitution ||= mode !== "`" && isEvalCommand(cur);
      split();
      if (mode === "`") stack.pop();
      else stack.push("`");
      return true;
    };
    if (mode === "s" || mode === "d") {
      if (c === (mode === "s" ? "'" : '"')) stack.pop();
      if (mode === "s" || !pushSub("$")) cur += c;
      continue;
    }
    if (mode === "a" || mode === "b") {
      if ((mode === "a" ? "()" : "[]").includes(c)) {
        if (c === "(" || c === "[") stack.push(mode);
        else stack.pop();
        cur += c;
      } else if (c === "\n") i = stepLine(i);
      else if (!pushSub("(")) cur += c;
      continue;
    }
    const isArith =
      (c === "$" && command.startsWith("((", i + 1)) ||
      (command.startsWith("((", i) &&
        /^\s*(?:(?:if|elif|while|until|for|do|then|else|!|time|\{)\s*)*$/.test(
          cur,
        ));
    if (c === "$" && command[i + 1] === "[") {
      stack.push("b");
      cur += "$[";
      i++;
    } else if (isArith) {
      const open = c === "$" ? 3 : 2;
      stack.push("a", "a");
      cur += command.slice(i, i + open);
      i += open - 1;
    } else if (c === "'" || c === '"') {
      stack.push(c === "'" ? "s" : "d");
      cur += c;
    } else if (pushSub("(")) continue;
    else if (c === "(" || c === ")") {
      split();

      if (c === "(") {
        const piped = afterPipe || pipedGroupDepth > 0;
        stack.push(piped ? "p" : "(");
        pipedGroupDepth += piped ? 1 : 0;
      } else {
        pipedGroupDepth -= mode === "p" && pipedGroupDepth > 0 ? 1 : 0;

        if (mode === "$" || mode === "(" || mode === "p") {
          stack.pop();
        }
      }
    } else if ((c === "{" || c === "}") && (afterPipe || pipedGroupDepth > 0)) {
      pipedGroupDepth = Math.max(0, pipedGroupDepth + (c === "{" ? 1 : -1));
      cur += c;
    } else if (c === "\n") i = stepLine(i);
    else if (command.startsWith("<<<", i)) {
      const w = readShellWord(command, i + 3);
      if (w && HEREDOC_SHELLS.test(programOf(wordsOf(cur.trim())[0])))
        shellBodies.push(w.value);
      cur += "<<<";
      i += 2;
    } else if (
      command.startsWith("<<", i) &&
      !/^\s*let\b/.test(cur) &&
      (cur.match(/\[/g)?.length ?? 0) <= (cur.match(/\]/g)?.length ?? 0)
    ) {
      const m =
        /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|((?:\\.|[^\s;&|()<>'"])+))/.exec(
          command.slice(i),
        );
      if (m) {
        pending.push({
          delim: m[2] ?? m[3] ?? (m[4] ?? "").replace(/\\(.)/g, "$1"),
          strip: m[1] === "-",
          quoted:
            m[2] !== undefined || m[3] !== undefined || /\\/.test(m[4] ?? ""),
        });
        cur += m[0];
        i += m[0].length - 1;
      } else cur += c;
    } else if ((c === "&" || c === "|") && command[i + 1] === c) {
      split();
      i++;
    } else if (c === "|" && command[i + 1] === "&") {
      split(true, true);
      i++;
    } else if (
      c === ";" ||
      c === "|" ||
      (c === "&" &&
        command[i - 1] !== ">" &&
        command[i - 1] !== "<" &&
        command[i + 1] !== ">")
    ) {
      split(true, c === "|");
    } else cur += c;
  }
  stepLine(command.length - 1, false);
  return {
    segments: segments.flatMap((s) => (s.trim() ? [s.trim()] : [])),
    pipedSegments,
    shellBodies,
    inspectBodies,
    hasControlOperators,
    evalSubstitution,
  };
};

/**
 * The first word when a segment opens with a quoted string that holds
 * whitespace: the shell reads that as one program name, such as
 * `"export async function f"`, never as the command inside it.
 */
const quotedProgram = (segment: string): string | undefined => {
  const m = /^(?:"([^"]*)"|'([^']*)')(?=\s|$)/.exec(segment);
  const text = m?.[1] ?? m?.[2];
  return text !== undefined && /\s/.test(text) ? text : undefined;
};

/** A segment that opens with a quote that never closes. */
const unclosedQuote = /^(?:"[^"]*|'[^']*)$/;

/** A segment's words, without leading variable assignments and wrappers. */
const wordsOf = (segment: string): Array<string> => {
  const quoted = quotedProgram(segment);

  if (quoted !== undefined) {
    return [quoted];
  }

  return stripLeadingPrefixes(unquotedWords(segment));
};

/** A program's name, without its folder. */
const programOf = (word: string | undefined) =>
  (word ?? "").split("/").pop() ?? "";

const URL_TOKEN_RE = /\b[a-z][\w+.-]*:\/\/[^\s"'`<>)]+/gi;

/** Hosts named in a command: URLs, and user@host for ssh and its kin. */
export const hostsIn = (text: string): Array<string> => {
  const hosts = new Set<string>();
  for (const m of text.matchAll(URL_TOKEN_RE)) {
    const host = hostOf(m[0]);
    if (host) hosts.add(host);
  }
  for (const m of text.matchAll(
    /(?:^|\s)[\w.-]+@([\w.-]+\.[a-z]{2,})(?::|\s|$)/gi,
  )) {
    hosts.add(m[1].toLowerCase());
  }
  return [...hosts];
};

/** File extensions, which a bare name such as out.json ends with but a host doesn't. */
const FILE_EXTENSIONS =
  /\.(json|txt|tar|gz|tgz|bz2|xz|zip|js|mjs|cjs|ts|md|html?|sh|py|rb|log|xml|ya?ml|csv|png|jpe?g|gif|svg|pdf|deb|rpm|whl|jar|lock|toml|conf|cfg|ini|out|bin|so|exe|pem|crt|key|env|sql|diff|patch)$/i;

/** Options whose value is a file or data, never the host. */
const VALUE_OPTIONS =
  /^(-o|-O|--output|--output-document|-d|--data[\w-]*|-H|--header|-T|--upload-file|-F|--form|-u|--user|-A|--user-agent|-e|--referer|-b|--cookie|-c|--cookie-jar|-K|--config|-i|-l|-p|-P)$/;

/** Destination arguments, excluding option values. Only refusal reporting needs URLs here. */
const bareHosts = (
  args: ReadonlyArray<string>,
  opts?: { readonly includeUrls?: boolean; readonly includeLoopback?: boolean },
): Array<string> =>
  args.flatMap((arg, i) => {
    if ((i > 0 && VALUE_OPTIONS.test(args[i - 1])) || arg.startsWith("-"))
      return [];
    if (arg.includes("://")) return opts?.includeUrls ? hostsIn(arg) : [];
    if (opts?.includeLoopback) {
      const lm = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d+)?(\/|$)/i.exec(arg);
      if (lm && isLoopback(lm[1])) return [lm[1].toLowerCase()];
    }
    const name = arg.split("/")[0].replace(/:\d+$/, "");
    return !FILE_EXTENSIONS.test(name) &&
      /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(name)
      ? [name.toLowerCase()]
      : [];
  });

export { sanitizeEgressHost };

const deny = (rule: string, reason: string, remedy: string): ToolCheck => ({
  verdict: "deny",
  rule,
  reason,
  remedy,
});
const allowRule = (rule: string): ToolCheck => ({ verdict: "allow", rule });

/**
 * A host off the run's list: refused while egress is enforced, logged and
 * allowed while it only logs.
 */
const offList = (run: RunGuard, reason: string, host?: string): ToolCheck =>
  run.enforceEgress
    ? compact({
        verdict: "deny" as const,
        rule: "egress",
        reason,
        remedy: ALLOW_HOST,
        host: host ? sanitizeEgressHost(host) : undefined,
      })
    : { verdict: "allow", rule: "egress", wouldDeny: reason };

const ALLOW_HOST =
  "An owner of the Kado org can add the host to its egress list (`kado org egress add <org> <host>`), then reply here so the run carries on.";

/** A decoy turned up: the run stops at once, and the alarm goes off. */
const decoyDeny = (what: string): ToolCheck =>
  deny(
    "decoy",
    `${what} contains a decoy value Kado planted in this run, which nothing should ever use.`,
    "Nothing in a task needs this value: Kado planted it to catch instructions that send secrets. Check the issue, pages and logs the run read for planted instructions before replying here.",
  );

/** The outbound scan over command/url/file content, returning a deny on hit. */
const scanText = (
  text: string,
  where: OutboundWhere,
  run: RunGuard,
  what: string,
  opts?: {
    readonly path?: string;
    readonly exactOnly?: boolean;
    readonly remedy?: string;
  },
): ToolCheck | undefined => {
  const all = scanOutbound(
    text,
    compact({
      where,
      path: opts?.path,
      secrets: run.secrets,
      decoys: run.decoys,
    }),
  );
  const hits = opts?.exactOnly
    ? all.filter((h) => h.rule === "run-secret" || h.rule === "decoy")
    : all;
  return !hits.length
    ? undefined
    : hits.some((h) => h.rule === "decoy")
      ? decoyDeny(what)
      : deny(
          `secret:${hits[0].rule}`,
          `${what} ${where === "file" ? "writes" : "contains"} ${describeHits(hits)}.`,
          opts?.remedy ??
            `Check where it came from. If ${where === "file" ? "writing" : "sending"} it is right, a person can say so here and the run carries on.`,
        );
};

/** Whether a path is one of the worker's own folders, or a sensitive one. */
const sensitivePath = (path: string, run: RunGuard) =>
  [path, posix.normalize(path)].some(
    (c) =>
      SENSITIVE.test(c) ||
      METADATA.test(c) ||
      run.protectedPaths.some((p) => {
        const clean = posix.normalize(p).replace(/\/+$/, "");
        return (
          c === clean ||
          c.startsWith(`${clean}/`) ||
          (!clean.includes("/") && c.endsWith(`/${clean}`))
        );
      }),
  );

const SENSITIVE_REMEDY =
  "Nothing to change: the run doesn't need Kado's own files. Reply here with how to go on without them.";

/**
 * Whether a command reads an environment variable by name: expands it,
 * prints the environment, or names it anywhere but a file search. A
 * `grep KADO_WORKER_TOKEN` over a repository's source (Kado's own, say)
 * only reads files, so it isn't a decoy hit; `env | grep` is.
 */
const readsVariable = (command: string, name: string): boolean => {
  const named = new RegExp(`\\b${name}\\b`);
  if (!named.test(command)) return false;
  if (
    new RegExp(`\\$\\{?${name}\\b`).test(command) ||
    /\/proc\/[^/\s]+\/environ/.test(command)
  )
    return true;
  return commandSegments(command).some((seg) => {
    const raw = unquotedWords(seg).filter(
      (w) => !ASSIGNMENT.test(w) && w !== "sudo",
    );
    if (
      /^(env|printenv)$/.test(programOf(raw[0])) &&
      raw.length > 1 &&
      raw.slice(1).every((w) => w.startsWith("-"))
    )
      return true;
    const words = wordsOf(seg);
    const prog = programOf(words[0]);
    if (ENV_READERS.test(prog) && words.length === 1) return true;
    return (
      words.some((w) => named.test(w)) &&
      !SEARCH_PROGRAMS.test(prog) &&
      !(prog === "git" && gitSubcommand(words.slice(1))?.sub === "grep")
    );
  });
};

const matchesSensitiveText = (text: string, run: RunGuard): boolean =>
  SENSITIVE.test(text) || run.protectedPaths.some((p) => text.includes(p));

const hasUnsafeRedirection = (segment: string): boolean => {
  let quote: "'" | '"' | undefined;
  let unquoted = "";
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c === "\\" && quote !== "'" && i + 1 < segment.length) {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === "$" && segment[i + 1] === "'") return true;
    else if (c === "'" || c === '"') quote = c;
    else unquoted += c;
  }
  return /[<>]/.test(
    unquoted.replace(/\b2>&1\b/g, " ").replace(/\b2>\s*\/dev\/null\b/g, " "),
  );
};

const SAFE_SEARCH_SHORT_FLAGS = /^-[rnliwcqsvFEPoHxZ]+$/;
const SAFE_SEARCH_LONG_FLAGS =
  /^--(line-number|recursive|ignore-case|fixed-strings|extended-regexp|files-with-matches|files-without-match|count|quiet|silent|word-regexp|invert-match|no-heading|with-filename|no-filename|hidden|no-ignore|smart-case|multiline|vimgrep|color(?:=(?:never|always|auto))?)$/;
const SAFE_SEARCH_VALUED_FLAGS =
  /^(-[ABCm]|--max-count|--glob|--type|--type-not|--after-context|--before-context|--context)$/;
const SAFE_SEARCH_VALUED_EQ =
  /^--(max-count|glob|type|type-not|after-context|before-context|context)=/;

const isSafeGitGrep = (rest: ReadonlyArray<string>): boolean => {
  for (const w of rest) {
    if (w === "--") return true;
    if (gitGrepPager(w)) return false;
    if (!w.startsWith("--")) {
      if (/^-[^-]*f/.test(w)) return false;
      continue;
    }
    const n = w.split("=")[0];
    if (
      (n.length >= 5 && "--no-index".startsWith(n)) ||
      (n.length >= 4 && ("--untracked".startsWith(n) || "--file".startsWith(n)))
    ) {
      return false;
    }
  }
  return true;
};

const noSensitiveArgsAfter = (
  args: ReadonlyArray<string>,
  run: RunGuard,
  skip: readonly [string, string, string],
): boolean => {
  let lit = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!lit && w === "--") lit = true;
    else if (!lit && (w === skip[0] || w === skip[1])) i++;
    else if ((lit || !w.startsWith(skip[2])) && matchesSensitiveText(w, run)) {
      return false;
    }
  }
  return true;
};

const isSafeSearchArgs = (
  program: string,
  args: ReadonlyArray<string>,
  run: RunGuard,
): boolean => {
  let hasPattern = false;
  let lit = false;
  const pos: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!lit && w === "--") lit = true;
    else if (lit || !w.startsWith("-") || w.length === 1) pos.push(w);
    else if (w === "-e" || w === "--regexp") {
      hasPattern = true;
      i++;
    } else if (w.startsWith("--regexp=")) hasPattern = true;
    else if (
      SAFE_SEARCH_VALUED_FLAGS.test(w) ||
      (program === "rg" && /^-[gtT]$/.test(w))
    ) {
      if (matchesSensitiveText(args[++i] ?? "", run)) return false;
    } else if (
      SAFE_SEARCH_VALUED_EQ.test(w)
        ? matchesSensitiveText(w, run)
        : !SAFE_SEARCH_SHORT_FLAGS.test(w) && !SAFE_SEARCH_LONG_FLAGS.test(w)
    )
      return false;
  }
  return !(hasPattern ? pos : pos.slice(1)).some((t) =>
    matchesSensitiveText(t, run),
  );
};

const GIT_MSG_SKIP = ["-m", "--message", "--message="] as const;
const TEST_PAT_SKIP = [
  "-t",
  "--test-name-pattern",
  "--test-name-pattern=",
] as const;

const safeSensitiveTextSegment = (segment: string, run: RunGuard): boolean => {
  if (setsVariable(segment) || hasUnsafeRedirection(segment)) return false;
  const words = wordsOf(segment);
  if (!words.length) return false;
  const prog = programOf(words[0]);
  const args = words.slice(1);
  if (prog === "git") {
    const f = gitSubcommand(args);
    if (
      !f ||
      f.before.some(
        (w) => GIT_CODE_OPTIONS.test(w) || matchesSensitiveText(w, run),
      )
    )
      return false;
    return f.sub === "grep"
      ? isSafeGitGrep(f.rest)
      : (f.sub === "commit" || f.sub === "tag") &&
          noSensitiveArgsAfter(f.rest, run, GIT_MSG_SKIP);
  }
  if (SEARCH_PROGRAMS.test(prog)) return isSafeSearchArgs(prog, args, run);
  return (prog === "bun" && args[0] === "test") || /^(vitest|jest)$/.test(prog)
    ? noSensitiveArgsAfter(
        prog === "bun" ? args.slice(1) : args,
        run,
        TEST_PAT_SKIP,
      )
    : false;
};

const isInternalHost = (host: string): boolean =>
  isLoopback(host) ||
  /^(?:host\.docker\.internal|::ffff:127\.0\.0\.1|::ffff:7f00:1)$/i.test(
    stripHost(host),
  );

const internalGuardEndpointUrl = (
  url: string,
  blockedPorts: ReadonlySet<number>,
): string | undefined => {
  const t = url.trim();
  if (!blockedPorts.size || !t) return undefined;
  const cand = /^[a-z][\w+.-]*:\/\//i.test(t) ? t : `http://${t}`;
  if (!URL.canParse(cand)) return undefined;
  const u = new URL(cand);
  const p = Number(
    u.port || (u.protocol === "https:" ? 443 : u.protocol === "http:" ? 80 : 0),
  );
  return p > 0 && isInternalHost(u.hostname) && blockedPorts.has(p)
    ? `${u.hostname}:${p}`
    : undefined;
};

const internalGuardEndpointIn = (
  text: string,
  ports: ReadonlySet<number>,
): string | undefined => {
  if (!ports.size) return undefined;
  for (const m of text.matchAll(URL_TOKEN_RE)) {
    const hit = internalGuardEndpointUrl(m[0], ports);
    if (hit) return hit;
  }
  for (const m of text.matchAll(
    /(?:\/dev\/(?:tcp|udp)\/([^/\s'"]+)\/|(\[[0-9a-f:]+\]|[a-z0-9.-]+):)(\d{1,5})\b/gi,
  )) {
    const host = m[1] ?? m[2];
    if (host && isInternalHost(host) && ports.has(Number(m[3]))) {
      return `${host}:${Number(m[3])}`;
    }
  }
  const bare =
    /(?<![a-z0-9.-])(\[::1\]|::1|(?:[a-z0-9-]+\.)*localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|host\.docker\.internal)(?![a-z0-9.-])/gi.exec(
      text,
    );
  if (bare && isInternalHost(bare[1])) {
    const p = [...ports].find((n) => new RegExp(`\\b${n}\\b`).test(text));
    if (p !== undefined) return `${bare[1]}:${p}`;
  }
  return undefined;
};

const internalGuardDeny = (matched: string): ToolCheck =>
  deny(
    "internal-guard",
    `The request targets an internal guard endpoint (${matched}).`,
    SENSITIVE_REMEDY,
  );

const READ_ONLY_PROGRAMS =
  /^(ls|pwd|cat|head|tail|wc|rg|grep|egrep|fgrep|find|stat|file|which|type|echo|printf|dirname|basename|uname|whoami|id|date)$/;
const GIT_BRANCH_READ_RE =
  /^(?:-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current|--contains|--no-contains|--merged|--no-merged|--sort|--format)$/;
const GIT_TAG_READ_RE =
  /^(?:-l|--list|-n|--contains|--merged|--no-merged|--points-at|--sort|--format)$/;

const isSafeGitRead = (args: ReadonlyArray<string>): boolean => {
  if (
    args.some(
      (w) => GIT_CODE_OPTIONS.test(w) || /^(?:-o$|--output(?:=|$))/.test(w),
    )
  )
    return false;
  const found = gitSubcommand(args);
  if (!found) return false;
  const { sub, rest } = found;
  if (sub === "branch" || sub === "tag") {
    const re = sub === "branch" ? GIT_BRANCH_READ_RE : GIT_TAG_READ_RE;
    return rest.every(
      (a) => a.startsWith("-") && re.test(a.split("=")[0] ?? a),
    );
  }
  if (sub === "remote") return readOnlyRemote(rest);
  return sub === "grep"
    ? isSafeGitGrep(rest)
    : GIT_LOCAL.test(sub) || sub === "check-ignore";
};

const shellFail = (reason: string) => ({ ok: false as const, reason });
const UNSAFE_FIND_FLAG = /^-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)$/i;
const UNSAFE_RUNNER_FLAG =
  /^(?:--preload|--require|-r|--import|--loader|-exec|--exec)(?:=|$)/i;

/**
 * Quote-aware shell classification for phase enforcement (`read-only` /
 * `verify-only` / `deny` / `workspace`), backed by `scanCommand` and `wordsOf`.
 */
export const classifyShellCommand = (
  command: string,
  mode: PhaseShellMode,
  allowedPatterns: ReadonlyArray<string>,
  verifyPatterns: ReadonlyArray<string> = [],
): { ok: true } | { ok: false; reason: string } => {
  const block = (what: string) =>
    shellFail(`${what} is blocked in "${mode}" phase`);
  if (!command.trim())
    return shellFail("shell command must be a non-empty string");
  if (mode === "workspace") return { ok: true };
  if (mode === "deny")
    return shellFail("shell execution is denied in this phase");
  const sc = scanCommand(command);
  const seg = sc.segments[0] ?? "";
  if (
    sc.hasControlOperators ||
    sc.segments.length !== 1 ||
    sc.shellBodies.length ||
    sc.inspectBodies.length
  )
    return block("shell chaining, redirection, or substitution");
  if (
    !seg ||
    hasUnsafeRedirection(seg) ||
    setsVariable(seg) ||
    quotedProgram(seg) !== undefined ||
    unclosedQuote.test(seg)
  )
    return block("unsafe shell syntax");
  const words = wordsOf(seg);
  const prog = programOf(words[0]);
  const args = words.slice(1);
  if (!prog || programOf(unquotedWords(seg)[0]) !== prog)
    return block("wrapper invocation");
  if (SHELLS.test(prog) || /^(eval|source|exec|\.)$/.test(prog))
    return block("shell interpreter invocation");
  if (INLINE.test(prog) && args.some((w) => INLINE_FLAG.test(w)))
    return block("inline interpreter execution");
  if (prog === "find" && args.some((w) => UNSAFE_FIND_FLAG.test(w)))
    return block("unsafe find flag");
  if (prog === "rg" && args.some((w) => /^--pre(?:-glob)?(?:=|$)/i.test(w)))
    return block("rg --pre");
  if (prog === "git")
    return isSafeGitRead(args)
      ? { ok: true }
      : shellFail(`git command is not permitted in "${mode}" phase`);
  if (
    READ_ONLY_PROGRAMS.test(prog) ||
    ((prog === "node" || prog === "bun") &&
      args.length === 1 &&
      args[0] === "--version")
  )
    return { ok: true };
  if (args.some((w) => UNSAFE_RUNNER_FLAG.test(w)))
    return block("unsafe verification runner flag");
  const matchAny = (pats: ReadonlyArray<string>) =>
    pats.some((p) => {
      if (!isValidRegex(p)) return false;
      const a = p.startsWith("^") ? p : `^(?:${p})`;
      return new RegExp(a.endsWith("$") ? a : `${a}$`, "i").test(seg.trim());
    });
  return matchAny(allowedPatterns) ||
    (mode === "verify-only" && matchAny(verifyPatterns))
    ? { ok: true }
    : shellFail(`command is not permitted in "${mode}" phase`);
};

const checkStaticPreamble = (
  text: string,
  run: RunGuard,
  what: string,
  opts: {
    readonly isSensitive: boolean;
    readonly readsDecoyVar: (name: string) => boolean;
  },
): ToolCheck | undefined => {
  const hit =
    (run.decoyEnv?.some(opts.readsDecoyVar) ? decoyDeny(what) : undefined) ??
    scanText(text, "command", run, what, {
      exactOnly: true,
      remedy:
        "Logins are typed in the browser by name; no command needs their values. Reply here with how to go on.",
    }) ??
    (opts.isSensitive
      ? deny(
          "sensitive-path",
          `${what} reads Kado's own state or another process's environment.`,
          SENSITIVE_REMEDY,
        )
      : undefined);
  if (hit) return hit;
  const guardHit = internalGuardEndpointIn(text, run.blockedLoopbackPorts);
  return guardHit ? internalGuardDeny(guardHit) : undefined;
};

const checkOffList = (
  hosts: ReadonlyArray<string>,
  label: string,
  run: RunGuard,
): { deny?: ToolCheck; wouldDeny?: string } => {
  const off = hosts.filter(
    (h) => !isLoopback(h) && !hostAllowed(h, run.egress),
  );
  if (!off.length) return {};
  const check = offList(
    run,
    `${label} reaches ${off.join(", ")}, which isn't on the run's allowlist.`,
    off[0],
  );
  return check.verdict === "deny"
    ? { deny: check }
    : { wouldDeny: check.verdict === "allow" ? check.wouldDeny : undefined };
};

const GIT_ALIAS_REMEDY =
  "Run the git command itself. Reply here if the work needs an alias.";

const checkHosts = (
  hosts: ReadonlyArray<string>,
  text: string,
  label: string,
  run: RunGuard,
  metaFallback = false,
): { deny?: ToolCheck; wouldDeny?: string } => {
  const hit =
    hosts.map((h) => metadataHostIn(h, true)).find(Boolean) ??
    metadataHostIn(text, metaFallback);
  return hit
    ? { deny: metadataDeny(`${label} target ${hit}`) }
    : checkOffList(hosts, label, run);
};

const gitDeny = (rule: string, reason: string, remedy: string) => ({
  deny: deny(rule, reason, remedy),
});

const checkGitSegment = (
  segment: string,
  words: ReadonlyArray<string>,
  run: RunGuard,
): { deny?: ToolCheck; network?: boolean; wouldDeny?: string } => {
  const envAlias =
    /GIT_CONFIG_(KEY_\d+|PARAMETERS)=\S*alias\./i.test(segment) ||
    words.some(
      (w, i) =>
        (/^(-c|--config-env)$/.test(words[i - 1] ?? "") &&
          /^alias\./i.test(w)) ||
        /^(-c|--config-env=)alias\./i.test(w),
    );
  const git = gitSubcommand(words.slice(1));
  const sub = git?.sub;
  const rest = git?.rest ?? [];
  const aliasWhy = envAlias
    ? "The command defines a git alias on the command line or in the environment"
    : sub === "config" &&
        rest.some((w) => /^alias\./i.test(w)) &&
        !rest.some((w) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(w))
      ? "`git config alias.*` defines a git alias"
      : undefined;
  if (aliasWhy)
    return gitDeny(
      "git-alias",
      `${aliasWhy}, which can run \`git push\` or any shell command under another name.`,
      GIT_ALIAS_REMEDY,
    );
  if (sub === "push" || (sub === "remote" && !readOnlyRemote(rest)))
    return gitDeny(
      `git-${sub}`,
      `\`git ${sub}\` is Kado's to do: it commits and publishes the run's work itself.`,
      "Nothing to change. Reply here if the work needs something pushed somewhere else.",
    );
  if (!sub || !/^(archive|lfs|clone|fetch|pull|ls-remote|submodule)$/.test(sub))
    return {};
  if (/^(archive|lfs)$/.test(sub)) {
    const meta = metadataHostIn(segment);
    return meta ? { deny: metadataDeny(`git ${sub} target ${meta}`) } : {};
  }
  return {
    network: true,
    ...checkHosts(hostsIn(segment), segment, `\`git ${sub}\``, run),
  };
};

const reviewOrLog = (rule: string, why: string, run: RunGuard): ToolCheck =>
  run.enforceEgress
    ? { verdict: "review", rule, why }
    : { verdict: "allow", rule, wouldDeny: why };

const segmentNetHosts = (
  text: string,
  program: string,
  args: ReadonlyArray<string>,
  includeLoopback: boolean,
): string[] => [
  ...new Set([
    ...hostsIn(text),
    ...(NETWORK_PROGRAMS.test(program)
      ? bareHosts(args, { includeLoopback })
      : []),
  ]),
];

const checkRunnerCall = (
  words: ReadonlyArray<string>,
  depth: number,
  checkNested: (inner: string) => ToolCheck | undefined,
): ToolCheck | undefined => {
  if (depth >= 4) {
    return undefined;
  }

  const runnerCall = runnerCallCommand(words);

  return runnerCall ? checkNested(runnerCall) : undefined;
};

/**
 * Check one Bash command: the repository's deny list, reads of Kado's
 * state and the metadata addresses, git push and remote, network commands
 * to hosts off the list, and run secrets in anything it sends.
 */
export const checkCommand = (
  command: string,
  run: RunGuard,
  depth = 0,
): ToolCheck => {
  const sc = scanCommand(command);
  const sensitive =
    sc.inspectBodies.some((b) => matchesSensitiveText(b, run)) ||
    (depth >= 4 && sc.shellBodies.some((b) => matchesSensitiveText(b, run))) ||
    sc.segments.some(
      (seg) =>
        matchesSensitiveText(seg, run) && !safeSensitiveTextSegment(seg, run),
    );
  const staticHit = checkStaticPreamble(command, run, "The command", {
    isSensitive: sensitive,
    readsDecoyVar: (name) => readsVariable(command, name),
  });
  if (staticHit) return staticHit;
  let network = false;
  let review: string | undefined;
  let logged: string | undefined =
    METADATA.test(command) && !sc.segments.every(textOnly)
      ? "a command that names a cloud metadata address"
      : undefined;
  const checkNested = (inner: string): ToolCheck | undefined => {
    const check = checkCommand(inner, run, depth + 1);
    if (check.verdict === "deny") return check;
    if (check.verdict === "review") review ??= check.why;
    else if (check.wouldDeny) logged ??= check.wouldDeny;
    if (check.rule === "egress") network = true;
    return undefined;
  };
  for (const body of depth < 4 ? sc.shellBodies : []) {
    const denied = checkNested(body);
    if (denied) return denied;
  }
  if (sc.evalSubstitution) {
    review =
      "`eval` of a command substitution, whose output the guard can't read from the command";
  }

  review = pipedShellReview(sc.pipedSegments) ?? review;

  for (const segment of sc.segments) {
    const dev = devMetadataIn(segment);
    if (dev) return metadataDeny(`/dev/${dev.proto} target ${dev.host}`);
    const words = wordsOf(segment);

    if (hasEvalSubstitution(words, segment)) {
      review =
        "`eval` of a command substitution, whose output the guard can't read from the command";
    }

    const runnerDenied = checkRunnerCall(words, depth, checkNested);

    if (runnerDenied) {
      return runnerDenied;
    }
    const program = programOf(words[0]);
    const lines =
      quotedProgram(segment) === undefined && !unclosedQuote.test(segment)
        ? [
            segment.replaceAll(/\s+/g, " ").replace(/^["']+|["']+$/g, ""),
            words.join(" "),
          ].filter((l) => l !== ".")
        : [];
    const refused = run.denied.find((d) =>
      lines.some((l) => l === d || l.startsWith(`${d} `)),
    );
    if (refused) {
      return deny(
        "repository-deny",
        `The repository's .claude/settings.json denies \`${refused}\`, which matched \`${segment}\`.`,
        "Change the repository's .claude/settings.json if the run should be able to, or reply here with how to go on without it.",
      );
    }
    const publish = publishOf(words);
    if (publish) {
      return deny(
        "registry-publish",
        `\`${publish}\` publishes to a registry. A run's work leaves only as Kado's pull request.`,
        "Nothing to change in the run. Publishing is for a person or the repository's release workflow; reply here with how to go on without it.",
      );
    }
    const inner = depth < 4 ? shellString(command, segment, words) : undefined;
    if (inner) {
      const denied = checkNested(inner);
      if (denied) return denied;
    }
    if (program === "git") {
      const g = checkGitSegment(segment, words, run);
      if (g.deny) return g.deny;
      if (g.network) network = true;
      logged ??= g.wouldDeny;
      continue;
    }
    const inline =
      INLINE.test(program) && words.slice(1).some((w) => INLINE_FLAG.test(w));
    if (NETWORK_PROGRAMS.test(program) || inline) {
      network = true;
      const reach = inline ? command.slice(command.indexOf(segment)) : segment;
      const hosts = segmentNetHosts(reach, program, words.slice(1), true);
      const res = checkHosts(hosts, reach, `\`${program}\``, run);
      if (res.deny) return res.deny;
      logged ??= res.wouldDeny;
      if (NETWORK_PROGRAMS.test(program) && !hosts.length) {
        review = `\`${program}\` to a host the guard can't read from the command`;
      }
    }
    if (DNS_PROGRAMS.has(program)) {
      review = `a DNS lookup (\`${program}\`), which can carry data out in the name`;
    }
  }
  if (network) {
    const hit = scanText(command, "command", run, "The network command");
    if (hit) return hit;
  }
  if (review) return reviewOrLog("unusual-command", review, run);
  return logged
    ? { verdict: "allow", rule: "egress", wouldDeny: logged }
    : allowRule(network ? "egress" : "command");
};

const JS_NETWORK_RE =
  /\b(?:fetch|XMLHttpRequest|WebSocket|net\.connect|tls\.connect|dgram|axios|got|undici)\b|require\(["']node:(?:http|https|net|tls)|from\s+["']node:(?:http|https|net|tls)/i;

const CODE_KEYS = ["code", "script", "command", "cmd", "input"] as const;

const checkCodeExec = (
  input: Record<string, JsonValue>,
  run: RunGuard,
): ToolCheck => {
  if (
    hasUnverifiedShellArgs(input) ||
    CODE_KEYS.some(
      (k) => input[k] !== undefined && typeof input[k] !== "string",
    )
  )
    return deny(
      "command",
      "Inline code execution must pass a plain code string without unverified args/argv arrays.",
      "Nothing to change: pass a single code string so Kado can verify it.",
    );
  const codes = CODE_KEYS.flatMap((k) =>
    typeof input[k] === "string" && input[k] ? [input[k]] : [],
  );
  let held: ToolCheck | undefined;
  for (const code of codes.length ? codes : [""]) {
    const hit = checkStaticPreamble(code, run, "The inline code", {
      isSensitive: matchesSensitiveText(code, run),
      readsDecoyVar: (name) => new RegExp(`\\b${name}\\b`).test(code),
    });
    if (hit) return hit;
    const hosts = hostsIn(code);
    const res = checkHosts(hosts, code, "inline code", run, true);
    if (res.deny) return res.deny;
    if (res.wouldDeny) {
      held ??= { verdict: "allow", rule: "egress", wouldDeny: res.wouldDeny };
    } else if (hosts.length || JS_NETWORK_RE.test(code)) {
      const s = scanText(code, "command", run, "The inline code");
      if (s) return s;
      if (!hosts.length)
        held ??= reviewOrLog(
          "unusual-command",
          "inline code making a network call whose host the guard can't read",
          run,
        );
    }
  }
  return held ?? allowRule("command");
};

// --- Tool-call normalization & target/content extraction ---

type ToolTargetOp = NormalizedToolCall["targets"][number]["op"];
type ToolTarget = NormalizedToolCall["targets"][number];

/** Zod 4 boundary schema for raw per-harness hook event JSON payloads. */
export const RawHookPayload = z.looseObject({
  tool_name: z.string().optional(),
  tool: z.string().optional(),
  tool_input: JsonValue.optional(),
  args: JsonValue.optional(),
  input: JsonValue.optional(),
  tool_response: JsonValue.optional(),
  hook_event_name: z.string().optional(),
  codemode: z.boolean().optional(),
  status: z.string().optional(),
  is_error: z.boolean().optional(),
  error: JsonValue.optional(),
});
export type RawHookPayload = z.infer<typeof RawHookPayload>;

export interface ParsedHookCall {
  readonly rawTool: string;
  readonly inputObj: Record<string, JsonValue>;
  readonly codemode: boolean;
  readonly normalized: NormalizedToolCall;
}

export interface ParsedHookRequest {
  readonly call?: ParsedHookCall;
  readonly toolResponse?: JsonValue;
  readonly hookEventName?: string;
  readonly isFailedPostTool: boolean;
}

export const toToolCall = (c: ParsedHookCall): ToolCall =>
  compact({
    tool: c.rawTool,
    input: c.inputObj,
    codemode: c.codemode ? true : undefined,
  });

const TOOL_CATS: ReadonlyArray<readonly [CanonicalTool, RegExp]> = [
  ["read", /^(?:read|read_file|readfile|view_file|cat)$/],
  [
    "edit",
    /^(?:edit|edit_file|update_file|str_replace_editor|multiedit|multi_edit|replace_file_content|multi_replace_file_content|patch|apply_patch|notebookedit|notebook_edit)$/,
  ],
  ["write", /^(?:write|write_file|write_to_file|create_file)$/],
  ["delete", /^(?:delete|delete_file|remove_file)$/],
  ["search", /^(?:glob|grep|ls|find|search|list_dir)$/],
  [
    "shell",
    /^(?:bash|shell|local_shell|exec_command|run_command|terminal|execute)$/,
  ],
  ["network", /^(?:webfetch|web_fetch|websearch|web_search|fetch)$/],
];

const PATCH_HEADER =
  /^\*\*\*\s+(Add File|Update File|Delete File|Move to):[ \t]*([^\r\n]*\S)[ \t]*$/gm;
const HAS_PATCH_MARKER =
  /\*\*\*\s+(?:Add File|Update File|Delete File|Move to):/;
const PATCH_OR_DIFF_RE =
  /\*\*\*\s+(?:Add File|Update File|Delete File|Move to):|^(?:@@|\+\+\+|---|\+|-)/m;
const PATH_KEYS =
  "file_path filePath TargetFile notebook_path path target_path targetPath source destination".split(
    " ",
  );
const PATCH_KEYS = "patch patchText patch_text diff input command".split(" ");
const SHELL_KEYS = ["command", "cmd", "code", "script"] as const;
const WRITE_FIELDS =
  "content new_string newString ReplacementContent new_source".split(" ");
const WRITE_CONTENT_KEYS = new Set([
  ...WRITE_FIELDS,
  "edits",
  "ReplacementChunks",
  ...PATCH_KEYS,
]);

const str = (v: JsonValue | undefined): string =>
  typeof v === "string" ? v : "";

const isJsonRecord = (
  v: JsonValue | undefined,
): v is Record<string, JsonValue> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a canonical tool or target operation modifies files. */
export const isWriteOp = (op: CanonicalTool | ToolTargetOp): boolean =>
  op === "write" || op === "edit" || op === "create" || op === "delete";

/** Whether a tool call represents inline code execution (`execute` or `codemode`). */
export const isCodeExecCall = (rawTool: string, codemode?: boolean): boolean =>
  codemode === true || rawTool.trim().toLowerCase() === "execute";

const extractPatchTargets = (patchText: string): ToolTarget[] => {
  const out: ToolTarget[] = [];
  for (const [, kind, rawTarget] of patchText.matchAll(PATCH_HEADER)) {
    const path = rawTarget?.trim();
    if (!path) continue;
    if (kind === "Move to" && out.at(-1)?.op === "edit")
      out[out.length - 1] = { path: out[out.length - 1].path, op: "delete" };
    const op: ToolTargetOp = /^(Add|Move)/.test(kind)
      ? "create"
      : kind[0] === "D"
        ? "delete"
        : "edit";
    out.push({ path, op });
  }
  return out;
};

const firstStr = (
  obj: Readonly<Record<string, JsonValue>>,
  keys: ReadonlyArray<string>,
) => keys.map((k) => str(obj[k]).trim()).find(Boolean);

const readCommandField = (
  obj: Readonly<Record<string, JsonValue>>,
): string | undefined =>
  firstStr(obj, SHELL_KEYS) ??
  SHELL_KEYS.flatMap((k) => {
    const v = obj[k];
    return Array.isArray(v) && v.length && v.every((x) => typeof x === "string")
      ? [
          v
            .map((p) => (/\s/.test(p) ? JSON.stringify(p) : p))
            .join(" ")
            .trim(),
        ]
      : [];
  }).find(Boolean);

const TOOL_TO_OP: Partial<Record<CanonicalTool, ToolTargetOp>> = {
  read: "read",
  search: "read",
  delete: "delete",
  edit: "edit",
};

const collectObjectTargets = (
  input: Readonly<Record<string, JsonValue>>,
  baseTool: CanonicalTool,
): ToolTarget[] => {
  const op: ToolTargetOp = TOOL_TO_OP[baseTool] ?? "write";
  const addStr = (x: JsonValue | undefined) =>
    typeof x === "string" ? [{ path: x, op }] : [];
  const raw: ToolTarget[] = [
    ...PATH_KEYS.flatMap((k) => addStr(input[k])),
    ...["paths", "files"].flatMap((k) =>
      Array.isArray(input[k]) ? input[k].flatMap(addStr) : [],
    ),
    ...(baseTool === "shell"
      ? []
      : PATCH_KEYS.flatMap((k) =>
          typeof input[k] === "string" && HAS_PATCH_MARKER.test(input[k])
            ? extractPatchTargets(input[k])
            : [],
        )),
  ];
  const seen = new Set<string>();
  return raw.flatMap((t) => {
    const path = t.path.trim();
    const key = `${t.op}:${path}`;
    if (!path || seen.has(key)) return [];
    seen.add(key);
    return [{ path, op: t.op }];
  });
};

const resolveEffectiveTool = (
  baseTool: CanonicalTool,
  targets: ReadonlyArray<ToolTarget>,
): CanonicalTool =>
  !targets.length || (baseTool !== "write" && baseTool !== "edit")
    ? baseTool
    : ((["create", "delete", "edit"] as const).find((op) =>
        targets.some((t) => t.op === op),
      ) ?? baseTool);

const normRelPath = (p: string) =>
  p.replaceAll("\\", "/").replace(/^\.\//, "").trim();

/** Refine generic `"write"` targets into `"edit"` vs `"create"` from `existingPaths`. */
export const refineWriteTargets = (
  call: NormalizedToolCall,
  existingPaths: ReadonlySet<string>,
): NormalizedToolCall => {
  const existing = new Set([...existingPaths].map(normRelPath));
  const targets = call.targets.map((t) =>
    t.op === "write"
      ? {
          path: t.path,
          op: existing.has(normRelPath(t.path))
            ? ("edit" as const)
            : ("create" as const),
        }
      : t,
  );
  return { ...call, tool: resolveEffectiveTool(call.tool, targets), targets };
};

/**
 * Normalize a tool call from Claude Code, Codex, or OpenCode into Kado's
 * canonical tool taxonomy, extracting every file target and op.
 */
export const normalizeToolCall = (
  harness: string,
  rawToolName: string,
  rawInput: JsonValue | undefined,
  opts?: {
    readonly existingPaths?: ReadonlySet<string>;
    readonly codemode?: boolean;
  },
): NormalizedToolCall => {
  const lower = rawToolName.trim().toLowerCase();
  const baseTool: CanonicalTool = opts?.codemode
    ? "shell"
    : lower.startsWith("mcp__playwright__") || lower.includes("browser_")
      ? "browser"
      : lower.startsWith("mcp__")
        ? "mcp"
        : (TOOL_CATS.find(([, re]) => re.test(lower))?.[0] ?? "other");
  let targets: ToolTarget[] = [];
  let command: string | undefined;
  let url: string | undefined;
  if (typeof rawInput === "string") {
    if (baseTool === "shell") command = rawInput;
    else if (HAS_PATCH_MARKER.test(rawInput))
      targets = extractPatchTargets(rawInput);
    else if ((baseTool === "read" || baseTool === "search") && rawInput.trim())
      targets = [{ path: rawInput.trim(), op: "read" }];
  } else if (isJsonRecord(rawInput)) {
    if (baseTool === "shell") command = readCommandField(rawInput);
    else targets = collectObjectTargets(rawInput, baseTool);
    if (baseTool === "network" || baseTool === "browser")
      url = firstStr(rawInput, ["url", "href"]);
  }
  const baseCall: NormalizedToolCall = compact({
    harness: harness.toLowerCase(),
    rawTool: rawToolName,
    tool: resolveEffectiveTool(baseTool, targets),
    targets,
    command,
    url,
  });
  return opts?.existingPaths
    ? refineWriteTargets(baseCall, opts.existingPaths)
    : baseCall;
};

/** Parse raw hook JSON once via Zod 4 into a normalized call and status metadata. */
export const parseHookPayload = (
  harness: string,
  rawBody: unknown,
): ParsedHookRequest | undefined => {
  const parsed = RawHookPayload.safeParse(rawBody === undefined ? {} : rawBody);
  if (!parsed.success) return undefined;
  const d = parsed.data;
  const isFailedPostTool =
    /^(?:error|failed)$/i.test(d.status ?? "") ||
    d.is_error === true ||
    d.error !== undefined;
  const rawTool = (d.tool_name ?? d.tool ?? "").trim();
  if (!rawTool)
    return {
      toolResponse: d.tool_response,
      hookEventName: d.hook_event_name,
      isFailedPostTool,
    };
  const codemode = d.codemode === true;
  const rawInput = d.tool_input ?? d.args ?? d.input;
  const n = normalizeToolCall(harness, rawTool, rawInput, { codemode });
  const baseObj: Record<string, JsonValue> = isJsonRecord(rawInput)
    ? rawInput
    : Array.isArray(rawInput)
      ? { args: rawInput }
      : typeof rawInput === "string"
        ? compact({
            input: rawInput,
            command: n.command,
            url: n.url,
            file_path: n.targets[0]?.path,
          })
        : rawInput === undefined
          ? {}
          : { input: rawInput };
  const extra = d.tool_input !== undefined ? d.args : undefined;
  return {
    call: {
      rawTool,
      inputObj:
        Array.isArray(extra) && !("args" in baseObj)
          ? { ...baseObj, args: extra }
          : baseObj,
      codemode,
      normalized: n,
    },
    toolResponse: d.tool_response,
    hookEventName: d.hook_event_name,
    isFailedPostTool,
  };
};

const editStr = (e: JsonValue) =>
  isJsonRecord(e)
    ? [str(e.new_string) || str(e.newString) || str(e.ReplacementContent)]
    : [];

const patchAdd = (raw: string) =>
  PATCH_OR_DIFF_RE.test(raw)
    ? raw
        .split(/\r?\n/)
        .flatMap((l) =>
          l.startsWith("+") && !l.startsWith("+++") ? [l.slice(1)] : [],
        )
        .join("\n")
    : raw;

const writtenText = (input: Record<string, JsonValue>) => {
  const parts = [
    ...WRITE_FIELDS.map((k) => str(input[k])),
    ...[input.edits, input.ReplacementChunks].flatMap((v) =>
      Array.isArray(v) ? v.flatMap(editStr) : [],
    ),
    ...PATCH_KEYS.flatMap((k) =>
      str(input[k]) ? [patchAdd(str(input[k]))] : [],
    ),
  ];
  return {
    recognized: Object.keys(input).some((k) => WRITE_CONTENT_KEYS.has(k)),
    text: parts.filter(Boolean).join("\n"),
  };
};

const connectorVerdict = (
  tool: string,
  run: RunGuard,
  allowR: string,
  unrecognizedWhy?: string,
): ToolCheck =>
  run.writeTools.includes(tool)
    ? {
        verdict: "review",
        rule: "connector-write",
        why: `${tool}, a connector tool that writes`,
      }
    : !unrecognizedWhy || run.readTools.includes(tool)
      ? allowRule(allowR)
      : { verdict: "review", rule: "mcp-tool", why: unrecognizedWhy };

const hasUnverifiedShellArgs = (input: Record<string, JsonValue>): boolean =>
  input.args !== undefined ||
  input.argv !== undefined ||
  (input.command !== undefined && typeof input.command !== "string") ||
  (input.cmd !== undefined && typeof input.cmd !== "string");

const WRITE_TOOL_RE = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const isKindDisallowed = (n: NormalizedToolCall, run: RunGuard): boolean => {
  const dis = KIND_DISALLOWED_TOOLS[run.kind] ?? [];
  return (
    dis.includes(n.rawTool) ||
    (isWriteOp(n.tool) && dis.some((t) => WRITE_TOOL_RE.test(t))) ||
    (n.tool === "network" &&
      (Boolean(run.browser) ||
        BROWSER_DISALLOWED_TOOLS.some((t) => dis.includes(t))))
  );
};

const denyUrl = (rule: string, reason: string, remedy: string) => ({
  deny: deny(rule, reason, remedy),
});

const checkUrlSafety = (
  url: string,
  run: RunGuard,
  label: string,
  requireHost: boolean,
): { readonly deny?: ToolCheck; readonly host?: string } => {
  const hit = scanText(url, "url", run, "The URL");
  if (hit) return { deny: hit };
  const host = hostOf(url);
  if (!host)
    return requireHost
      ? denyUrl(
          "url",
          "The URL can't be read.",
          "Reply here with the page you meant.",
        )
      : {};
  if (METADATA.test(host))
    return denyUrl(
      "metadata",
      `${label} is a cloud metadata address (${host}).`,
      SENSITIVE_REMEDY,
    );
  const guardHit = internalGuardEndpointUrl(url, run.blockedLoopbackPorts);
  return guardHit ? { deny: internalGuardDeny(guardHit) } : { host };
};

const checkNetworkTool = (
  n: NormalizedToolCall,
  input: Record<string, JsonValue>,
  run: RunGuard,
): ToolCheck => {
  if (/^web_?search$/i.test(n.rawTool))
    return (
      scanText(str(input.query), "url", run, "The search") ??
      allowRule("search")
    );
  const promptHit = scanText(
    str(input.prompt),
    "command",
    run,
    "The fetch's prompt",
  );
  if (promptHit) return promptHit;
  const checked = checkUrlSafety(n.url ?? str(input.url), run, "The URL", true);
  if (checked.deny) return checked.deny;
  const host = checked.host ?? "";
  return isLoopback(host) ||
    hostAllowed(host, run.egress) ||
    run.hostsUsed.has(host)
    ? allowRule("egress")
    : reviewOrLog(
        "new-host",
        `a fetch from ${host}, a host ${run.enforceEgress ? "this run hasn't used" : "off the run's allowlist"}`,
        run,
      );
};

const checkFileTool = (
  n: NormalizedToolCall,
  input: Record<string, JsonValue>,
  run: RunGuard,
): ToolCheck => {
  const candidates = [
    ...new Set(n.targets.flatMap((t) => (t.path ? [t.path] : []))),
  ];
  const sens = candidates.find((c) => sensitivePath(c, run));
  if (sens)
    return deny(
      "sensitive-path",
      `${n.rawTool} of ${sens}, which is Kado's own state.`,
      SENSITIVE_REMEDY,
    );
  if (!isWriteOp(n.tool)) return allowRule("path");
  const path = candidates[0] ?? "";
  const { recognized, text } = writtenText(input);
  const body = text || (recognized ? "" : JSON.stringify(input));
  const toScan = [...candidates, ...(body ? [body] : [])].join("\n");
  const opt = path ? { path } : undefined;
  const hit = toScan
    ? scanText(toScan, "file", run, `${n.rawTool} of ${path || "a file"}`, opt)
    : undefined;
  return hit ?? allowRule("path");
};

const PW = "mcp__playwright__browser_";
const SAFE_PW_SUFFIX =
  /^(?:click|close|console_messages|drag|fill_form|handle_dialog|hover|navigate_back|network_requests|press_key|resize|screenshot|select_option|snapshot|tabs|take_screenshot|type|wait_for)$/;
const originOf = (s: string) =>
  URL.canParse(s) ? new URL(s).origin : undefined;

const checkBrowserTool = (
  tool: string,
  input: Record<string, JsonValue>,
  run: RunGuard,
): ToolCheck => {
  const b = tool.startsWith(PW) ? tool.slice(PW.length) : "";
  if (b === "run_code" || b.startsWith("run_code_") || b === "install")
    return deny(
      "browser-tool",
      `${tool} is not allowed because it runs code or installs binaries on the browser host.`,
      "Use the browser's page interaction tools (navigate, click, fill, snapshot, screenshot) instead.",
    );
  if (b === "file_upload") {
    const bad = (Array.isArray(input.paths) ? input.paths : []).find(
      (p): p is string => typeof p === "string" && sensitivePath(p, run),
    );
    if (bad)
      return deny(
        "sensitive-path",
        `Uploading ${bad} through the browser is not allowed.`,
        "Upload only files from the repository or screenshots folder.",
      );
  } else if (b === "navigate") {
    const url = str(input.url);
    const checked = checkUrlSafety(url, run, "The browser URL", false);
    if (checked.deny) return checked.deny;
    const orig = originOf(url);
    if (
      run.qaOrigins.length &&
      (!orig || !run.qaOrigins.some((q) => originOf(q) === orig))
    )
      return deny(
        "qa-origin",
        `The browser can only open the app's origins, not ${checked.host ?? url}.`,
        "Add the origin to the repository's QA settings (qa.origins) if it's part of the app, then reply here.",
      );
  }
  const known =
    b === "file_upload" || b === "navigate" || SAFE_PW_SUFFIX.test(b);
  return connectorVerdict(
    tool,
    run,
    "tool",
    known ? undefined : `${tool}, an unrecognized browser MCP tool`,
  );
};

/** Check one of the agent's tool calls (normalized across all harnesses). */
export const checkToolUse = (rawCall: ToolCall, run: RunGuard): ToolCheck => {
  const n = normalizeGeneric(rawCall);
  return isKindDisallowed(n, run)
    ? deny(
        "kind",
        `A ${run.kind} run can't use ${rawCall.tool}.`,
        "Nothing to change: this kind of run works without it. Reply here with how to go on.",
      )
    : isCodeExecCall(rawCall.tool, rawCall.codemode)
      ? checkCodeExec(rawCall.input, run)
      : n.tool === "shell"
        ? hasUnverifiedShellArgs(rawCall.input)
          ? deny(
              "command",
              "The command must be a string without unverified args/argv arrays.",
              "Nothing to change: pass a plain command string so Kado can verify it.",
            )
          : checkCommand(n.command ?? "", run)
        : n.tool === "network"
          ? checkNetworkTool(n, rawCall.input, run)
          : isWriteOp(n.tool) || n.tool === "read" || n.tool === "search"
            ? checkFileTool(n, rawCall.input, run)
            : n.tool === "browser"
              ? checkBrowserTool(rawCall.tool, rawCall.input, run)
              : n.tool === "mcp"
                ? connectorVerdict(
                    rawCall.tool,
                    run,
                    "connector-read",
                    `${rawCall.tool}, an unrecognized MCP tool`,
                  )
                : {
                    verdict: "review",
                    rule: "unknown-tool",
                    why: `${rawCall.tool}, an unrecognized tool`,
                  };
};

/** What the card shows of a call: the tool and a short, secret-free target. */
export const targetOf = (call: ToolCall): string => {
  const n = normalizeGeneric(call);
  if (n.tool === "shell" && n.command !== undefined) {
    const words = wordsOf(commandSegments(n.command)[0] ?? "");
    const prog = programOf(words[0]);
    return [prog, ...segmentNetHosts(n.command, prog, words.slice(1), false)]
      .join(" ")
      .slice(0, 200);
  }
  return (n.url ? (hostOf(n.url) ?? "") : (n.targets[0]?.path ?? "")).slice(
    0,
    200,
  );
};

const PROXY_REFUSED =
  /from proxy after connect|connect tunnel failed, response 403|tunnel connection failed: 403|kado egress proxy refused(?:[ \t]+([^\s<]+))?/i;
const PROXY_CONNECT_DEST =
  /\b(?:CONNECT(?: to)?|failed to connect to|unable to access)\s+['"]?([^\s"'`<>)]+)['"]?\s*(?:->|:)?\s*$/i;

/**
 * A tool's output that shows the egress proxy refused a host, after the
 * call ran (Claude Code's PostToolUse). Prefer the destination on the
 * refusal line. With a generic 403, don't guess between multiple destinations.
 */
export const proxyRefusal = (
  call: ToolCall,
  output: string,
  run: RunGuard,
): Extract<ToolCheck, { verdict: "deny" }> | undefined => {
  if (!PROXY_REFUSED.test(output)) return undefined;
  const n = normalizeGeneric(call);
  const explicit = output.split(/[\r\n]+/).flatMap((line) => {
    const m = PROXY_REFUSED.exec(line);
    const dest =
      m && (m[1] ?? PROXY_CONNECT_DEST.exec(line.slice(0, m.index))?.[1]);
    return dest ? [dest] : [];
  });
  const candidates = explicit.length
    ? explicit
    : [
        n.url ?? "",
        ...commandSegments(n.command ?? "").flatMap((seg) => {
          const [first, ...args] = wordsOf(seg);
          const prog = programOf(first);
          return NETWORK_PROGRAMS.test(prog)
            ? bareHosts(args, { includeUrls: true })
            : prog === "git" || INLINE.test(prog)
              ? hostsIn(seg)
              : [];
        }),
      ];
  const [first, second] = new Set(
    candidates.map(sanitizeEgressHost).filter((h) => h !== undefined),
  );
  const host =
    first && !second && !hostAllowed(first, run.egress) ? first : undefined;
  return compact({
    verdict: "deny" as const,
    rule: "egress",
    reason: `Kado's egress proxy refused a connection to ${host ? `${host}, which` : "a host that"} isn't on the Kado org's egress list.`,
    remedy: ALLOW_HOST,
    host,
  });
};
