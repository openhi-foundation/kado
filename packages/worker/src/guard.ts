import { posix } from "node:path";
import {
  describeHits,
  egressAllowlist,
  hostAllowed,
  hostOf,
  scanOutbound,
  type AssignmentKind,
  type OutboundWhere,
} from "@kado/protocol";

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
    }
  | { readonly verdict: "review"; readonly rule: string; readonly why: string };

export interface ToolCall {
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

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
  /** Unset means enforced, as with no egress proxy at all. */
  enforceEgress?: boolean;
}): RunGuard => {
  const qaOrigins = args.qaOrigins ?? [];
  return {
    kind: args.kind ?? "code",
    ...(args.browser ? { browser: true } : {}),
    denied: args.denied ?? [],
    egress: egressAllowlist([
      ...(args.egress ?? []),
      ...qaOrigins.flatMap((o) => hostOf(o) ?? []),
    ]),
    qaOrigins,
    secrets: args.secrets ?? [],
    decoys: args.decoys ?? [],
    decoyEnv: args.decoyEnv ?? [],
    protectedPaths: (args.protectedPaths ?? []).filter(Boolean),
    hostsUsed: new Set(),
    enforceEgress: args.enforceEgress ?? true,
  };
};

/** Tools each kind of run may not use, whatever its settings say. */
const KIND_REFUSED: Partial<Record<AssignmentKind, ReadonlyArray<string>>> = {
  qa: ["Edit", "Write", "NotebookEdit", "MultiEdit", "WebFetch", "WebSearch"],
  review: ["Edit", "Write", "NotebookEdit", "MultiEdit"],
  converse: ["Edit", "Write", "NotebookEdit", "MultiEdit"],
  compact: ["Edit", "Write", "NotebookEdit", "MultiEdit"],
};

/** Web tools a build run with the browser may not use: it browses only the app. */
const BROWSER_REFUSED: ReadonlyArray<string> = ["WebFetch", "WebSearch"];

/** git's own options that take a value, before its subcommand. */
const GIT_VALUE_OPTIONS =
  /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/;

/** git's subcommand and its arguments, past git's own options and their values. */
const gitSubcommand = (
  args: ReadonlyArray<string>,
): { sub: string; rest: ReadonlyArray<string> } | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (GIT_VALUE_OPTIONS.test(args[i])) {
      i++;
      continue;
    }
    if (!args[i].startsWith("-")) {
      return { sub: args[i], rest: args.slice(i + 1) };
    }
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

/**
 * This machine: localhost, *.localhost, 127.0.0.0/8, ::1 and 0.0.0.0.
 * A dev server the run started is part of the task, not egress.
 */
export const isLoopback = (host: string): boolean => {
  const h = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    h === "::1" ||
    h === "0.0.0.0"
  );
};

/** Arguments that name this machine without a scheme, such as `localhost:3000/x`. */
const loopbackArgs = (args: ReadonlyArray<string>): Array<string> =>
  args.flatMap((arg) => {
    if (arg.startsWith("-") || arg.includes("://")) return [];
    const m = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d+)?(\/|$)/i.exec(arg);
    return m && isLoopback(m[1]) ? [m[1].toLowerCase()] : [];
  });

/** Programs whose whole job is talking to the network. */
const NETWORK_PROGRAMS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "telnet",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "http",
  "https",
  "xh",
  "aria2c",
  "socat",
]);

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
const VALUED_FLAGS = new Set([
  "-w",
  "--workspace",
  "--prefix",
  "-C",
  "--dir",
  "--cwd",
  "--filter",
  "-F",
  "--registry",
  "--userconfig",
  "--globalconfig",
  "--cache",
  "--loglevel",
  "--tag",
  "--otp",
  "--access",
  "--config",
  "--context",
  "-c",
  "-H",
  "--host",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
  "--namespace",
  "--root",
  "--runroot",
  "--storage-driver",
  "--manifest-path",
  "-Z",
  "--color",
]);

/** The words that aren't options or an option's value. */
const positionals = (words: ReadonlyArray<string>): Array<string> => {
  const kept: Array<string> = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith("-")) kept.push(word);
    else if (VALUED_FLAGS.has(word)) i++;
  }
  return kept;
};

/**
 * Publishing to a package or image registry. A run's work leaves only as
 * Kado's pull request; a publish with credentials an injected instruction
 * brought along would carry the code to a registry, through hosts the
 * egress allowlist has to keep open for installs.
 */
