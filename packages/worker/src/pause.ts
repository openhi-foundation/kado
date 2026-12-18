import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * `kado worker pause` writes this file and `kado worker resume` removes it;
 * a running worker reads it before every claim, so pausing needs no restart.
 */
export const pausedPath = (home: string) => join(home, "paused.json");

export const PausedState = z.object({
  since: z.string(),
  reason: z.string().optional(),
});
export type PausedState = z.infer<typeof PausedState>;

export const readPaused = async (
  home: string,
): Promise<PausedState | undefined> => {
  try {
    return PausedState.parse(
      JSON.parse(await readFile(pausedPath(home), "utf8")),
    );
  } catch {
    return undefined;
  }
};

export const pause = async (home: string, reason?: string): Promise<void> => {
  const path = pausedPath(home);
  await mkdir(dirname(path), { recursive: true });
  const state: PausedState = {
    since: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };
  await writeFile(path, `${JSON.stringify(state)}\n`);
};

export const resume = async (home: string): Promise<boolean> => {
  const was = await readPaused(home);
  await rm(pausedPath(home), { force: true });
  return Boolean(was);
};
