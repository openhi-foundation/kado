import { constants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

export const assertNoParentSegments = (rawPath: string): void => {
  if (rawPath.split(/[\\/]/).includes("..")) {
    throw new Error(`${rawPath} contains '..'; Kado doesn't traverse it`);
  }
};

const checkLinkSegment = async (at: string): Promise<boolean> => {
  const info = await lstat(at).catch(() => undefined);

  if (!info) {
    return false;
  }

  if (info.isSymbolicLink()) {
    throw new Error(`${at} is a symbolic link; Kado doesn't follow it`);
  }

  return true;
};

const walkLinkSegments = async (
  at: string,
  parts: ReadonlyArray<string>,
  index: number,
): Promise<void> => {
  if (index >= parts.length) {
    return;
  }

  const next = `${at}${sep}${parts[index]}`;

  if (!(await checkLinkSegment(next))) {
    return;
  }

  await walkLinkSegments(next, parts, index + 1);
};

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
  assertNoParentSegments(path);
  const parts = relative(resolve(base), resolve(path));

  if (parts.startsWith("..") || isAbsolute(parts)) {
    throw new Error(`${path} isn't under ${base}`);
  }
  await walkLinkSegments(resolve(base), parts.split(sep).filter(Boolean), 0);
};

/** Default 16 MiB cap for `readFileNoFollow` to bound worker memory reads. */
const DEFAULT_MAX_READ_BYTES = 16 * 1024 * 1024;

/**
 * A file's content, refusing a symlink anywhere below `base` and rejecting
 * files larger than `options.maxBytes` (default 16 MiB); undefined if missing.
 */
export const readFileNoFollow = async (
  base: string,
  path: string,
  options?: { readonly maxBytes?: number },
): Promise<Buffer | undefined> => {
  const safePath = resolve(path);
  await assertNoLinks(base, path);

  const handle = await open(
    safePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  });
  if (!handle) {
    return undefined;
  }

  try {
    const info = await handle.stat();

    if (!info.isFile()) {
      return undefined;
    }

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_READ_BYTES;

    if (info.size > maxBytes) {
      throw new Error(
        `${path} is ${info.size} bytes, exceeding maxBytes (${maxBytes})`,
      );
    }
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
  options?: { readonly mode?: number },
): Promise<void> => {
  assertNoParentSegments(path);
  const safePath = resolve(path);
  await assertNoLinks(base, dirname(safePath));
  await mkdir(dirname(safePath), { recursive: true });
  await assertNoLinks(base, dirname(safePath));
  const existing = await lstat(safePath).catch(() => undefined);

  if (existing && !existing.isDirectory()) {
    await unlink(safePath);
  }
  const handle = await open(
    safePath,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    options?.mode ?? 0o664,
  );

  try {
    await handle.writeFile(data);
    if (options?.mode !== undefined) {
      await handle.chmod(options.mode);
    }
  } finally {
    await handle.close();
  }
};

/** Options for symlink-refusing file and directory copies. */
export interface CopyNoFollowOptions {
  readonly sourceBase: string;
  readonly source: string;
  readonly targetBase: string;
  readonly target: string;
  readonly fileMode?: number;
  readonly dirMode?: number;
  readonly skipSymlinks?: boolean;
  readonly ignoreMissing?: boolean;
}

const assertRealDir = (at: string, info: Stats): void => {
  if (info.isSymbolicLink()) {
    throw new Error(`${at} is a symbolic link; Kado doesn't follow it`);
  }

  if (!info.isDirectory()) {
    throw new Error(`${at} is not a directory`);
  }
};

const ensureDirSegment = async (
  at: string,
  dirMode?: number,
): Promise<void> => {
  const info = await lstat(at).catch(() => undefined);

  if (info) {
    assertRealDir(at, info);

    return;
  }

  const created = await mkdir(
    at,
    dirMode === undefined ? undefined : { mode: dirMode },
  )
    .then(() => true)
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ) {
        return false;
      }

      throw error;
    });

  assertRealDir(at, await lstat(at));

  if (created && dirMode !== undefined) {
    await chmod(at, dirMode);
  }
};

const ensureDirSegments = async (
  at: string,
  parts: ReadonlyArray<string>,
  dirMode?: number,
): Promise<void> => {
  if (parts.length === 0) {
    return;
  }

  const next = `${at}${sep}${parts[0]}`;

  await ensureDirSegment(next, dirMode);
  await ensureDirSegments(next, parts.slice(1), dirMode);
};

const ensureDirNoFollow = async (
  base: string,
  dir: string,
  dirMode?: number,
): Promise<void> => {
  const resolvedBase = resolve(base);
  const rel = relative(resolvedBase, resolve(dir));

  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${dir} isn't under ${base}`);
  }

  const parts = rel.split(sep).filter(Boolean);

  if (parts.length === 0) {
    await ensureDirSegment(resolvedBase, dirMode);

    return;
  }

  await ensureDirSegments(resolvedBase, parts, dirMode);
};