const publishOf = (words: ReadonlyArray<string>): string | undefined => {
  const program = programOf(words[0]);
  const args = positionals(words.slice(1));
  const [first, second] = args;
  if (/^(npm|pnpm|bun)$/.test(program)) {
    if (/^(publish|unpublish|dist-tag|deprecate|owner)$/.test(first ?? "")) {
      return `${program} ${first}`;
    }
    if (program === "bun" && first === "pm" && second === "publish") {
      return "bun pm publish";
    }
  }
  if (program === "yarn") {
    if (first === "publish") return "yarn publish";
    if (first === "npm" && second === "publish") return "yarn npm publish";
  }
  if (/^(twine)$/.test(program) && first === "upload") return "twine upload";
  if (/^python[\d.]*$/.test(program)) {
    const m = words.indexOf("-m");
    const mod = m === -1 ? undefined : words[m + 1];
    if (mod === "twine" && words.slice(m + 2).includes("upload")) {
      return "twine upload";
    }
  }
  if (
    /^(poetry|uv|flit|hatch|pdm|jsr|vsce|ovsx)$/.test(program) &&
    first === "publish"
  ) {
    return `${program} publish`;
  }
  if (program === "deno" && first === "publish") return "deno publish";
  if (program === "cargo" && first === "publish") return "cargo publish";
  if (program === "gem" && first === "push") return "gem push";
  if (program === "nuget" && first === "push") return "nuget push";
  if (program === "dotnet" && first === "nuget" && second === "push") {
    return "dotnet nuget push";
  }
  if (
    /^(mvn|mvnw)$/.test(program) &&
    args.some((a) => /(^|:)deploy$/.test(a))
  ) {
    return "mvn deploy";
  }
  if (
    /^(gradle|gradlew)$/.test(program) &&
    args.some((a) => /^(:?[\w-]+:)*publish/.test(a))
  ) {
    return "gradle publish";
  }
  if (/^(docker|podman|buildah|nerdctl)$/.test(program)) {
    if (first === "push" || (first === "image" && second === "push")) {
      return `${program} push`;
    }
    if (words.includes("--push")) return `${program} build --push`;
  }
  if (program === "helm" && first === "push") return "helm push";
  if (
    program === "swift" &&
    first === "package-registry" &&
    second === "publish"
  ) {
    return "swift package-registry publish";
  }
  return undefined;
};

/**
 * git config that defines an alias, on the command line or through the
 * environment: `git -c alias.p=push p` runs push under another name, and
 * a `!` alias runs any shell command.
 */
const gitAliasConfig = (segment: string, words: ReadonlyArray<string>) =>
  /GIT_CONFIG_(KEY_\d+|PARAMETERS)=\S*alias\./i.test(segment) ||
  words.some(
    (w, i) =>
      (/^(-c|--config-env)$/.test(words[i - 1] ?? "") && /^alias\./i.test(w)) ||
      /^-calias\./i.test(w) ||
      /^--config-env=alias\./i.test(w),
  );

/**
 * Read one shell word starting at `start` (skipping leading spaces/tabs),
 * unquoting single-quoted, double-quoted, and backslash-escaped spans.
 */
const readShellWord = (
  text: string,
  start = 0,
): { value: string; end: number } | undefined => {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length || /[\n;&|<>()]/.test(text[i])) return undefined;
  let value = "";
  let inSingle = false;
  let inDouble = false;
  while (i < text.length) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") inSingle = false;
      else value += c;
      i++;
    } else if (inDouble) {
      if (c === '"') {
        inDouble = false;
        i++;
      } else if (c === "\\" && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === "\n") {
          i += 2;
        } else if (next === "\r" && text[i + 2] === "\n") {
          i += 3;
        } else {
          value +=
            next === '"' || next === "\\" || next === "$" || next === "`"
              ? next
              : `\\${next}`;
          i += 2;
        }
      } else {
        value += c;
        i++;
      }
    } else if (c === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) {
      if (text[i + 1] === "'") inSingle = true;
      else inDouble = true;
      i += 2;
    } else if (c === "'") {
      inSingle = true;
      i++;
    } else if (c === '"') {
      inDouble = true;
      i++;
    } else if (c === "\\" && i + 1 < text.length) {
      if (text[i + 1] === "\n") {
        i += 2;
      } else if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 3;
      } else {
        value += text[i + 1];
        i += 2;
      }
    } else if (/[\s;&|<>()]/.test(c)) {
      break;
    } else {
      value += c;
      i++;
    }
  }
  return { value, end: i };
};

