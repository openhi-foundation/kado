import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Files the worker reads or writes where the agent could have written
 * first: its session folder, its scratch folder. The worker can read what
 * the agent can't (its config, its journal), so a symlink the agent left
 * there would have the worker read that and pass it on, as a session, a
 * screenshot or a summary, or write over it. Every part of the path below
 * `base`, which the agent can't change, must be a real folder or file. The
 * agent's processes are gone by the time the worker looks, so nothing can
 * swap a path between the check and the read.
 */
export const assertNoLinks = async (
  base: string,
  path: string,
): Promise<void> => {
  const parts = relative(resolve(base), resolve(path));
  if (parts.startsWith("..") || isAbsolute(parts)) {
    throw new Error(`${path} isn't under ${base}`);
  }
  let at = resolve(base);
  for (const part of parts.split(sep).filter(Boolean)) {
    at = `${at}${sep}${part}`;
    const info = await lstat(at).catch(() => undefined);
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new Error(`${at} is a symbolic link; Kado doesn't follow it`);
    }
  }
};

/** Open flags are distinct bits, so their sum is the same as or-ing them. */
const flags = (...bits: Array<number>) => bits.reduce((a, b) => a + b, 0);

/** A file's content, refusing a symlink anywhere below `base`; undefined if missing. */
export const readFileNoFollow = async (
  base: string,
  path: string,
): Promise<Buffer | undefined> => {
  await assertNoLinks(base, path);
  const handle = await open(
    path,
    flags(constants.O_RDONLY, constants.O_NOFOLLOW),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};

/**
 * Write a file, making its folders, without following a symlink anywhere
 * below `base`: one already there is removed, not written through.
 */
export const writeFileNoFollow = async (
  base: string,
  path: string,
  data: Buffer | string,
): Promise<void> => {
  await assertNoLinks(base, dirname(path));
  await mkdir(dirname(path), { recursive: true });
  await assertNoLinks(base, dirname(path));
  const existing = await lstat(path).catch(() => undefined);
  if (existing && !existing.isDirectory()) await unlink(path);
  const handle = await open(
    path,
    flags(
      constants.O_WRONLY,
      constants.O_CREAT,
      constants.O_EXCL,
      constants.O_NOFOLLOW,
    ),
    0o664,
  );
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
};
