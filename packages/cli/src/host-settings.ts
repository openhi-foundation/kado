import { join } from "node:path";
import { kadoHome } from "@kado/worker";
import { z } from "zod";
import { readJson } from "./profiles";
import { writePrivate } from "./session";

/**
 * Settings only the host's CLI reads. The worker image also parses
 * `worker.json` and rejects keys it doesn't know, so a setting added there
 * would stop images built before it from starting.
 */
export const HostSettings = z.object({
  /** Whether `kado worker start` may pull missing container images. */
  pull: z.boolean().default(true),
});
export type HostSettings = z.infer<typeof HostSettings>;

export const hostSettingsPath = (home = kadoHome()) => join(home, "host.json");

export const readHostSettings = async (
  home = kadoHome(),
): Promise<HostSettings> =>
  (await readJson(HostSettings, hostSettingsPath(home))) ??
  HostSettings.parse({});

export const writeHostSettings = (settings: HostSettings, home = kadoHome()) =>
  writePrivate(hostSettingsPath(home), settings);