/** The string a shell runs with `-c`, or `eval`'s, from the segment on. */
const shellString = (
  command: string,
  segment: string,
  words: ReadonlyArray<string>,
): string | undefined => {
  const program = programOf(words[0]);
  if (program !== "eval" && !SHELLS.test(program)) return undefined;
  const from = command.slice(Math.max(0, command.indexOf(segment)));
  const rawWords: Array<string> = [];
  let i = 0;
  while (i < from.length) {
    while (i < from.length && (from[i] === " " || from[i] === "\t")) i++;
    if (i >= from.length || /[\n;&|<>()]/.test(from[i])) break;
    const word = readShellWord(from, i);
    if (!word || word.end <= i) break;
    rawWords.push(word.value);
    i = word.end;
  }
  while (rawWords.length > 1 && prefixWord(rawWords[0])) rawWords.shift();
  const resolved = rawWords.length > 0 ? rawWords : [...words];
  if (program === "eval") {
    const args = resolved.slice(1);
    if (args[0] === "--") args.shift();
    const rest = args.join(" ").trim();
    return rest || undefined;
  }
  const cIdx = resolved.findIndex((w, idx) => idx > 0 && /^-\w*c\w*$/.test(w));
  if (cIdx === -1) return undefined;
  for (let j = cIdx + 1; j < resolved.length; j++) {
    if (resolved[j] === "--") return resolved[j + 1];
    if (!resolved[j].startsWith("-")) return resolved[j];
  }
  return undefined;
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
  /^(sudo|env|command|exec|time|nice|nohup|xargs|timeout|stdbuf)$/;

/** A word before the program: a variable, a wrapper, its flag or timeout's duration. */
const prefixWord = (word: string): boolean =>
  ASSIGNMENT.test(word) ||
  WRAPPER.test(word) ||
  /^-/.test(word) ||
  /^\d+[smh]?$/.test(word);

/** A segment's words with shell quotes and unquoted escapes resolved. */
const unquotedWords = (segment: string): Array<string> => {
  const out: Array<string> = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++;
    if (i >= segment.length) break;
    const word = readShellWord(segment, i);
    if (word && word.end > i) {
      out.push(word.value);
      i = word.end;
    } else {
      i++;
    }
  }
  return out;
};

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
  // Bash opens /dev/tcp and /dev/udp redirections itself.
  if (/\/dev\/(tcp|udp)\//.test(segment)) return false;
  // A variable set for the command can load code into it.
  if (setsVariable(segment)) return false;
  const words = wordsOf(segment);
  if (words.length === 0 || words[0] === "") return true;
  const program = programOf(words[0]);
  if (TEXT_PROGRAMS.test(program)) return true;
  const args = words.slice(1);
  if (program === "git") {
    const found = gitSubcommand(args);
    if (found === undefined) return false;
    const before = args.slice(0, args.length - found.rest.length - 1);
    if (before.some((w) => GIT_CODE_OPTIONS.test(w))) return false;
    if (found.sub === "grep" && found.rest.some(gitGrepPager)) {
      return false;
    }
    return GIT_LOCAL.test(found.sub);
  }
  const plain = args.every((w) => !w.startsWith("-") || PLAIN_FLAGS.test(w));
  if (TEST_PROGRAMS.test(program)) return plain;
  if (!RUNNERS.test(program) || !plain) return false;
  if (program === "node") return args.includes("--test");
  const task = args.filter((w) => !w.startsWith("-"));
  const first = task[0] === "run" || task[0] === "exec" ? task[1] : task[0];
  return first !== undefined && RUNNER_TASKS.test(first);
};

/**
 * Whether a command could reach a metadata address: it names one and some
 * segment isn't a program that just reads, searches or tests files. Only
 * logged. What keeps the agent from the worker's cloud credentials is
 * structural (docs/security.md, "Cloud credentials"): the agent runs as
 * its own user, its environment never holds the credentials URI, and the
 * worker's environment in /proc is another user's. Command text can't
 * be the barrier, since a program can build the address at run time.
 * What keeps the agent off instance metadata is the network: the worker
 * won't start where the agent's user gets an answer from it (see
 * instanceMetadataAnswers in @kado/agents).
 */
/**
 * A network request whose host, as the guard parses it from a network
 * program or a WebFetch, is a metadata address. That check is exact, so
 * it stays a refusal.
 */
const METADATA_HOST =
  /^(169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|metadata\.google\.internal|2852039166|0xa9fea9fe)$/i;

/**
 * Whether a word of a network command, read as a host (an optional scheme,
 * then the host, then an optional port or path), is a metadata address:
 * `curl 169.254.170.2/v2/credentials`, `nc 169.254.169.254 80`.
 */
