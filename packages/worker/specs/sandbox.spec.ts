import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileNoFollow, writeFileNoFollow } from "@kado/agents";
import { describe, expect, it } from "bun:test";
import {
  checkoutAuthEnv,
  commitChanges,
  createBundle,
  createWorkspace,
  ensureCommit,
  hardenGit,
  importBundle,
  localBase,
  lockGitDir,
  mergedFrom,
  mirrorLocalClone,
  removeWorkspace,
  screenshotFiles,
  syncCheckout,
  worktreeGitDir,
} from "../src";

const makeRepo = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "kado-repo-")));
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { dir, git };
};

/** Whether the agent's group may write to it. */
const groupWrites = async (path: string) =>
  Math.floor(((await stat(path)).mode % 0o1000) / 0o20) % 2 === 1;

/** The git settings the agent's environment carries. */
const agentGitEnv = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

describe("the worker beside an agent of another user", () => {
  it("commits through the worktree's own git folder, never a .git file the agent rewrote", async () => {
    const repo = await makeRepo();
    const decoy = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_g",
      attemptId: "att_g",
      baseRef: "main",
    });
    const gitDir = await worktreeGitDir(repo.dir, ws.workdir);
    expect(gitDir).toBe(join(repo.dir, ".git", "worktrees", "tsk_g-att_g"));

    // The agent points the worktree at a git folder of its choosing.
    await writeFile(join(ws.workdir, ".git"), `gitdir: ${decoy.dir}/.git\n`);
    await writeFile(join(ws.workdir, "change.txt"), "x\n");
    const head = await commitChanges(ws, "the change", {
      name: "K",
      email: "k@k",
    });
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.git("rev-parse", ws.branch)).toBe(head!);
    // The decoy saw nothing.
    expect(decoy.git("log", "--oneline")).not.toContain("the change");
  });

  it("locks what steers the worker's git, and leaves the agent's group what commits need", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_l",
      attemptId: "att_l",
      baseRef: "main",
    });
    const other = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_o",
      attemptId: "att_o",
      baseRef: "main",
    });
    const git = join(repo.dir, ".git");
    await mkdir(join(git, "objects", "info"), { recursive: true });
    await lockGitDir(repo.dir, [ws.workdir]);
    // The agent can't write these, so it can't plant url.*.insteadOf,
    // include.path, hooks, alternates, or another worktree's records.
    for (const path of [
      git,
      join(git, "config"),
      join(git, "hooks"),
      join(git, "HEAD"),
      join(git, "worktrees"),
      join(git, "objects", "info"),
      (await worktreeGitDir(repo.dir, other.workdir))!,
    ]) {
      expect([path, await groupWrites(path)]).toEqual([path, false]);
    }
    // It can write where its commits, merges and stashes go.
    for (const path of [
      join(git, "objects"),
      join(git, "refs"),
      join(git, "refs", "heads"),
      join(git, "logs"),
      (await worktreeGitDir(repo.dir, ws.workdir))!,
    ]) {
      expect([path, await groupWrites(path)]).toEqual([path, true]);
    }
    // Sticky, so objects/info can't be renamed away and replaced.
    expect((await stat(join(git, "objects"))).mode % 0o2000 >= 0o1000).toBe(
      true,
    );
  });

  it("lets the agent commit a merge in its worktree, which the worker then publishes", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_m",
      attemptId: "att_m",
      baseRef: "main",
    });
    // The base moves on while the PR waits.
    await writeFile(join(repo.dir, "base.txt"), "base\n");
    repo.git("add", "base.txt");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "base",
    );
    const baseSha = repo.git("rev-parse", "main");
    await lockGitDir(repo.dir, [ws.workdir]);

    // The agent's git, as the agent's environment runs it.
    const agent = (...args: Array<string>) =>
      execFileSync("git", args, {
        cwd: ws.workdir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ...agentGitEnv,
          GIT_AUTHOR_NAME: "Kado",
          GIT_AUTHOR_EMAIL: "kado@localhost",
          GIT_COMMITTER_NAME: "Kado",
          GIT_COMMITTER_EMAIL: "kado@localhost",
        },
      }).trim();
    await writeFile(join(ws.workdir, "work.txt"), "work\n");
    agent("add", "work.txt");
    agent("stash");
    agent("stash", "pop");
    agent("add", "work.txt");
    agent("commit", "-qm", "work");
    agent("merge", "--no-edit", "-q", baseSha);
    const head = agent("rev-parse", "HEAD");

    expect(
      await commitChanges(ws, "nothing left", { name: "K", email: "k@k" }),
    ).toBe(head);
    expect(await mergedFrom(ws, head)).toEqual([baseSha]);
  });

  it("keeps a planted hook, fsmonitor or sshCommand from running in the worker's git", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_p",
      attemptId: "att_p",
      baseRef: "main",
    });
    const marker = join(root, "ran");
    const hooks = join(root, "hooks");
    await mkdir(hooks);
    const script = `#!/bin/sh\necho ran >> ${marker}\n`;
    for (const name of ["post-commit", "pre-commit", "fsmonitor"]) {
      await writeFile(join(hooks, name), script);
      await chmod(join(hooks, name), 0o755);
    }
    repo.git("config", "core.hooksPath", hooks);
    repo.git("config", "core.fsmonitor", join(hooks, "fsmonitor"));
    repo.git("config", "core.sshCommand", join(hooks, "fsmonitor"));
    const saved = { ...process.env };
    try {
      hardenGit(process.env);
      await writeFile(join(ws.workdir, "x.txt"), "x\n");
      const head = await commitChanges(ws, "x", { name: "K", email: "k@k" });
      expect(head).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
    expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
  });

  it("turns off hooks and fsmonitor for the worker's own git", () => {
    const env: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "c",
    };
    hardenGit(env);
    expect(env).toMatchObject({
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "c",
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: "/dev/null",
      GIT_CONFIG_KEY_2: "core.fsmonitor",
      GIT_CONFIG_VALUE_2: "false",
      GIT_CONFIG_KEY_4: "credential.helper",
      GIT_CONFIG_VALUE_4: "",
    });
    expect(Number(env.GIT_CONFIG_COUNT)).toBeGreaterThan(4);
  });

  it("never follows a link the agent left among its screenshots", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "kado-s-")));
    const secret = join(scratch, "..", `worker-${Date.now()}.json`);
    await writeFile(secret, '{"token":"x"}');
    const shots = join(scratch, "screenshots");
    await mkdir(shots);
    await writeFile(join(shots, "1-home.png"), "png");
    await symlink(secret, join(shots, "2-steal.png"));
    expect((await screenshotFiles(shots)).map((f) => f.name)).toEqual([
      "1-home.png",
    ]);
    // Nor a screenshots folder that is itself a link.
    const elsewhere = join(scratch, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "1.png"), "png");
    await symlink(elsewhere, join(scratch, "linked"));
    expect(await screenshotFiles(join(scratch, "linked"))).toEqual([]);
    await expect(
      readFileNoFollow(scratch, join(shots, "2-steal.png")),
    ).rejects.toThrow(/symbolic link/);
  });

  it("writes a session file in place of a link the agent planted, not through it", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "kado-h-")));
    const target = join(home, "..", `node-only-${Date.now()}`);
    await writeFile(target, "original");
    const dir = join(home, ".claude", "projects", "p");
    await mkdir(dir, { recursive: true });
    await symlink(target, join(dir, "s.jsonl"));
    await writeFileNoFollow(home, join(dir, "s.jsonl"), "session");
    expect(await readFile(target, "utf8")).toBe("original");
    expect(await readFile(join(dir, "s.jsonl"), "utf8")).toBe("session");
    // A linked folder on the way is refused.
    await symlink(home, join(home, ".claude", "projects", "q"));
    await expect(
      writeFileNoFollow(home, join(home, ".claude", "projects", "q", "x"), "x"),
    ).rejects.toThrow(/symbolic link/);
  });
});

