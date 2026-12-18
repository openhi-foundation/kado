import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** OpenHI's config file, as far as Kado reads it. */
const OpenHiConfig = z.object({
  activeProfile: z.unknown().optional(),
  profiles: z.record(z.string(), z.unknown()).optional(),
});
const OpenHiProfile = z.object({ kadoUrl: z.unknown().optional() });

export const openHiConfigPath = (home = homedir()) =>
  join(home, ".openhi", "config.json");

/**
 * The active OpenHI profile's Kado URL, from `~/.openhi/config.json`:
 * `{ "activeProfile": "dev", "profiles": { "dev": { "kadoUrl": "https://…" } } }`.
 * A missing or unreadable file, or a profile without one, is no override.
 */
export const openHiKadoUrl = (home = homedir()): string | undefined => {
  try {
    const config = OpenHiConfig.parse(
      JSON.parse(readFileSync(openHiConfigPath(home), "utf8")),
    );
    const active = config.activeProfile;
    if (typeof active !== "string") return undefined;
    const profile = OpenHiProfile.safeParse(config.profiles?.[active]);
    const url = profile.success ? profile.data.kadoUrl : undefined;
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
