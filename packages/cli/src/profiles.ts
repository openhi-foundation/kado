import { readFile } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { AuthConfig } from "@kado/protocol";
import { kadoHome, writePrivateFile } from "@kado/worker";
import { z } from "zod";
import { installationUrl } from "./hosted";

export const StoredSession = z.object({
  url: z.string(),
  token: z.string(),
  login: z.string(),
  expiresAt: z.string(),
  config: AuthConfig.optional(),
});
export type StoredSession = z.infer<typeof StoredSession>;

/**
 * One session per installation, by profile name. The first installation
 * signed in to becomes the default.
 */
export const ProfileStore = z.object({
  default: z.string().optional(),
  profiles: z.record(z.string(), StoredSession),
});
export type ProfileStore = z.infer<typeof ProfileStore>;

export const profilesPath = (home = kadoHome()) => join(home, "profiles.json");

export const readJson = async <S extends z.ZodType>(
  schema: S,
  path: string,
): Promise<z.output<S> | undefined> => {
  try {
    return schema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/** Write JSON only its owner can read. */
export const writePrivate = (path: string, value: unknown) =>
  writePrivateFile(path, `${JSON.stringify(value, null, 2)}\n`);

/** A profile's default name: its installation's host. */
export const profileNameFor = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const sameUrl = (a: string, b: string) =>
  installationUrl(a).toLowerCase() === installationUrl(b).toLowerCase();

export const readProfiles = async (
  home = kadoHome(),
): Promise<ProfileStore> => {
  const stored = await readJson(ProfileStore, profilesPath(home));
  return stored ?? { profiles: {} };
};

export const writeProfiles = async (
  store: ProfileStore,
  home = kadoHome(),
): Promise<string> => {
  const path = profilesPath(home);
  await writePrivate(path, store);
  return path;
};

/* ---------------------------------------------------------------------- */
/* Which profile a command uses                                           */
/* ---------------------------------------------------------------------- */

/** What was asked for on this run, set once at start by `selectInstallation`. */
let selection: { profile?: string; url?: string } = {};

/** `--profile`, or the repository's pinned installation. */
export const selectInstallation = (next: {
  profile?: string;
  url?: string;
}): void => {
  selection = { ...next };
};

/**
 * The profile to use: `--profile`, else the repository's pinned
 * installation, else `KADO_PROFILE`, else the default. Throws when what was
 * asked for isn't signed in, saying what to run.
 */
export const pickProfile = (
  store: ProfileStore,
  asked: { profile?: string; url?: string } = selection,
  env: NodeJS.ProcessEnv = process.env,
): { name: string; session: StoredSession } | undefined => {
  const named = (name: string) => {
    const session = store.profiles[name];
    if (!session) {
      throw new Error(
        `no profile ${name}${listed(store)}; sign in with kado login --profile ${name} --url <installation>`,
      );
    }
    return { name, session };
  };
  if (asked.profile) return named(asked.profile);
  if (asked.url) {
    const found = Object.entries(store.profiles).find(([, s]) =>
      sameUrl(s.url, asked.url as string),
    );
    if (!found) {
      throw new Error(
        `this repository is pinned to ${asked.url}, which you haven't signed in to; run kado login --url ${asked.url}`,
      );
    }
    return { name: found[0], session: found[1] };
  }
  const fromEnv = env.KADO_PROFILE?.trim();
  if (fromEnv) return named(fromEnv);
  if (store.default && store.profiles[store.default]) {
    return { name: store.default, session: store.profiles[store.default] };
  }
  return undefined;
};

const listed = (store: ProfileStore) => {
  const names = Object.keys(store.profiles);
  return names.length ? ` (profiles: ${names.join(", ")})` : "";
};

/** The name to save a new sign-in under: asked for, else the same installation's, else its host. */
export const nameForSignIn = (
  store: ProfileStore,
  url: string,
  asked?: string,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const flag = asked?.trim() || selection.profile || env.KADO_PROFILE?.trim();
  if (flag) return flag;
  const same = Object.entries(store.profiles).find(([, s]) =>
    sameUrl(s.url, url),
  );
  return same?.[0] ?? profileNameFor(url);
};

/** Save a session under a profile; the first one saved is the default. */
export const saveProfile = async (
  name: string,
  session: StoredSession,
  home = kadoHome(),
): Promise<string> => {
  const store = await readProfiles(home);
  return writeProfiles(
    {
      default:
        store.default && store.profiles[store.default] ? store.default : name,
      profiles: { ...store.profiles, [name]: session },
    },
    home,
  );
};

/** Drop a profile; the default moves to another when it was the default. */
export const dropProfile = async (
  name: string,
  home = kadoHome(),
): Promise<void> => {
  const store = await readProfiles(home);
  const { [name]: _gone, ...rest } = store.profiles;
  const names = Object.keys(rest);
  const next: ProfileStore = {
    ...(store.default === name
      ? names.length
        ? { default: names[0] }
        : {}
      : store.default
        ? { default: store.default }
        : {}),
    profiles: rest,
  };
  await writeProfiles(next, home);
};

/* ---------------------------------------------------------------------- */
/* Repo pinning                                                           */
/* ---------------------------------------------------------------------- */

/** The small file a repository keeps to name its installation and org. */
export const PIN_FILE = ".kado.json";

export interface RepoPin {
  readonly installation?: string;
  readonly org?: string;
  readonly path: string;
}

/** Read `.kado.json` in `dir` or the nearest folder above it. */
export const findPin = async (
  dir = process.cwd(),
): Promise<RepoPin | undefined> => {
  let current = resolve(dir);
  for (;;) {
    const path = join(current, PIN_FILE);
    let text: string | undefined;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (text !== undefined) return parsePin(text, path);
    const parent = dirname(current);
    if (parent === current || current === parse(current).root) return undefined;
    current = parent;
  }
};

export const parsePin = (text: string, path: string): RepoPin => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} isn't valid JSON`);
  }
  const object = value as Record<string, unknown> | null;
  if (!object || typeof object !== "object" || Array.isArray(object)) {
    throw new Error(
      `${path} should be an object like {"installation": "https://kado.example.com", "org": "acme"}`,
    );
  }
  const text1 = (key: string) => {
    const field = object[key];
    if (field === undefined) return undefined;
    if (typeof field !== "string" || !field.trim()) {
      throw new Error(`${path}: "${key}" should be a non-empty string`);
    }
    return field.trim();
  };
  const installation = text1("installation");
  const org = text1("org");
  if (!installation && !org) {
    throw new Error(`${path} names neither an "installation" nor an "org"`);
  }
  return {
    ...(installation ? { installation: installationUrl(installation) } : {}),
    ...(org ? { org } : {}),
    path,
  };
};
