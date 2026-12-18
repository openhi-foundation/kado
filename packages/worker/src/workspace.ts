import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Checkout, FileChange } from "@kado/protocol";

const exec = promisify(execFile);

/** Hide credentials a git command line or its output carries. */
export const redactGit = (text: string) =>
  text
    .replace(/(extraHeader=Authorization:\s*\w+\s+)\S+/gi, "$1[redacted]")
    .replace(/\b(gh[a-z]_[A-Za-z0-9_]{20,})/g, "[redacted]")
    .replace(/(https?:\/\/)[^/\s:@]+(:[^/\s@]*)?@/g, "$1[redacted]@");

/**
 * A failed git command, without the credentials on its command line and with
 * what git said: some failures, such as a commit with nothing staged, only
 * say why on stdout.
 */
const gitFailure = (args: ReadonlyArray<string>, error: unknown) => {
  const failed = error as {
    stdout?: string;
    stderr?: string;
    code?: string | number;
  };

  const command = args.filter((a) => !/extraHeader=/i.test(a)).join(" ");
  const said = [failed.stderr, failed.stdout]
    .map((text) => (text ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(-2000);
  const message = `git ${command.slice(0, 300)} failed (exit ${String(failed.code ?? "?")})${said ? `: ${said}` : ""}`;
  return new Error(redactGit(message));
};

const git = async (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: Record<string, string>,
) => {
  try {
    const { stdout } = await exec("git", [...args], {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    return stdout.trim();
  } catch (error) {
    throw gitFailure(args, error);
  }
};

/** A full commit id: some work starts from one, such as a PR's head. */
export const isCommitSha = (ref: string) => /^[0-9a-f]{40}$/i.test(ref);

/**
 * Make sure a local clone has a commit to branch from, fetching from its
 * origin when it doesn't. Branch names are used as they are.
 */
export const ensureCommit = async (path: string, ref: string) => {
  if (!isCommitSha(ref)) return;
  const has = () =>
    git(path, ["cat-file", "-e", `${ref}^{commit}`]).then(
      () => true,
      () => false,
    );
  if (await has()) return;
  await git(path, ["fetch", "--quiet", "origin"]);
  // A commit on no branch, such as a fork PR's head (refs/pull/N/head):
  // GitHub serves it by its id.
  if (!(await has())) await git(path, ["fetch", "--quiet", "origin", ref]);
};

/**
 * The ref a local clone branches from. "HEAD" means the repository's default
 * branch, which is origin's HEAD, never whatever branch the laptop has
 * checked out. Other refs are used as they are.
 */
export const localBase = async (path: string, ref: string) => {
  if (ref !== "HEAD") return ref;
  const remoteHead = () =>
    git(path, ["rev-parse", "--abbrev-ref", "origin/HEAD"]).then(
      (name) => name.trim(),
      () => undefined,
    );
  await git(path, ["fetch", "--quiet", "origin"]).catch(() => undefined);
  let name = await remoteHead();
  if (!name) {
    await git(path, ["remote", "set-head", "origin", "--auto"]).catch(
      () => undefined,
    );
    name = await remoteHead();
  }
  if (!name || name === "origin/HEAD") {
    throw new Error(`can't tell origin's default branch in ${path}`);
  }
  return name;
};

export interface Workspace {
  /**
   * The clone the worktree belongs to: the shared clone, or with
   * `runsRoot` the run's own clone that borrows the shared one's objects.
   */
  readonly repoPath: string;
  /**
   * The shared clone, when the worktree belongs to a run's own clone. The
   * worker fetches into this one.
   */
  readonly clonePath?: string;
  readonly workdir: string;
  readonly branch: string;
  readonly baseSha: string;
  /**
   * Saved work from an earlier run: brought onto the current base
   * ("merged"), or left out because it didn't apply ("conflict"; the run
   * starts from the current base and `savedHead` is the saved commit, to
   * read as a reference).
   */
  readonly savedWork?: "merged" | "conflict";
  readonly savedHead?: string;
  /** The merge commit Kado made to bring saved work onto the base, if any. */
  readonly resumeMerge?: string;
}

/**
 * Check out the saved head in the worktree and merge `onto` (the current
 * base) into it, so the saved commits keep their SHAs. Nothing happens when
 * the saved work already contains the base. True when it merged; on a
 * conflict the merge is aborted and the worktree is left at `onto`. `commit`
 * is the merge commit when one was made (not for a fast-forward).
 */
const bringOnto = async (
  workdir: string,
  onto: string,
  savedHead: string,
): Promise<{ merged: boolean; commit?: string }> => {
  const ident = {
    GIT_AUTHOR_NAME: "Kado",
    GIT_AUTHOR_EMAIL: "kado@users.noreply.github.com",
    GIT_COMMITTER_NAME: "Kado",
    GIT_COMMITTER_EMAIL: "kado@users.noreply.github.com",
  };
  try {
    await git(workdir, ["reset", "--hard", "--quiet", savedHead]);
    await git(workdir, ["merge", "--no-edit", "--quiet", onto], ident);
    const [head, ...parents] = (
      await git(workdir, ["rev-list", "--parents", "-n", "1", "HEAD"])
    )
      .trim()
      .split(/\s+/);
    // A no-op merge leaves HEAD at the saved head, which may itself be a merge.
    return head !== savedHead && parents.length > 1
      ? { merged: true, commit: head }
      : { merged: true };
  } catch {
    await git(workdir, ["merge", "--abort"]).catch(() => undefined);
    await git(workdir, ["reset", "--hard", "--quiet", onto]).catch(
      () => undefined,
    );
    return { merged: false };
  }
};

/**
 * Branch names carry the task and attempt, so concurrent attempts never
 * collide and a branch always traces back to one attempt.
 */
export const branchFor = (taskId: string, attemptId: string) =>
  `kado/${taskId}/${attemptId}`;

/**
 * A worktree's own git folder, found from the clone's side: the clone's
 * worktrees/<name>/gitdir names the worktree's `.git` file. The worktree's
 * `.git` file itself sits in a folder the agent can write to, so it's never
 * followed: an agent that pointed it at a git folder of its own, with its
 * own config, would have the worker's git run its commands.
 */
export const worktreeGitDir = async (
  repoPath: string,
  workdir: string,
): Promise<string | undefined> => {
  const admin = join(repoPath, ".git", "worktrees");
  for (const name of await readdir(admin).catch(() => [] as string[])) {
    const named = await readFile(join(admin, name, "gitdir"), "utf8").catch(
      () => "",
    );
    if (named.trim() === join(workdir, ".git")) return join(admin, name);
  }
  return undefined;
};

/**
 * The environment that runs the worker's git on a worktree: its own git
 * folder and the clone's common one named outright. The agent can write
 * in the worktree (its `.git` file) and in the worktree's git folder (its
 * `commondir` file), so neither is followed to find the clone's config.
 */
const inWorktree = async (
  workspace: Workspace,
): Promise<Record<string, string> | undefined> => {
  const common = join(workspace.repoPath, ".git");
  if (!(await lstat(common).catch(() => undefined))?.isDirectory()) {
    return undefined;
  }
  // A clone used as it is, with no worktree of its own.
  if (workspace.workdir === workspace.repoPath) {
    return { GIT_DIR: common, GIT_WORK_TREE: workspace.workdir };
  }
  const gitDir =
    (await worktreeGitDir(workspace.repoPath, workspace.workdir)) ??
    join(common, "worktrees", basename(workspace.workdir));
  if (!(await lstat(gitDir).catch(() => undefined))?.isDirectory()) {
    return undefined;
  }
  return {
    GIT_DIR: gitDir,
    GIT_COMMON_DIR: common,
    GIT_WORK_TREE: workspace.workdir,
  };
};

/**
 * Before the agent runs, which may commit, merge, stash and stage in its
 * worktree, and the worker's own git must still do only what the worker
 * asks. Two ways were weighed:
 *
 * - Checking the clone's config before each worker git command and
 *   pinning settings with -c. Not sound: git reads config from more than
 *   one file (includes, worktree config) and other files besides
 *   (alternates, info/attributes), and -c can't undo every key. A planted
 *   `url.<x>.insteadOf` for the same URL wins over a pinned one.
 * - Letting the kernel say no. The worker owns the clone's git folder and
 *   the agent only shares its group, so whatever is locked here the agent
 *   can't change, whatever git would read from it.
 *
 * So: everything in the git folder is the worker's alone (config, hooks,
 * info, packed-refs, HEAD, other worktrees' records, objects/info where
 * alternates live), and the folder itself, so none of it can be renamed
 * away and replaced. The agent's group may write where commits, merges and
 * stashes go: objects (sticky at the top, so objects/info stays put), refs
 * and logs, and the git folders of `workdirs`, its own worktrees. Those
 * hold its index, HEAD and merge state; their `commondir` and `gitdir`
 * files are never trusted (see inWorktree). The worker's own git also runs
 * with hooks and fsmonitor off (hardenGit).
 *
 * Inside Kado's image each run has a clone of its own (createWorkspace's
 * `runsRoot`), so the objects the agent may write are only its run's. The
 * shared clone it borrows from is locked whole: any object, pack or index
 * the agent could add there would be read by later runs.
 */
export const lockGitDir = async (
  repoPath: string,
  workdirs: ReadonlyArray<string> = [],
): Promise<void> => {
  const dir = join(repoPath, ".git");
  const info = await lstat(dir).catch(() => undefined);
  if (!info?.isDirectory()) return;
  const set = async (
    path: string,
    dirMode: number,
    fileMode: (runs: boolean) => number,
  ): Promise<void> => {
    const entry = await lstat(path).catch(() => undefined);
    if (!entry || entry.isSymbolicLink()) return;
    const ownerExec = entry.mode % 0o200 >= 0o100;
    await chmod(
      path,
      entry.isDirectory() ? dirMode : fileMode(ownerExec),
    ).catch(() => undefined);
    if (!entry.isDirectory()) return;
    for (const name of await readdir(path).catch(() => [] as string[])) {
      await set(join(path, name), dirMode, fileMode);
    }
  };
  const locked = (runs: boolean) => (runs ? 0o750 : 0o640);
  const shared = (runs: boolean) => (runs ? 0o770 : 0o660);
  await set(dir, 0o2750, locked);
  for (const name of ["objects", "refs", "logs"]) {
    await set(join(dir, name), 0o2770, shared);
  }
  await chmod(join(dir, "objects"), 0o3770).catch(() => undefined);
  await set(join(dir, "objects", "info"), 0o2750, locked);
  for (const workdir of workdirs) {
    const own = await worktreeGitDir(repoPath, workdir);
    if (own) await set(own, 0o2770, shared);
  }
  // A run's own clone borrows the shared clone's objects. The agent reads
  // them and never writes there: a planted object, pack or index in a
  // store later runs read could stand in for a commit they check out.
  for (const borrowed of await alternates(repoPath)) {
    if (basename(borrowed) !== "objects") continue;
    const sharedGit = dirname(borrowed);
    if (basename(sharedGit) !== ".git") continue;
    await set(sharedGit, 0o2750, locked);
  }
};

/** The object folders a clone borrows from, as its alternates file lists. */
const alternates = async (repoPath: string): Promise<Array<string>> =>
  (
    await readFile(
      join(repoPath, ".git", "objects", "info", "alternates"),
      "utf8",
    ).catch(() => "")
  )
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("/"));

/** Marks a run's own clone, so removing its worktree removes it too. */
const RUN_CLONE_MARK = "kado-run-clone";

/**
 * A git worktree per attempt. It isolates concurrent changes; it is not a
 * security sandbox.
 */
export const createWorkspace = async (args: {
  repoPath: string;
  root: string;
  taskId: string;
  attemptId: string;
  baseRef: string;
  /**
   * Measure changes from here instead of `baseRef`, for a run that
   * continues work without `continueFrom`.
   */
  diffBase?: string;
  /**
   * Saved work from a stopped run: its head commit, and the base it was
   * made on. The run starts from `baseRef`, the current base, and the
   * saved head is checked out and the current base merged into it. When they don't apply cleanly the
   * run starts from the current base alone and `savedWork` says so.
   */
  continueFrom?: { headSha: string; baseSha: string };
  /** Where to put the worktree, instead of under `root` by task and attempt. */
  workdir?: string;
  /**
   * Give the run a clone of its own under this folder, borrowing the
   * shared clone's objects (git's alternates), and put the worktree there.
   * The agent's commits, merges and stashes write objects into the run's
   * clone only, and the shared clone's objects stay read-only to it.
   */
  runsRoot?: string;
}): Promise<Workspace> => {
  const startSha = await git(args.repoPath, [
    "rev-parse",
    `${args.baseRef}^{commit}`,
  ]);
  const baseSha = args.diffBase
    ? await git(args.repoPath, ["rev-parse", `${args.diffBase}^{commit}`])
    : startSha;
  const branch = branchFor(args.taskId, args.attemptId);
  const workdir =
    args.workdir ?? join(args.root, `${args.taskId}-${args.attemptId}`);
  await mkdir(dirname(workdir), { recursive: true });
  let repoPath = args.repoPath;
  if (args.runsRoot) {
    repoPath = join(
      args.runsRoot,
      `${args.taskId}-${args.attemptId}`,
      createHash("sha256").update(workdir).digest("hex").slice(0, 12),
    );
    await rm(repoPath, { recursive: true, force: true });
    await mkdir(dirname(repoPath), { recursive: true });
    // --shared: objects come from the shared clone through alternates, and
    // nothing is copied. Its refs arrive as origin's.
    await git(dirname(repoPath), [
      "clone",
      "--quiet",
      "--shared",
      "--no-checkout",
      args.repoPath,
      repoPath,
    ]);
    await writeFile(join(repoPath, ".git", RUN_CLONE_MARK), "");
  }
  await git(repoPath, ["worktree", "add", "-b", branch, workdir, startSha]);
  let savedWork: Workspace["savedWork"];
  let resumeMerge: string | undefined;
  if (args.continueFrom) {
    const brought = await bringOnto(
      workdir,
      startSha,
      args.continueFrom.headSha,
    );
    savedWork = brought.merged ? "merged" : "conflict";
    resumeMerge = brought.commit;
  }
  return {
    repoPath,
    ...(repoPath !== args.repoPath ? { clonePath: args.repoPath } : {}),
    workdir,
    branch,
    baseSha,
    ...(savedWork ? { savedWork } : {}),
    ...(resumeMerge ? { resumeMerge } : {}),
    ...(savedWork === "conflict" && args.continueFrom
      ? { savedHead: args.continueFrom.headSha }
      : {}),
  };
};

/**
 * The environment that gives one git command the checkout token as a
 * header. Through GIT_CONFIG_* rather than `-c`, so the token is never on
 * the command line, where any process on the machine could read it in
 * /proc/<pid>/cmdline. Added after whatever the environment already
 * counts (hardenGit's settings).
 */
export const checkoutAuthEnv = (
  token: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const at = Number(base.GIT_CONFIG_COUNT ?? 0) || 0;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: String(at + 1),
    [`GIT_CONFIG_KEY_${at}`]: "http.extraHeader",
    [`GIT_CONFIG_VALUE_${at}`]: `Authorization: Basic ${basic}`,
  };
};

/**
 * Clone or update a repository from a read-only checkout. The token is passed
 * as a header for this one command, so it is never written to the remote URL
 * or the repository's config, nor put on the command line. Returns where the
 * clone is and the ref to branch from.
 */
export const syncCheckout = async (args: {
  root: string;
  name: string;
  checkout: Checkout;
  branch: string;
}): Promise<{ path: string; baseRef: string }> => {
  const path = join(args.root, ...args.name.split("/"));
  const auth = checkoutAuthEnv(args.checkout.token);
  if (existsSync(join(path, ".git"))) {
    await git(path, ["fetch", "--prune", "--quiet", "origin"], auth);
  } else {
    await mkdir(dirname(path), { recursive: true });
    await git(
      dirname(path),
      ["clone", "--quiet", "--no-checkout", args.checkout.url, path],
      auth,
    );
  }
  // A commit on no branch, such as a fork PR's head: fetched by its id,
  // with the same one-command token.
  if (isCommitSha(args.branch)) {
    const has = await git(path, [
      "cat-file",
      "-e",
      `${args.branch}^{commit}`,
    ]).then(
      () => true,
      () => false,
    );
    if (!has) {
      await git(path, ["fetch", "--quiet", "origin", args.branch], auth);
    }
  }
  return {
    path,
    baseRef: isCommitSha(args.branch) ? args.branch : `origin/${args.branch}`,
  };
};

/** Quoted for the shell git runs `remote.<name>.uploadpack` with. */
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * A laptop's own clone, as Kado's worker container uses it: mounted
 * read-only, and copied into a clone of the worker's own under the work
 * folder, which the worker then fences like a cloud clone (lockGitDir).
 * The person's clone is only ever read: nothing the agent does can plant
 * config, hooks or objects there, and results leave as bundles, never
 * pushed back. The copy's origin is the person's clone, fetching the
 * remote branches it has (`origin/*`) and its own branches, so whatever
 * the person last fetched is what Kado sees.
 */
export const mirrorLocalClone = async (args: {
  /** The person's clone, mounted read-only in the worker container. */
  hostPath: string;
  root: string;
  name: string;
}): Promise<string> => {
  const path = join(args.root, ...args.name.split("/"));
  // The person's clone is owned by their uid, not the worker's; reading
  // it is safe because it's their own and the agent can't change it.
  const host = ["-c", `safe.directory=${args.hostPath}`];
  if (!existsSync(join(path, ".git"))) {
    await mkdir(path, { recursive: true });
    await git(path, ["init", "--quiet"]);
    // HEAD on a name no fetched branch has, so fetching the person's
    // branches never touches the checked-out one.
    await git(path, ["symbolic-ref", "HEAD", "refs/heads/kado-local-clone"]);
    await git(path, ["remote", "add", "origin", args.hostPath]);
    await git(path, [
      "config",
      "--replace-all",
      "remote.origin.fetch",
      "+refs/remotes/origin/*:refs/remotes/origin/*",
    ]);
    // The person's branches by their own names, for a base the task names
    // as a branch. Never pruned: the worker's own kado/ branches live here.
    await git(path, [
      "config",
      "--add",
      "remote.origin.fetch",
      "+refs/heads/*:refs/heads/*",
    ]);
  }
  // Where the person's clone is mounted can change between versions of
  // the image; the copy follows it.
  await git(path, ["config", "remote.origin.url", args.hostPath]);
  // Every fetch from it, including ensureCommit's and localBase's, runs
  // git's upload-pack in the person's clone, which git refuses for
  // another user's folder unless told it's safe.
  await git(path, [
    "config",
    "remote.origin.uploadpack",
    `git -c safe.directory=${shellQuote(args.hostPath)} upload-pack`,
  ]);
  await git(path, ["fetch", "--quiet", "origin"]);
  // origin's default branch as the person's clone knows it.
  const head = await git(args.hostPath, [
    ...host,
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]).catch(() => undefined);
  if (head?.startsWith("refs/remotes/origin/")) {
    await git(path, ["symbolic-ref", "refs/remotes/origin/HEAD", head]);
  }
  return path;
};

/**
 * Commit whatever the agent left uncommitted. Returns the head when the
 * branch moved past its base (including commits the agent made itself), or
 * undefined when nothing changed.
 */
const staged = (cwd: string, env?: Record<string, string>) =>
  git(cwd, ["diff", "--cached", "--quiet"], env).then(
    () => false,
    () => true,
  );

export const commitChanges = async (
  workspace: Workspace,
  message: string,
  author: { name: string; email: string },
): Promise<string | undefined> => {
  const env = await inWorktree(workspace);
  const status = await git(workspace.workdir, ["status", "--porcelain"], env);
  // A merge left in progress is finished even when it changed no files.
  const merging = await git(
    workspace.workdir,
    ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
    env,
  ).then(
    () => true,
    () => false,
  );
  if (status) {
    await git(workspace.workdir, ["add", "-A"], env);
  }
  // A change git won't stage, such as new content inside a nested repository
  // or a submodule, shows in status but leaves nothing to commit.
  if (merging || (status && (await staged(workspace.workdir, env)))) {
    await git(
      workspace.workdir,
      [
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "commit",
        "--no-verify",
        "-m",
        message,
      ],
      env,
    );
  }
  const head = await git(workspace.workdir, ["rev-parse", "HEAD"], env);
  return head === workspace.baseSha ? undefined : head;
};

const PUBLISHABLE_MODES = new Set(["100644", "100755", "120000"]);

/**
 * Every file that differs between the base and head, with its content at
 * head. Submodule changes are refused rather than silently dropped.
 */
export const collectChanges = async (
  workspace: Workspace,
  headSha: string,
): Promise<Array<FileChange>> => {
  const env = await inWorktree(workspace);
  const raw = await git(
    workspace.workdir,
    [
      "diff",
      "--name-status",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      workspace.baseSha,
      headSha,
    ],
    env,
  );
  const parts = raw.split("\0").filter(Boolean);
  const changes: Array<FileChange> = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (status === "D") {
      changes.push({ path, deleted: true });
      continue;
    }
    const entry = await git(
      workspace.workdir,
      ["ls-tree", headSha, "--", path],
      env,
    );
    const mode = entry.split(/\s/)[0];
    if (!PUBLISHABLE_MODES.has(mode)) {
      throw new Error(`cannot publish ${path}: unsupported mode ${mode}`);
    }
    const { stdout } = await exec("git", ["show", `${headSha}:${path}`], {
      cwd: workspace.workdir,
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    changes.push({
      path,
      mode: mode as "100644" | "100755" | "120000",
      contentBase64: (stdout as Buffer).toString("base64"),
    });
  }
  return changes;
};

/**
 * The commits this branch merged in since its base: the other parents of
 * the merges on its own line of history. Merges that came in with them,
 * already on the branch merged, aren't this run's. The merge Kado made to
 * bring saved work onto the base (`resumeMerge`) isn't counted.
 */
export const mergedFrom = async (
  workspace: Workspace,
  headSha: string,
): Promise<Array<string>> => {
  const out = await git(
    workspace.workdir,
    [
      "rev-list",
      "--merges",
      "--first-parent",
      "--parents",
      `${workspace.baseSha}..${headSha}`,
    ],
    await inWorktree(workspace),
  ).catch(() => "");
  return [
    ...new Set(
      out
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim().split(/\s+/))
        .filter(([commit]) => commit !== workspace.resumeMerge)
        .flatMap((parts) => parts.slice(2)),
    ),
  ].slice(0, 20);
};

/**
 * Why a run asked to merge `base` in didn't: the base must be an ancestor of
 * the new head, and the head must merge with it without conflicts. Undefined
 * when it did.
 */
export const baseNotMerged = async (
  workspace: Workspace,
  base: string,
  headSha: string,
): Promise<string | undefined> => {
  const short = base.slice(0, 7);
  // Runs after the agent: named folders only, never the worktree's own files.
  const env = await inWorktree(workspace);
  const ancestor = await git(
    workspace.workdir,
    ["merge-base", "--is-ancestor", base, headSha],
    env,
  ).then(
    () => true,
    () => false,
  );
  if (!ancestor) {
    return `the result doesn't contain the base commit ${short} it was asked to merge in`;
  }
  const clean = await git(
    workspace.workdir,
    ["merge-tree", "--write-tree", base, headSha],
    env,
  ).then(
    () => true,
    () => false,
  );
  return clean
    ? undefined
    : `the result still conflicts with the base commit ${short}`;
};

export const createBundle = async (
  workspace: Workspace,
  outPath: string,
): Promise<void> => {
  await mkdir(dirname(outPath), { recursive: true });
  await git(
    workspace.workdir,
    ["bundle", "create", outPath, workspace.branch, `^${workspace.baseSha}`],
    await inWorktree(workspace),
  );
};

/**
 * Bring an earlier attempt's commits into a clone from its bundle. The
 * bundle's base must be there first; it's fetched when it isn't.
 */
export const importBundle = async (
  repoPath: string,
  bundlePath: string,
  baseSha: string,
) => {
  await ensureCommit(repoPath, baseSha);
  await git(repoPath, ["bundle", "unbundle", bundlePath]);
};

export const removeWorkspace = async (repoPath: string, workdir: string) => {
  await git(repoPath, ["worktree", "remove", "--force", workdir]).catch(
    async () => {
      await rm(workdir, { recursive: true, force: true });
      await git(repoPath, ["worktree", "prune"]);
    },
  );
  // A run's own clone goes with its worktree, and the objects in it.
  if (existsSync(join(repoPath, ".git", RUN_CLONE_MARK))) {
    await rm(repoPath, { recursive: true, force: true });
    // The attempt's folder, once its last clone is gone.
    await rmdir(dirname(repoPath)).catch(() => undefined);
  }
};

/**
 * Keep Kado's own materialized skill folders out of the agent's commits.
 * They live in the worktree so every harness discovers them, but they are
 * not the repository's work; the exclude file belongs to the worker's git
 * folder, not the agent-writable worktree, and is written before the run.
 */
export const excludeWorkspacePaths = async (
  workspace: Workspace,
  paths: ReadonlyArray<string>,
): Promise<void> => {
  const env = await inWorktree(workspace);
  const named = await git(
    workspace.workdir,
    ["rev-parse", "--git-path", "info/exclude"],
    env,
  );
  const path = isAbsolute(named) ? named : resolve(workspace.workdir, named);
  await mkdir(dirname(path), { recursive: true });
  const existing = await readFile(path, "utf8").catch(() => "");
  const lines = new Set(existing.split("\n"));
  const missing = paths.filter((p) => !lines.has(p));
  if (!missing.length) return;
  const prefix =
    existing && !existing.endsWith("\n") ? `${existing}\n` : existing;
  await writeFile(path, `${prefix}${missing.join("\n")}\n`);
};

/**
 * Settings the worker's own git always uses beside an agent of another
 * user: no hooks and no fsmonitor, whatever a repository's config says.
 * Set through the environment, which git counts as command-line config,
 * so a repository's config can't turn them back on.
 */
export const hardenGit = (env: NodeJS.ProcessEnv = process.env): void => {
  // What -c can pin; the rest (url rewrites, includes, alternates) is
  // kept safe by lockGitDir, since -c can't override it.
  const settings: Array<[string, string]> = [
    ["core.hooksPath", "/dev/null"],
    ["core.fsmonitor", "false"],
    ["core.sshCommand", "ssh"],
    ["credential.helper", ""],
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
    ["protocol.ssh.allow", "always"],
    ["protocol.file.allow", "always"],
  ];
  const start = Number(env.GIT_CONFIG_COUNT ?? 0);
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${start + i}`] = key;
    env[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(start + settings.length);
};

/**
 * Hand a worktree's files to the agent user, through the image's one
 * sudo rule for it (infra/worker/kado-own), which only takes a folder in
 * /work and only changes files the worker owns. Owning them is what lets
 * the agent's tools chmod, as projen does. The worker reads them on
 * through the shared group.
 */
export const ownWorkdir = async (workdir: string): Promise<void> => {
  try {
    await exec("/usr/bin/sudo", ["-n", "/usr/local/sbin/kado-own", workdir]);
  } catch (error) {
    const said = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`kado-own failed${said ? `: ${said}` : ""}`, {
      cause: error,
    });
  }
};
