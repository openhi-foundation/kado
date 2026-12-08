import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";

/**
 * A `claude login` (Claude subscription) on this computer, as Claude Code
 * stores it: in the macOS Keychain under "Claude Code-credentials", or in
 * ~/.claude/.credentials.json elsewhere. Both hold a short-lived access
 * token and a refresh token under `claudeAiOauth`.
 */
export interface ClaudeLogin {
  readonly accessToken: string;
  /** Milliseconds since the epoch, when Claude Code recorded it. */
  readonly expiresAt?: number;
}

/** Where Claude Code keeps a subscription login in the Keychain. */
export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

const keychain = (): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile(
      "security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
      { timeout: 60_000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );

/** The login's access token out of Claude Code's stored JSON. */
export const parseClaudeLogin = (text: string): ClaudeLogin | undefined => {
  try {
    const value = JSON.parse(text) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const oauth = value.claudeAiOauth;
    if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) {
      return undefined;
    }
    return {
      accessToken: oauth.accessToken,
      ...(typeof oauth.expiresAt === "number"
        ? { expiresAt: oauth.expiresAt }
        : {}),
    };
  } catch {
    return undefined;
  }
};

/**
 * Reads this computer's `claude login`. On a Mac this asks the Keychain,
 * which may ask the person to allow it, so it's only done when they opt in
 * (`kado worker start --claude-login`). Undefined when there's none.
 */
export const readClaudeLogin = async (
  deps: {
    readonly os?: string;
    readonly home?: string;
    readonly keychain?: () => Promise<string>;
    readonly readText?: (path: string) => Promise<string>;
  } = {},
): Promise<ClaudeLogin | undefined> => {
  const os = deps.os ?? platform();
  const home = deps.home ?? homedir();
  const readText = deps.readText ?? ((path) => readFile(path, "utf8"));
  if (os === "darwin") {
    const found = await (deps.keychain ?? keychain)().catch(() => undefined);
    const login = found ? parseClaudeLogin(found.trim()) : undefined;
    if (login) return login;
  }
  const file = await readText(join(home, ".claude", ".credentials.json")).catch(
    () => undefined,
  );
  return file ? parseClaudeLogin(file) : undefined;
};

/**
 * Which model credentials the laptop's worker container gets, and what to
 * tell the person. Keys already in the shell win. With `useLogin`, a
 * `claude login`'s access token goes to the container's model proxy as
 * CLAUDE_CODE_OAUTH_TOKEN, by name like every key, and never to the
 * agent. Kado doesn't refresh it: refreshing would rotate the login's
 * refresh token under Claude Code, signing the person out there. So it
 * lasts until it expires, and `claude setup-token` (a token that lasts a
 * year) is the lasting way.
 */
export const laptopModelCredentials = (args: {
  readonly env: NodeJS.ProcessEnv;
  readonly names: ReadonlyArray<string>;
  readonly useLogin: boolean;
  readonly login?: ClaudeLogin;
  readonly now?: number;
}): { env: Record<string, string>; notice?: string } => {
  const has = args.names.some((name) => args.env[name]);
  if (has) return { env: {} };
  if (!args.useLogin) {
    return {
      env: {},
      notice:
        "no model key in this shell, so Claude Code has no route to the model in Kado's worker container. Kado doesn't use your claude login there unless asked: run `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN (it lasts a year), or start with `kado worker start --claude-login` to use your current login until it expires.",
    };
  }
  if (!args.login) {
    return {
      env: {},
      notice:
        "--claude-login: no claude login found on this computer. Run `claude login`, or `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN.",
    };
  }
  const now = args.now ?? Date.now();
  const left =
    args.login.expiresAt !== undefined
      ? Math.round((args.login.expiresAt - now) / 60_000)
      : undefined;
  if (left !== undefined && left <= 0) {
    return {
      env: {},
      notice:
        "your claude login has expired; run any `claude` command to refresh it, then start again. `claude setup-token` gives a token that lasts a year.",
    };
  }
  return {
    env: { CLAUDE_CODE_OAUTH_TOKEN: args.login.accessToken },
    notice:
      left === undefined
        ? "using your claude login for the model proxy; runs fail once it expires. `claude setup-token` gives a token that lasts a year."
        : `using your claude login for the model proxy, for about ${left} more minutes; restart the worker after that, or use \`claude setup-token\` for a token that lasts a year.`,
  };
};
