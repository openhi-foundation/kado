import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * `kado worker pause` writes this file and `kado worker resume` removes it;
 * a running worker reads it before every claim, so pausing needs no restart.
 */
export const pausedPath = (home: string) => join(home, "paused.json");

export interface PausedState {
  readonly since: string;
  readonly reason?: string;
}

export const readPaused = async (
  home: string,
): Promise<PausedState | undefined> => {
  try {
    return JSON.parse(await readFile(pausedPath(home), "utf8")) as PausedState;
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