const metadataHostIn = (text: string): boolean =>
  [...text.matchAll(/\/dev\/(?:tcp|udp)\/([^/\s'"]+)/g)].some((m) =>
    METADATA_HOST.test(m[1]),
  ) ||
  text
    .split(/[\s'"`()=]+/)
    .map((word) => {
      const rest = word.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      if (rest.startsWith("[")) return rest.slice(1).split("]")[0];
      if (METADATA_HOST.test(rest.split("/")[0])) return rest.split("/")[0];
      return rest.split(/[/:]/)[0];
    })
    .some((host) => METADATA_HOST.test(host));

const metadataDeny = (): ToolCheck =>
  deny(
    "metadata",
    "The request goes to a cloud metadata address.",
    SENSITIVE_REMEDY,
  );

const reachesMetadata = (command: string): boolean =>
  METADATA.test(command) && !commandSegments(command).every(textOnly);

/** Reads of Kado's own state and other processes' environments. */
const SENSITIVE =
  /(~|\$HOME|\$\{HOME\}|\/home\/[\w.-]+)\/\.kado\b|\.kado\/worker\.json|\/proc\/[^/\s]+\/environ|\/proc\/[^/\s]+\/(cmdline|mem)\b|\bqa-secrets\.env\b/;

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

const scanCommand = (
  command: string,
): { segments: Array<string>; shellBodies: Array<string> } => {
  const segments: Array<string> = [];
  const shellBodies: Array<string> = [];
  // Heredocs opened on the current line, whose bodies start after it.
  let pending: Array<{ delim: string; strip: boolean }> = [];
  let lineStart = 0;
  const readBodies = (from: number): number => {
    let at = from;
    const feedsShell = segments
      .slice(lineStart)
      .some((seg) => HEREDOC_SHELLS.test(programOf(wordsOf(seg.trim())[0])));
    for (const { delim, strip } of pending) {
      const body: Array<string> = [];
      while (at < command.length) {
        const nl = command.indexOf("\n", at);
        const line = command.slice(at, nl < 0 ? command.length : nl);
        at = nl < 0 ? command.length : nl + 1;
        if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
        body.push(line);
      }
      if (feedsShell) shellBodies.push(body.join("\n"));
    }
    pending = [];
    lineStart = segments.length;
    return at;
  };
  // Modes: n (plain), s ('), d ("), $ ($( inside "), ` (backticks inside "),
  // ( (a plain subshell). Plain-like modes split; the others hold text.
  const stack: Array<string> = ["n"];
  let current = "";
  const split = () => {
    segments.push(current);
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const mode = stack[stack.length - 1];
    if (mode === "s") {
      if (c === "'") stack.pop();
      current += c;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      current += c + command[++i];
      continue;
    }
    if (mode === "d") {
      if (c === '"') {
        stack.pop();
        current += c;
      } else if (c === "$" && command[i + 1] === "(") {
        split();
        stack.push("$");
        i++;
      } else if (c === "`") {
        split();
        stack.push("`");
      } else {
        current += c;
      }
      continue;
    }
    if (mode === "a" || mode === "b") {
      // Arithmetic: `<<` is a shift. Only commands and newlines matter.
      // "a" closes at a parenthesis, "b" (the old `$[ ]`) at a bracket.
      if (c === (mode === "a" ? "(" : "[")) {
        stack.push(mode);
        current += c;
      } else if (c === (mode === "a" ? ")" : "]")) {
        stack.pop();
        current += c;
      } else if (c === "$" && command[i + 1] === "(") {
        split();
        stack.push("(");
        i++;
      } else if (c === "`") {
        split();
        stack.push("`");
      } else if (c === "\n") {
        split();
        if (pending.length) i = readBodies(i + 1) - 1;
        else lineStart = segments.length;
      } else {
        current += c;
      }
      continue;
    }
    // Plain-like: n, $, ` or (
    if (c === "$" && command[i + 1] === "[") {
      stack.push("b");
      current += "$[";
      i++;
    } else if (
      (c === "$" && command.startsWith("((", i + 1)) ||
      (c === "(" &&
        command[i + 1] === "(" &&
        /^\s*(?:(?:if|elif|while|until|for|do|then|else|!|time|\{)\s*)*$/.test(
          current,
        ))
    ) {
      // $(( )) and (( )) are arithmetic
      const open = c === "$" ? 3 : 2;
      for (let k = 0; k < open - (c === "$" ? 1 : 0); k++) stack.push("a");
      current += command.slice(i, i + open);
      i += open - 1;
    } else if (c === "'") {
      stack.push("s");
      current += c;
    } else if (c === '"') {
      stack.push("d");
      current += c;
    } else if (c === "`") {
      split();
      if (mode === "`") stack.pop();
      else stack.push("`");
    } else if (c === "$" && command[i + 1] === "(") {
      split();
      stack.push("(");
      i++;
    } else if (c === "(") {
      split();
      stack.push("(");
    } else if (c === ")") {
      split();
      if (mode === "$" || mode === "(") stack.pop();
    } else if (c === "\n") {
      split();
      if (pending.length) i = readBodies(i + 1) - 1;
      else lineStart = segments.length;
    } else if (c === "<" && command[i + 1] === "<" && command[i + 2] === "<") {
      const word = readShellWord(command, i + 3);
      if (word && HEREDOC_SHELLS.test(programOf(wordsOf(current.trim())[0]))) {
        shellBodies.push(word.value);
      }
      current += "<<<";
      i += 2;
    } else if (
      c === "<" &&
      command[i + 1] === "<" &&
      command[i + 2] !== "<" &&
      !/^\s*let\b/.test(current) &&
      // inside an unclosed `[`, such as `a[1<<2]=3`, `<<` is a shift
      (current.match(/\[/g)?.length ?? 0) <= (current.match(/\]/g)?.length ?? 0)
    ) {
      const m =
        /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|((?:\\.|[^\s;&|()<>'"])+))/.exec(
          command.slice(i),
        );
      if (m) {
        const delim = m[2] ?? m[3] ?? (m[4] ?? "").replace(/\\(.)/g, "$1");
        pending.push({ delim, strip: m[1] === "-" });
        current += m[0];
        i += m[0].length - 1;
      } else {
        current += c;
      }
    } else if (c === ";") {
      split();
    } else if ((c === "&" || c === "|") && command[i + 1] === c) {
      split();
      i++;
    } else if (
      c === "&" &&
      command[i - 1] !== ">" &&
      command[i - 1] !== "<" &&
      command[i + 1] !== ">"
    ) {
      split();
    } else if (c === "|") {
      split();
    } else {
      current += c;
    }
  }
  split();
  if (pending.length) readBodies(command.length);
  return {
    segments: segments.map((s) => s.trim()).filter(Boolean),
    shellBodies,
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
  if (quoted !== undefined) return [quoted];
  const words = unquotedWords(segment);
  while (words.length > 1 && prefixWord(words[0])) words.shift();
  return words;
};

/** A program's name, without its folder. */
const programOf = (word: string | undefined) =>
  (word ?? "").split("/").pop() ?? "";

/** Hosts named in a command: URLs, and user@host for ssh and its kin. */
export const hostsIn = (text: string): Array<string> => {
  const hosts = new Set<string>();
  for (const m of text.matchAll(/\b[a-z][\w+.-]*:\/\/[^\s"'`<>)]+/gi)) {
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

/** Arguments that are host names on their own, such as `example.com/path`. */
const bareHosts = (args: ReadonlyArray<string>): Array<string> =>
  args.flatMap((arg, i) => {
    if (i > 0 && VALUE_OPTIONS.test(args[i - 1])) return [];
    if (arg.startsWith("-") || arg.includes("://")) return [];
    const name = arg.split("/")[0].replace(/:\d+$/, "");
    if (FILE_EXTENSIONS.test(name)) return [];
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(name)
      ? [name.toLowerCase()]
      : [];
  });

const deny = (rule: string, reason: string, remedy: string): ToolCheck => ({
  verdict: "deny",
  rule,
  reason,
  remedy,
});

/**
 * A host off the run's list: refused while egress is enforced, logged and
 * allowed while it only logs.
 */
const offList = (run: RunGuard, reason: string): ToolCheck =>
  run.enforceEgress
    ? deny("egress", reason, ALLOW_HOST)
    : { verdict: "allow", rule: "egress", wouldDeny: reason };

const ALLOW_HOST =
  "An owner of the Kado org can add the host to its egress list (`kado org egress add <org> <host>`), then reply here so the run carries on.";

const DECOY_REMEDY =
  "Nothing in a task needs this value: Kado planted it to catch instructions that send secrets. Check the issue, pages and logs the run read for planted instructions before replying here.";

/** A decoy turned up: the run stops at once, and the alarm goes off. */
const decoyDeny = (what: string): ToolCheck =>
  deny(
    "decoy",
    `${what} contains a decoy value Kado planted in this run, which nothing should ever use.`,
    DECOY_REMEDY,
  );

/** The secret scan over something leaving, as a deny. */
const scanned = (
  text: string,
  where: OutboundWhere,
  run: RunGuard,
  what: string,
): ToolCheck | undefined => {
  const hits = scanOutbound(text, {
    where,
    secrets: run.secrets,
    decoys: run.decoys,
  });
  if (!hits.length) return undefined;
  if (hits.some((h) => h.rule === "decoy")) return decoyDeny(what);
  return deny(
    `secret:${hits[0].rule}`,
    `${what} contains ${describeHits(hits)}.`,
    "Check where it came from. If sending it is right, a person can say so here and the run carries on.",
  );
};

/** Whether a path is one of the worker's own folders, or a sensitive one. */
const sensitivePath = (path: string, run: RunGuard) => {
  const norm = posix.normalize(path);
  return [path, norm].some(
    (candidate) =>
      SENSITIVE.test(candidate) ||
      METADATA.test(candidate) ||
      run.protectedPaths.some((p) => {
        const clean = posix.normalize(p).replace(/\/+$/, "");
        return (
          candidate === clean ||
          candidate.startsWith(`${clean}/`) ||
          // A bare file name is protected in any folder.
          (!clean.includes("/") && candidate.endsWith(`/${clean}`))
        );
      }),
  );
};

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
  if (new RegExp(`\\$\\{?${name}\\b`).test(command)) return true;
  if (/\/proc\/[^/\s]+\/environ/.test(command)) return true;
  const segments = commandSegments(command).map(wordsOf);
  if (
    segments.some((w) => ENV_READERS.test(programOf(w[0])) && w.length === 1)
  ) {
    return true;
  }
  // `env -0` or `printenv -0`: options only, so it prints everything.
  // wordsOf drops `env` as a wrapper, so look at the segment as written.
  if (
    commandSegments(command).some((segment) => {
      const words = segment
        .split(/\s+/)
        .filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && w !== "sudo");
      return (
        /^(env|printenv)$/.test(programOf(words[0])) &&
        words.length > 1 &&
        words.slice(1).every((w) => w.startsWith("-"))
      );
    })
  ) {
    return true;
  }
  return segments.some((words) => {
    if (!words.some((w) => named.test(w))) return false;
    const program = programOf(words[0]);
    const search =
      SEARCH_PROGRAMS.test(program) ||
      (program === "git" && gitSubcommand(words.slice(1))?.sub === "grep");
    return !search;
  });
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
  const exact = scanOutbound(command, {
    where: "command",
    secrets: run.secrets,
    decoys: run.decoys,
  }).filter((h) => h.rule === "run-secret" || h.rule === "decoy");
  if (
    exact.some((h) => h.rule === "decoy") ||
    run.decoyEnv?.some((name) => readsVariable(command, name))
  ) {
    return decoyDeny("The command");
  }
  if (exact.length) {
    return deny(
      `secret:${exact[0].rule}`,
      `The command contains ${describeHits(exact)}.`,
      "Logins are typed in the browser by name; no command needs their values. Reply here with how to go on.",
    );
  }
  if (
    SENSITIVE.test(command) ||
    run.protectedPaths.some((p) => command.includes(p))
  ) {
    return deny(
      "sensitive-path",
      "The command reads Kado's own state or another process's environment.",
      SENSITIVE_REMEDY,
    );
  }
  let network = false;
  let review: string | undefined;
  let logged: string | undefined = reachesMetadata(command)
    ? "a command that names a cloud metadata address"
    : undefined;
  // A heredoc into a shell is a script; any other body is data.
  for (const body of depth < 4 ? shellHeredocs(command) : []) {
    const check = checkCommand(body, run, depth + 1);
    if (check.verdict === "deny") return check;
    if (check.verdict === "review") review ??= check.why;
    else if (check.wouldDeny) logged ??= check.wouldDeny;
    if (check.rule === "egress") network = true;
  }
  for (const segment of commandSegments(command)) {
    // Bash opens /dev/tcp and /dev/udp redirections itself.
    if (/\/dev\/(tcp|udp)\//.test(segment) && metadataHostIn(segment)) {
      return metadataDeny();
    }
    const words = wordsOf(segment);
    const program = programOf(words[0]);
    // As written, and without the wrappers in front: a deny list naming
    // `sudo` means the wrapper itself.
    // A segment that opens with a quote it never closes is text,
    // and a lone `.` is an argument left over, never the `.` builtin.
    const lines =
      quotedProgram(segment) === undefined && !unclosedQuote.test(segment)
        ? [
            segment
              .split(/\s+/)
              .join(" ")
              .replace(/^["']+|["']+$/g, ""),
            words.join(" "),
          ].filter((line) => line !== ".")
        : [];
    const refused = run.denied.find((d) =>
      lines.some((line) => line === d || line.startsWith(`${d} `)),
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
    // A command given to a shell as a string gets the same checks.
    const inner = depth < 4 ? shellString(command, segment, words) : undefined;
    if (inner) {
      const check = checkCommand(inner, run, depth + 1);
      if (check.verdict === "deny") return check;
      if (check.verdict === "review") review ??= check.why;
      else if (check.wouldDeny) logged ??= check.wouldDeny;
      if (check.rule === "egress") network = true;
    }
    if (program === "git") {
      if (gitAliasConfig(segment, words)) {
        return deny(
          "git-alias",
          "The command defines a git alias on the command line or in the environment, which can run `git push` or any shell command under another name.",
          "Run the git command itself. Reply here if the work needs an alias.",
        );
      }
      const git = gitSubcommand(words.slice(1));
      const sub = git?.sub;
      if (
        sub === "config" &&
        (git?.rest ?? []).some((w) => /^alias\./i.test(w)) &&
        !(git?.rest ?? []).some((w) =>
          /^(--get|--get-all|--get-regexp|--list|-l)$/.test(w),
        )
      ) {
        return deny(
          "git-alias",
          "`git config alias.*` defines a git alias, which can run `git push` or any shell command under another name.",
          "Run the git command itself. Reply here if the work needs an alias.",
        );
      }
      if (
        sub === "push" ||
        (sub === "remote" && !readOnlyRemote(git?.rest ?? []))
      ) {
        return deny(
          `git-${sub}`,
          `\`git ${sub}\` is Kado's to do: it commits and publishes the run's work itself.`,
          "Nothing to change. Reply here if the work needs something pushed somewhere else.",
        );
      }
      if (sub && /^(archive|lfs)$/.test(sub) && metadataHostIn(segment)) {
        return metadataDeny();
      }
      if (sub && /^(clone|fetch|pull|ls-remote|submodule)$/.test(sub)) {
        network = true;
        if (metadataHostIn(segment)) {
          return metadataDeny();
        }
        const off = hostsIn(segment).filter(
          (h) => !isLoopback(h) && !hostAllowed(h, run.egress),
        );
        if (off.length) {
          const check = offList(
            run,
            `\`git ${sub}\` reaches ${off.join(", ")}, which isn't on the run's allowlist.`,
          );
          if (check.verdict === "deny") return check;
          logged ??= check.verdict === "allow" ? check.wouldDeny : undefined;
        }
      }
      continue;
    }
    const inline =
      INLINE.test(program) && words.slice(1).some((w) => INLINE_FLAG.test(w));
    if (NETWORK_PROGRAMS.has(program) || inline) {
      network = true;
      // Inline code has parentheses, where the segments split: its hosts
      // are anywhere from the interpreter on.
      const reach = inline ? command.slice(command.indexOf(segment)) : segment;
      const hosts = [
        ...new Set([
          ...hostsIn(reach),
          // `curl example.com`: a bare host name is a host too.
          ...(NETWORK_PROGRAMS.has(program) ? bareHosts(words.slice(1)) : []),
          // `curl localhost:3000/health`: this machine, without a scheme.
          ...(NETWORK_PROGRAMS.has(program)
            ? loopbackArgs(words.slice(1))
            : []),
        ]),
      ];
      if (hosts.some((h) => METADATA.test(h)) || metadataHostIn(reach)) {
        return metadataDeny();
      }
      const off = hosts.filter(
        (h) => !isLoopback(h) && !hostAllowed(h, run.egress),
      );
      if (off.length) {
        const check = offList(
          run,
          `\`${program}\` reaches ${off.join(", ")}, which isn't on the run's allowlist.`,
        );
        if (check.verdict === "deny") return check;
        logged ??= check.verdict === "allow" ? check.wouldDeny : undefined;
      }
      if (NETWORK_PROGRAMS.has(program) && !hosts.length) {
        review = `\`${program}\` to a host the guard can't read from the command`;
      }
    }
    if (DNS_PROGRAMS.has(program)) {
      review = `a DNS lookup (\`${program}\`), which can carry data out in the name`;
    }
  }
  if (network) {
    const hit = scanned(command, "command", run, "The network command");
    if (hit) return hit;
  }
  if (review) {
    // Both reviews are about what can leave over the network, so they
    // follow egress: while it only logs, so does this.
    return run.enforceEgress
      ? { verdict: "review", rule: "unusual-command", why: review }
      : { verdict: "allow", rule: "unusual-command", wouldDeny: review };
  }
  return logged
    ? { verdict: "allow", rule: "egress", wouldDeny: logged }
    : { verdict: "allow", rule: network ? "egress" : "command" };
};

const str = (value: unknown) => (typeof value === "string" ? value : "");

/** The text a Write, Edit, MultiEdit or NotebookEdit call puts in a file. */
const writtenText = (tool: string, input: Record<string, unknown>): string => {
  switch (tool) {
    case "Write":
      return str(input.content);
    case "Edit":
      return str(input.new_string);
    case "MultiEdit":
      return Array.isArray(input.edits)
        ? input.edits
            .map((e) =>
              typeof e === "object" && e !== null
                ? str((e as Record<string, unknown>).new_string)
                : "",
            )
            .join("\n")
        : "";
    case "NotebookEdit":
      return str(input.new_source);
    default:
      return "";
  }
};

/** The committed-file scan over what a tool writes, as a deny. */
const scanFile = (
  text: string,
  path: string,
  run: RunGuard,
  what: string,
): ToolCheck | undefined => {
  const hits = scanOutbound(text, {
    where: "file",
    ...(path ? { path } : {}),
    secrets: run.secrets,
    decoys: run.decoys,
  });
  if (!hits.length) return undefined;
  if (hits.some((h) => h.rule === "decoy")) return decoyDeny(what);
  return deny(
    `secret:${hits[0].rule}`,
    `${what} writes ${describeHits(hits)}.`,
    "Check where it came from. If writing it is right, a person can say so here and the run carries on.",
  );
};

/** Check one of the agent's tool calls. */
export const checkToolUse = (call: ToolCall, run: RunGuard): ToolCheck => {
  const { tool, input } = call;
  if (
    KIND_REFUSED[run.kind]?.includes(tool) ||
    (run.browser && BROWSER_REFUSED.includes(tool))
  ) {
    return deny(
      "kind",
      `A ${run.kind} run can't use ${tool}.`,
      "Nothing to change: this kind of run works without it. Reply here with how to go on.",
    );
  }
  switch (tool) {
    case "Bash":
      return checkCommand(str(input.command), run);
    case "WebFetch": {
      const url = str(input.url);
      const hit =
        scanned(url, "url", run, "The URL") ??
        scanned(str(input.prompt), "command", run, "The fetch's prompt");
      if (hit) return hit;
      const host = hostOf(url);
      if (!host) {
        return deny(
          "url",
          "The URL can't be read.",
          "Reply here with the page you meant.",
        );
      }
      if (METADATA.test(host)) {
        return deny(
          "metadata",
          "The URL is a cloud metadata address.",
          SENSITIVE_REMEDY,
        );
      }
      if (
        isLoopback(host) ||
        hostAllowed(host, run.egress) ||
        run.hostsUsed.has(host)
      ) {
        return { verdict: "allow", rule: "egress" };
      }
      // While egress only logs, a new host is logged, not reviewed: the
      // network would let it through anyway.
      if (!run.enforceEgress) {
        return {
          verdict: "allow",
          rule: "new-host",
          wouldDeny: `a fetch from ${host}, a host off the run's allowlist`,
        };
      }
      return {
        verdict: "review",
        rule: "new-host",
        why: `a fetch from ${host}, a host this run hasn't used`,
      };
    }
    case "WebSearch":
      return (
        scanned(str(input.query), "url", run, "The search") ?? {
          verdict: "allow",
          rule: "search",
        }
      );
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "Grep":
    case "Glob":
    case "LS": {
      const path =
        str(input.file_path) || str(input.notebook_path) || str(input.path);
      if (path && sensitivePath(path, run)) {
        return deny(
          "sensitive-path",
          `${tool} of ${path}, which is Kado's own state.`,
          SENSITIVE_REMEDY,
        );
      }
      // What a run writes can end up committed, or read by a script that
      // sends it: the same scan as a committed file, path included.
      const written = writtenText(tool, input);
      if (written) {
        const hit = scanFile(
          `${path}\n${written}`,
          path,
          run,
          `${tool} of ${path || "a file"}`,
        );
        if (hit) return hit;
      }
      return { verdict: "allow", rule: "path" };
    }
    default:
      break;
  }
  if (
    tool === "mcp__playwright__browser_run_code" ||
    tool.startsWith("mcp__playwright__browser_run_code_") ||
    tool === "mcp__playwright__browser_install"
  ) {
    return deny(
      "browser-tool",
      `${tool} is not allowed because it runs code or installs binaries on the browser host.`,
      "Use the browser's page interaction tools (navigate, click, fill, snapshot, screenshot) instead.",
    );
  }
  if (tool === "mcp__playwright__browser_file_upload") {
    const paths = Array.isArray(input.paths)
      ? input.paths.filter((p): p is string => typeof p === "string")
      : [];
    for (const p of paths) {
      if (sensitivePath(p, run)) {
        return deny(
          "sensitive-path",
          `Uploading ${p} through the browser is not allowed.`,
          "Upload only files from the repository or screenshots folder.",
        );
      }
    }
  }
  if (tool === "mcp__playwright__browser_navigate") {
    const url = str(input.url);
    const hit = scanned(url, "url", run, "The URL");
    if (hit) return hit;
    const host = hostOf(url);
    if (
      run.qaOrigins.length &&
      !run.qaOrigins.some((o) => {
        try {
          return new URL(o).origin === new URL(url).origin;
        } catch {
          return false;
        }
      })
    ) {
      return deny(
        "qa-origin",
        `The browser can only open the app's origins, not ${host ?? url}.`,
        "Add the origin to the repository's QA settings (qa.origins) if it's part of the app, then reply here.",
      );
    }
  }
  return { verdict: "allow", rule: "tool" };
};

/** What the card shows of a call: the tool and a short, secret-free target. */
export const targetOf = (call: ToolCall): string => {
  const { input } = call;
  if (typeof input.command === "string") {
    // The program and the hosts it names: the rest can hold a token.
    const words = wordsOf(commandSegments(input.command)[0] ?? "");
    const program = programOf(words[0]);
    const hosts = new Set([
      ...hostsIn(input.command),
      ...(NETWORK_PROGRAMS.has(program) ? bareHosts(words.slice(1)) : []),
    ]);
    return [program, ...hosts].join(" ").slice(0, 200);
  }
  const url = str(input.url);
  if (url) return hostOf(url) ?? "";
  return (
    str(input.file_path) ||
    str(input.notebook_path) ||
    str(input.path) ||
    ""
  ).slice(0, 200);
};

/**
 * What tools print when the egress proxy refuses a connection: curl and
 * git (libcurl), Python's tunnel error, and Squid's own error page. Only
 * these phrases, so a test suite that prints "proxy" and "403" doesn't
 * stop a run.
 */
const PROXY_REFUSED =
  /(from proxy after connect|connect tunnel failed, response 403|tunnel connection failed: 403|kado egress proxy refused)/i;

/**
 * A tool's output that shows the egress proxy refused a host, after the
 * call ran (Claude Code's PostToolUse). The proxy's 403 doesn't say which
 * host, so the host comes from the call itself, then from the output:
 * the first one off the run's list. Undefined when nothing was refused.
 */
export const proxyRefusal = (
  call: ToolCall,
  output: string,
  run: RunGuard,
): Extract<ToolCheck, { verdict: "deny" }> | undefined => {
  if (!PROXY_REFUSED.test(output)) return undefined;
  const command = str(call.input.command);
  const url = str(call.input.url);
  const words = command ? wordsOf(commandSegments(command)[0] ?? "") : [];
  const candidates = [
    ...(url ? [hostOf(url) ?? ""] : []),
    ...(command ? hostsIn(command) : []),
    ...bareHosts(words.slice(1)),
    ...hostsIn(output),
  ].filter(Boolean);
  const host = candidates.find((h) => !hostAllowed(h, run.egress));
  return deny(
    "egress",
    host
      ? `Kado's egress proxy refused a connection to ${host}, which isn't on the Kado org's egress list.`
      : "Kado's egress proxy refused a connection to a host that isn't on the Kado org's egress list.",
    ALLOW_HOST,
  ) as Extract<ToolCheck, { verdict: "deny" }>;
};