describe("a run's own clone", () => {
  /** Every loose object and pack file in a git folder's object store. */
  const objectFiles = async (gitDir: string): Promise<Array<string>> => {
    const out: Array<string> = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "info") await walk(path);
        } else {
          out.push(path);
        }
      }
    };
    await walk(join(gitDir, "objects"));
    return out.sort();
  };

  it("keeps the agent's objects out of the shared clone, which it can only read", async () => {
    const repo = await makeRepo();
    // The shared clone's objects as a pack, as a fetch leaves them.
    repo.git("gc", "-q");
    await writeFile(join(repo.dir, "base.txt"), "base\n");
    repo.git("add", "base.txt");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "base",
    );
    const baseSha = repo.git("rev-parse", "main");
    repo.git("reset", "-q", "--hard", "HEAD~1");
    const sharedGit = join(repo.dir, ".git");
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const runsRoot = join(root, "runs");
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root: join(root, "worktrees"),
      taskId: "tsk_r",
      attemptId: "att_r",
      baseRef: "main",
      runsRoot,
    });
    expect(ws.clonePath).toBe(repo.dir);
    expect(ws.repoPath.startsWith(`${runsRoot}/`)).toBe(true);
    // The run's clone borrows the shared objects; it copies none.
    expect(
      (
        await readFile(
          join(ws.repoPath, ".git", "objects", "info", "alternates"),
          "utf8",
        )
      ).trim(),
    ).toBe(join(sharedGit, "objects"));
    await lockGitDir(ws.repoPath, [ws.workdir]);

    // Nothing in the shared clone's git folder is the agent's group's to
    // change: no object, pack or index it could add, replace or remove.
    const walk = async (dir: string): Promise<Array<string>> => {
      const out = [dir];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        out.push(...(entry.isDirectory() ? await walk(path) : [path]));
      }
      return out;
    };
    for (const path of await walk(sharedGit)) {
      expect([path, await groupWrites(path)]).toEqual([path, false]);
    }
    // The run's own objects are where the agent writes.
    expect(await groupWrites(join(ws.repoPath, ".git", "objects"))).toBe(true);
    expect(
      await groupWrites(join(ws.repoPath, ".git", "objects", "info")),
    ).toBe(false);

    const before = await objectFiles(sharedGit);
    const agent = (...args: Array<string>) =>
      execFileSync("git", args, {
        cwd: ws.workdir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ...agentGitEnv,
          GIT_AUTHOR_NAME: "Kado",
          GIT_AUTHOR_EMAIL: "kado@localhost",
          GIT_COMMITTER_NAME: "Kado",
          GIT_COMMITTER_EMAIL: "kado@localhost",
        },
      }).trim();
    await writeFile(join(ws.workdir, "work.txt"), "work\n");
    agent("add", "work.txt");
    agent("stash");
    agent("stash", "pop");
    agent("add", "work.txt");
    agent("commit", "-qm", "work");
    // A conflict run's base, fetched into the shared clone after the
    // run's clone was made, is still there through the alternates.
    agent("merge", "--no-edit", "-q", baseSha);
    const head = agent("rev-parse", "HEAD");
    expect(await objectFiles(sharedGit)).toEqual(before);

    expect(
      await commitChanges(ws, "nothing left", { name: "K", email: "k@k" }),
    ).toBe(head);
    expect(await mergedFrom(ws, head)).toEqual([baseSha]);
    const bundle = join(root, "out.bundle");
    await createBundle(ws, bundle);
    const listed = execFileSync("git", ["bundle", "list-heads", bundle], {
      encoding: "utf8",
    });
    expect(listed).toContain(head);
    // The worker brings the run's commits into the shared clone only
    // through the bundle, whose objects git checks as it reads them.
    await importBundle(repo.dir, bundle, ws.baseSha);
    expect(repo.git("cat-file", "-t", head)).toBe("commit");

    await removeWorkspace(ws.repoPath, ws.workdir);
    expect(existsSync(ws.repoPath)).toBe(false);
    expect(existsSync(ws.workdir)).toBe(false);
    expect(repo.git("cat-file", "-t", baseSha)).toBe("commit");
  });
});

