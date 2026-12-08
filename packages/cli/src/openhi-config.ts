import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const openHiConfigPath = (home = homedir()) =>
  join(home, ".openhi", "config.json");

/**
 * The active OpenHI profile's Kado URL, from `~/.openhi/config.json`:
 * `{ "activeProfile": "dev", "profiles": { "dev": { "kadoUrl": "https://…" } } }`.
 * A missing or unreadable file, or a profile without one, is no override.
 */
export const openHiKadoUrl = (home = homedir()): string | undefined => {
  try {
    const config = JSON.parse(readFileSync(openHiConfigPath(home), "utf8")) as {
      activeProfile?: unknown;
      profiles?: Record<string, { kadoUrl?: unknown } | undefined>;
    };
    const active = config.activeProfile;
    if (typeof active !== "string") return undefined;
    const url = config.profiles?.[active]?.kadoUrl;
    return typeof url === "string" && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
};

/** Kado's URL: `KADO_URL` wins; else the active OpenHI profile's override. */
export const kadoUrl = (
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string | undefined => env.KADO_URL || openHiKadoUrl(home);
