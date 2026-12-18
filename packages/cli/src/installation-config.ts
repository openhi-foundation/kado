import { AuthConfig, KNOWN_FEATURES, PROTOCOL_VERSION } from "@kado/protocol";
import { DEFAULT_INSTALLATION_URL } from "./hosted";

/** Where to say an installation needs updating, or `kado`. */
export type VersionVerdict =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

/**
 * Ask an installation what it is. An older installation has no such
 * endpoint: that is `undefined` (assume GitHub sign-in and no feature
 * list), never an error. One that can't be reached, or answers with
 * something that isn't a Kado, says so plainly.
 */
export const fetchAuthConfig = async (
  url: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<AuthConfig | undefined> => {
  let response: Response;
  try {
    response = await fetcher(new URL("/v1/auth/config", url), {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `can't reach ${url} (${error instanceof Error ? error.message : String(error)}); check the address and your network`,
      { cause: error },
    );
  }
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(
      `${url} answered ${response.status} when asked how to sign in; is it a Kado installation?`,
    );
  }
  const parsed = AuthConfig.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error(
      `${url} didn't answer like a Kado installation; is the address right? If it is, update kado`,
    );
  }
  return parsed.data;
};

/** Whether this `kado` and an installation speak the same API version. */
export const checkVersions = (
  config: Pick<AuthConfig, "apiVersion" | "name">,
  cliVersion: number = PROTOCOL_VERSION,
): VersionVerdict => {
  const { min, max } = config.apiVersion;
  if (cliVersion < min) {
    return {
      ok: false,
      message: `${config.name} needs a newer kado (API ${min}+, this one speaks ${cliVersion}): run kado update`,
    };
  }
  if (cliVersion > max) {
    return {
      ok: false,
      message: `${config.name} is older than this kado (it speaks API up to ${max}, this kado ${cliVersion}): ask its operator to update the installation, or install an older kado`,
    };
  }
  return { ok: true };
};

/** Throw the version message, if there is one. */
export const requireCompatible = (config: AuthConfig | undefined): void => {
  if (!config) return;
  const verdict = checkVersions(config);
  if (!verdict.ok) throw new Error(verdict.message);
};

/**
 * Throw "not available in this installation" for a feature the
 * installation doesn't list. An installation that listed nothing (an older
 * one) is given the benefit of the doubt.
 */
export const requireFeature = (
  config: AuthConfig | undefined,
  feature: keyof typeof KNOWN_FEATURES | (string & {}),
): void => {
  if (!config || config.features.includes(feature)) return;
  const what = (KNOWN_FEATURES as Record<string, string>)[feature] ?? feature;
  throw new Error(`${what} is not available in this installation`);
};

/** Kado Cloud is the one installation whose operators aren't its users. */
export const isKadoCloud = (url: string, config?: AuthConfig): boolean =>
  config?.hosted ??
  url.replace(/\/+$/, "").toLowerCase() === DEFAULT_INSTALLATION_URL;

/**
 * Operator commands manage an installation with its operator token. Kado
 * Cloud is run by its own operators, so they are refused there.
 * `KADO_CLOUD_OPERATOR=1` is for those operators.
 */
export const refuseOperatorOnCloud = (
  command: string,
  url: string,
  config?: AuthConfig,
  env: NodeJS.ProcessEnv = process.env,
): void => {
  if (env.KADO_CLOUD_OPERATOR === "1" || !isKadoCloud(url, config)) return;
  throw new Error(
    `kado ${command} is an operator command, and ${url} is Kado Cloud, which its own operators run. Use kado chat to work with it, or point the operator commands at your own installation (kado local up, or kado deploy)`,
  );
};

/** The `--help` view: what a person signed in to this installation can use. */
export const USER_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "auth",
  "chat",
  "config",
  "guide",
  "update",
  "doctor",
  "worker",
  "notes",
  "github-token",
  "assistant",
  "help",
]);

/** Commands that set an installation up, so they don't need one to exist. */
export const BOOTSTRAP_COMMANDS: ReadonlySet<string> = new Set([
  "init",
  "attach",
  "local",
  "deploy",
]);

/**
 * Which top-level commands `--help` lists. A person signed in to Kado Cloud
 * sees the user commands; so does a person signed in to a self-hosted
 * installation they don't operate. Anyone else (an operator, or nobody yet)
 * sees them all. Hidden commands still run.
 */
export const visibleCommands = (state: {
  readonly signedInTo?: { readonly url: string; readonly config?: AuthConfig };
  readonly operates: boolean;
}): ((name: string) => boolean) => {
  const { signedInTo } = state;
  if (!signedInTo) return () => true;
  if (isKadoCloud(signedInTo.url, signedInTo.config)) {
    return (name) => USER_COMMANDS.has(name);
  }
  if (state.operates) return () => true;
  return (name) => USER_COMMANDS.has(name) || BOOTSTRAP_COMMANDS.has(name);
};