describe("the checkout token", () => {
  it("never goes on git's command line", async () => {
    const upstream = await makeRepo();
    const bin = await realpath(await mkdtemp(join(tmpdir(), "kado-gitlog-")));
    const log = join(bin, "argv.log");
    const realGit = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    // A git that writes down every command line and the header's presence.
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nenv | grep -c '^GIT_CONFIG_VALUE_[0-9]*=Authorization: Basic ' >> '${log}'\nexec '${realGit}' "$@"\n`,
    );
    await chmod(join(bin, "git"), 0o755);
    const token = "ghs_" + "x".repeat(36);
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-co-")));
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const checkout = { url: upstream.dir, token } as Parameters<
        typeof syncCheckout
      >[0]["checkout"];
      const first = await syncCheckout({
        root,
        name: "acme/app",
        checkout,
        branch: "main",
      });
      expect(first.baseRef).toBe("origin/main");
      await syncCheckout({ root, name: "acme/app", checkout, branch: "main" });
    } finally {
      process.env.PATH = path;
    }
    const written = await readFile(log, "utf8");
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    expect(written).toContain("clone");
    expect(written).toContain("fetch");
    expect(written).not.toContain(token);
    expect(written).not.toContain(basic);
    expect(written).not.toContain("extraHeader");
    // Each command had the header, from its environment.
    expect(
      written
        .split("\n")
        .filter((line) => /^\d+$/.test(line))
        .every((line) => line === "1"),
    ).toBe(true);
  });

  it("is added after the settings the environment already counts", () => {
    const env = checkoutAuthEnv("t", {
      GIT_CONFIG_COUNT: "3",
    } as NodeJS.ProcessEnv);
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(env.GIT_CONFIG_KEY_3).toBe("http.extraHeader");
    expect(env.GIT_CONFIG_VALUE_3).toMatch(/^Authorization: Basic /);
  });
});

describe("a laptop's own clone inside Kado's image", () => {
  /** An upstream, and the person's clone of it with origin fetched. */
  const personClone = async () => {
    const upstream = await makeRepo();
    upstream.git("checkout", "-q", "-b", "feature");
    upstream.git("checkout", "-q", "main");
    const parent = await realpath(await mkdtemp(join(tmpdir(), "kado-host-")));
    const dir = join(parent, "app");
    execFileSync("git", ["clone", "-q", upstream.dir, dir]);
    const git = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    return { upstream, dir, git };
  };

  it("works in a copy of its own and never writes to the person's clone", async () => {
    const host = await personClone();
    const before = {
      config: await readFile(join(host.dir, ".git", "config"), "utf8"),
      refs: host.git("for-each-ref"),
      worktrees: host.git("worktree", "list"),
    };
    const work = await realpath(await mkdtemp(join(tmpdir(), "kado-work-")));
    const mirror = await mirrorLocalClone({
      hostPath: host.dir,
      root: join(work, "repos", "_local"),
      name: "acme/app",
    });
    expect(mirror).toBe(join(work, "repos", "_local", "acme", "app"));
    // origin's default branch, as the person's clone knows it.
    expect(await localBase(mirror, "HEAD")).toBe("origin/main");
    const ws = await createWorkspace({
      repoPath: mirror,
      root: join(work, "worktrees"),
      taskId: "tsk_m",
      attemptId: "att_m",
      baseRef: "origin/main",
    });
    await lockGitDir(mirror, [ws.workdir]);
    await writeFile(join(ws.workdir, "change.txt"), "x\n");
    const head = await commitChanges(ws, "the change", {
      name: "K",
      email: "k@k",
    });
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    // The person's clone is as it was: no branch, worktree or config.
    expect(await readFile(join(host.dir, ".git", "config"), "utf8")).toBe(
      before.config,
    );
    expect(host.git("for-each-ref")).toBe(before.refs);
    expect(host.git("worktree", "list")).toBe(before.worktrees);
  });

  it("picks up what the person fetched, branches and commits by id", async () => {
    const host = await personClone();
    const work = await realpath(await mkdtemp(join(tmpdir(), "kado-work-")));
    const args = {
      hostPath: host.dir,
      root: join(work, "repos", "_local"),
      name: "acme/app",
    };
    const mirror = await mirrorLocalClone(args);
    // A branch of the person's own, by its name.
    host.git("checkout", "-q", "-b", "mine");
    const mine = host.git("rev-parse", "HEAD");
    // A new upstream commit the person has fetched.
    await writeFile(join(host.upstream.dir, "more.txt"), "y\n");
    host.upstream.git("add", ".");
    host.upstream.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "more",
    );
    const sha = host.upstream.git("rev-parse", "HEAD");
    host.git("fetch", "-q", "origin");
    await ensureCommit(mirror, sha);
    const git = (...a: Array<string>) =>
      execFileSync("git", a, { cwd: mirror, encoding: "utf8" }).trim();
    expect(git("cat-file", "-t", sha)).toBe("commit");
    await mirrorLocalClone(args);
    expect(git("rev-parse", "mine")).toBe(mine);
    expect(git("rev-parse", "origin/main")).toBe(sha);
  });
});

describe("a resumed run", () => {
  const commit = (
    repo: { git: (...a: Array<string>) => string },
    name: string,
    body: string,
  ) =>
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qam",
      name,
    ) && body;

  it("starts on the current base with its saved work on top", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const base = repo.git("rev-parse", "main");
    // Saved work, made on the old base.
    repo.git("checkout", "-q", "-b", "saved");
    await writeFile(join(repo.dir, "saved.txt"), "s\n");
    repo.git("add", ".");
    commit(repo, "saved", "");
    const saved = repo.git("rev-parse", "HEAD");
    // The base moves on.
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "landed.txt"), "l\n");
    repo.git("add", ".");
    commit(repo, "landed", "");
    const current = repo.git("rev-parse", "main");

    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_r",
      attemptId: "att_r",
      baseRef: "main",
      continueFrom: { headSha: saved, baseSha: base },
    });
    expect(ws.savedWork).toBe("merged");
    expect(ws.baseSha).toBe(current);
    expect(existsSync(join(ws.workdir, "landed.txt"))).toBe(true);
    expect(existsSync(join(ws.workdir, "saved.txt"))).toBe(true);
    expect(repo.git("rev-parse", `${ws.branch}^2`)).toBe(current);
    // The saved commit keeps its SHA.
    expect(repo.git("rev-parse", `${ws.branch}^1`)).toBe(saved);
    repo.git("merge-base", "--is-ancestor", saved, ws.branch);
    // Kado's own merge isn't something the run merged in.
    expect(ws.resumeMerge).toBe(repo.git("rev-parse", ws.branch));
    expect(await mergedFrom(ws, ws.resumeMerge as string)).toEqual([]);
  });

  it("still reports a merge the saved work already made", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const base = repo.git("rev-parse", "main");
    repo.git("checkout", "-q", "-b", "side");
    await writeFile(join(repo.dir, "side.txt"), "x\n");
    repo.git("add", ".");
    commit(repo, "side", "");
    const side = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "-b", "saved", "main");
    await writeFile(join(repo.dir, "saved.txt"), "s\n");
    repo.git("add", ".");
    commit(repo, "saved", "");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      "side",
    );
    const saved = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "landed.txt"), "l\n");
    repo.git("add", ".");
    commit(repo, "landed", "");

    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_s",
      attemptId: "att_s",
      baseRef: "main",
      continueFrom: { headSha: saved, baseSha: base },
    });
    expect(ws.savedWork).toBe("merged");
    expect(await mergedFrom(ws, repo.git("rev-parse", ws.branch))).toEqual([
      side,
    ]);
  });

  it("doesn't record a saved merge as its own when the resume is a no-op", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const base = repo.git("rev-parse", "main");
    repo.git("checkout", "-q", "-b", "side");
    await writeFile(join(repo.dir, "side.txt"), "x\n");
    repo.git("add", ".");
    commit(repo, "side", "");
    const side = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "-b", "saved", "main");
    await writeFile(join(repo.dir, "saved.txt"), "s\n");
    repo.git("add", ".");
    commit(repo, "saved", "");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      "side",
    );
    const saved = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");

    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_n",
      attemptId: "att_n",
      baseRef: "main",
      continueFrom: { headSha: saved, baseSha: base },
    });
    expect(ws.savedWork).toBe("merged");
    expect(repo.git("rev-parse", ws.branch)).toBe(saved);
    expect(ws.resumeMerge).toBeUndefined();
    expect(await mergedFrom(ws, saved)).toEqual([side]);
  });

  it("keeps a saved merge commit", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const base = repo.git("rev-parse", "main");
    repo.git("checkout", "-q", "-b", "saved");
    await writeFile(join(repo.dir, "saved.txt"), "s\n");
    repo.git("add", ".");
    commit(repo, "saved", "");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "m.txt"), "m\n");
    repo.git("add", ".");
    commit(repo, "m", "");
    repo.git("checkout", "-q", "saved");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      "main",
    );
    const saved = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "landed.txt"), "l\n");
    repo.git("add", ".");
    commit(repo, "landed", "");

    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_m",
      attemptId: "att_m",
      baseRef: "main",
      continueFrom: { headSha: saved, baseSha: base },
    });
    expect(ws.savedWork).toBe("merged");
    repo.git("merge-base", "--is-ancestor", saved, ws.branch);
    expect(existsSync(join(ws.workdir, "landed.txt"))).toBe(true);
    expect(existsSync(join(ws.workdir, "m.txt"))).toBe(true);
  });

  it("starts from the current base alone when the saved work conflicts", async () => {
    const repo = await makeRepo();
    const root = await realpath(await mkdtemp(join(tmpdir(), "kado-wt-")));
    const base = repo.git("rev-parse", "main");
    repo.git("checkout", "-q", "-b", "saved");
    await writeFile(join(repo.dir, "README.md"), "mine\n");
    commit(repo, "saved", "");
    const saved = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "README.md"), "theirs\n");
    commit(repo, "landed", "");
    const current = repo.git("rev-parse", "main");

    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_c",
      attemptId: "att_c",
      baseRef: "main",
      continueFrom: { headSha: saved, baseSha: base },
    });
    expect(ws.savedWork).toBe("conflict");
    expect(ws.savedHead).toBe(saved);
    expect(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: ws.workdir,
        encoding: "utf8",
      }).trim(),
    ).toBe(current);
    expect(await readFile(join(ws.workdir, "README.md"), "utf8")).toBe(
      "theirs\n",
    );
  });
});
