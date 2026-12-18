import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  assertOwnerOnlyMode,
  kadoHome,
  SAFE_ENV_KEY,
  writePrivateFile,
} from "@kado/worker";
import { resolveHostAdapter } from "./platform/registry";
import { nativeTarget } from "./platform/detect";
import type { HostOptions, LoginDeps } from "./platform/types";
import { CLAUDE_KEYCHAIN_SERVICE as keychainService } from "./platform/macos";
import { parseClaudeLogin as parseLogin } from "./credentials/claude";
import type { ClaudeLogin as StoredLogin } from "./credentials/claude";

export const CLAUDE_KEYCHAIN_SERVICE = keychainService;

export const parseClaudeLogin = parseLogin;

/**
 * A `claude login` (Claude subscription) on this computer, as Claude Code
 * stores it: in the macOS Keychain under "Claude Code-credentials", or in
 * ~/.claude/.credentials.json elsewhere. Both hold a short-lived access
 * token and a refresh token under `claudeAiOauth`.
 */
export type ClaudeLogin = StoredLogin;

/**
 * Reads this computer's `claude login`. On a Mac this asks the Keychain,
 * which may ask the person to allow it, so it's only done when they opt in
 * (`kado worker start --claude-login`). Undefined when there's none.
 */
export const readClaudeLogin = async ({
  os,
  ...deps
}: LoginDeps &
  Omit<HostOptions, "os"> & { readonly os?: string } = {}): Promise<
  ClaudeLogin | undefined
> =>
  resolveHostAdapter({
    ...deps,
    target:
      deps.target ??
      (deps.platform === undefined && os !== undefined
        ? nativeTarget(os)
        : undefined),
  }).runtime.readClaudeLogin(deps);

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
export const laptopModelCredentials = (
  args: HostOptions & {
    readonly env: NodeJS.ProcessEnv;
    readonly names: ReadonlyArray<string>;
    readonly useLogin: boolean;
    readonly login?: ClaudeLogin;
    readonly now?: number;
  },
): { env: Record<string, string>; notice?: string } => {
  const has = args.names.some((name) => args.env[name]);
  if (has) return { env: {} };
  const { claudeTokenHint } = resolveHostAdapter(args).guide;
  if (!args.useLogin) {
    return {
      env: {},
      notice: `no model key in this shell, so Claude Code has no route to the model in Kado's worker container. Kado doesn't use your claude login there unless asked: run \`claude setup-token\` and ${claudeTokenHint} (it lasts a year), or start with \`kado worker start --claude-login\` to use your current login until it expires.`,
    };
  }
  if (!args.login) {
    return {
      env: {},
      notice: `--claude-login: no claude login found on this computer. Run \`claude login\`, or \`claude setup-token\` and ${claudeTokenHint}.`,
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

const WORKER_ENV_FILE = "worker.env";

/** Path to the private env file read by the background worker service. */
export const workerEnvPath = (home: string = kadoHome()): string =>
  join(home, WORKER_ENV_FILE);

const parseWorkerEnvText = (
  text: string,
  allowedKeys?: ReadonlySet<string>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (!SAFE_ENV_KEY.test(key) || !value) continue;
    if (allowedKeys && !allowedKeys.has(key)) continue;
    result[key] = value;
  }
  return result;
};

/**
 * Reads allowlisted model keys from private `~/.kado/worker.env` for the
 * background worker service. Refuses group/world-readable files.
 */
export const readWorkerEnv = async (
  allowedKeys: ReadonlyArray<string>,
  home: string = kadoHome(),
): Promise<Record<string, string>> => {
  const path = workerEnvPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  await assertOwnerOnlyMode(path);
  return parseWorkerEnvText(text, new Set(allowedKeys));
};

const writeWorkerEnvFile = async (
  path: string,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<void> => {
  const lines = entries
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  await writePrivateFile(path, lines.length ? `${lines.join("\n")}\n` : "");
};

/**
 * Persists non-empty model key entries to private `~/.kado/worker.env`
 * without baking plaintext secrets into LaunchAgent/systemd unit files.
 */
export const writeWorkerEnv = async (
  entries: Record<string, string>,
  home: string = kadoHome(),
): Promise<string> => {
  const path = workerEnvPath(home);
  const existing = await readFile(path, "utf8")
    .then((text) => parseWorkerEnvText(text))
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    });
  const merged: Record<string, string> = { ...existing };
  for (const [key, value] of Object.entries(entries)) {
    if (!SAFE_ENV_KEY.test(key)) {
      throw new Error(`invalid environment variable name: ${key}`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(
        `environment variable ${key} contains invalid line breaks`,
      );
    }
    if (value) merged[key] = value;
  }
  await writeWorkerEnvFile(path, Object.entries(merged));
  return path;
};

/**
 * Removes named keys (or all keys when `keys` is empty) from `~/.kado/worker.env`.
 * Deletes the file when no keys remain. Returns the key names removed.
 */
export const removeWorkerEnvKeys = async (
  keys: ReadonlyArray<string> = [],
  home: string = kadoHome(),
): Promise<Array<string>> => {
  const path = workerEnvPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const existing = parseWorkerEnvText(text);
  const existingKeys = Object.keys(existing);
  if (keys.length === 0) {
    await rm(path, { force: true });
    return existingKeys.toSorted((a, b) => a.localeCompare(b));
  }
  const toDrop = new Set(keys);
  const removed = existingKeys
    .filter((k) => toDrop.has(k))
    .toSorted((a, b) => a.localeCompare(b));
  if (removed.length === 0) return [];
  const remaining = Object.entries(existing).filter(([k]) => !toDrop.has(k));
  if (remaining.length === 0) {
    await rm(path, { force: true });
    return removed;
  }
  await writeWorkerEnvFile(path, remaining);
  return removed;
};

/**
 * Returns only the entries from `saved` that are not already set in `shell`,
 * so explicit shell environment variables always take precedence over `worker.env`.
 */
export const mergeWorkerEnv = (
  saved: Record<string, string>,
  shell: NodeJS.ProcessEnv,
): Record<string, string> =>
  Object.fromEntries(Object.entries(saved).filter(([key]) => !shell[key]));