const prepareTargetUnlink = async (
  target: string,
  existing: Stats | undefined,
): Promise<number | undefined> => {
  if (!existing) {
    return undefined;
  }

  if (existing.isSymbolicLink()) {
    throw new Error(`${target} is a symbolic link; Kado doesn't follow it`);
  }

  if (existing.isDirectory()) {
    throw new Error(`${target} is a directory`);
  }

  await unlink(target);

  return existing.isFile() ? existing.mode & 0o777 : undefined;
};

const openTargetForCopy = async (
  target: string,
  fileMode?: number,
): Promise<FileHandle> => {
  const existing = await lstat(target).catch(() => undefined);
  const existingMode = await prepareTargetUnlink(target, existing);
  const preservedMode = fileMode ?? existingMode;

  const handle = await open(
    target,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    preservedMode ?? 0o664,
  );

  if (preservedMode !== undefined) {
    await handle.chmod(preservedMode).catch(async (error: unknown) => {
      await handle.close();
      await unlink(target).catch(() => undefined);
      throw error;
    });
  }

  return handle;
};

const streamToTarget = async (
  sourceHandle: FileHandle,
  target: string,
  fileMode?: number,
): Promise<void> => {
  const targetHandle = await openTargetForCopy(target, fileMode);
  let succeeded = false;

  try {
    await pipeline(
      sourceHandle.createReadStream(),
      targetHandle.createWriteStream(),
    );
    succeeded = true;
  } finally {
    await targetHandle.close();

    if (!succeeded) {
      await unlink(target).catch(() => undefined);
    }
  }
};

const normalizeCopyOptions = async (
  options: CopyNoFollowOptions,
): Promise<CopyNoFollowOptions> => {
  assertNoParentSegments(options.source);
  assertNoParentSegments(options.target);
  const sourceBase = resolve(options.sourceBase);
  const targetBase = resolve(options.targetBase);
  const source = resolve(options.source);
  const target = resolve(options.target);

  await assertNoLinks(sourceBase, source);
  await assertNoLinks(targetBase, target);

  return { ...options, sourceBase, targetBase, source, target };
};

/**
 * Copy a regular file via `O_NOFOLLOW` file descriptors and `pipeline` streams
 * so large rollouts copy with bounded memory, refusing symlinks below either
 * base and preserving explicit `fileMode`/`dirMode` or existing file group mode.
 */
export const copyFileNoFollow = async (
  options: CopyNoFollowOptions,
): Promise<void> => {
  const { source, target, targetBase, fileMode, dirMode } =
    await normalizeCopyOptions(options);

  const sourceHandle = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );

  try {
    const sourceStat = await sourceHandle.stat();

    if (!sourceStat.isFile()) {
      throw new Error(`${source} is not a regular file`);
    }

    await ensureDirNoFollow(targetBase, dirname(target), dirMode);
    await streamToTarget(sourceHandle, target, fileMode);
  } finally {
    await sourceHandle.close();
  }
};

const copyDirEntry = async (
  options: CopyNoFollowOptions,
  entry: Dirent,
): Promise<void> => {
  const source = join(options.source, entry.name);
  const target = join(options.target, entry.name);

  if (entry.isSymbolicLink()) {
    if (!options.skipSymlinks) {
      throw new Error(`${source} is a symbolic link; Kado doesn't follow it`);
    }

    return;
  }

  if (entry.isDirectory()) {
    await copyDirNoFollow({ ...options, source, target });

    return;
  }

  if (entry.isFile()) {
    await copyFileNoFollow({ ...options, source, target });

    return;
  }

  if (!options.skipSymlinks) {
    throw new Error(`${source} is not a regular file or directory`);
  }
};

const statSourceDir = async (
  options: CopyNoFollowOptions,
): Promise<Stats | undefined> =>
  lstat(options.source).catch((error: unknown) => {
    if (
      options.ignoreMissing &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }

    throw error;
  });

/**
 * Recursively copy a directory tree without following any symlinks below either
 * base, streaming regular files and applying explicit `fileMode`/`dirMode` to
 * newly created entries without altering existing directories.
 */
export const copyDirNoFollow = async (
  options: CopyNoFollowOptions,
): Promise<void> => {
  const normalized = await normalizeCopyOptions(options);
  const sourceInfo = await statSourceDir(normalized);

  if (!sourceInfo) {
    return;
  }

  assertRealDir(normalized.source, sourceInfo);
  await ensureDirNoFollow(
    normalized.targetBase,
    normalized.target,
    normalized.dirMode,
  );
  const entries = await readdir(normalized.source, { withFileTypes: true });

  for (const entry of entries) {
    await copyDirEntry(normalized, entry);
  }
};
