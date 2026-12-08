import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { Journal } from "../src/journal";
import { modelRefused, splitTitle } from "../src/worker";
import {
  collectChanges,
  commitChanges,
  createBundle,
  createWorkspace,
  ensureCommit,
  localBase,
  baseNotMerged,
  mergedFrom,
  redactGit,
} from "../src/workspace";

const makeRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), "kado-repo-"));
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { dir, git };
};

describe("workspace", () => {
  it("skips the commit when git stages nothing, such as an edit inside a nested repository", async () => {
    const repo = await makeRepo();
    const root = await mkdtemp(join(tmpdir(), "kado-wt-"));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_n",
      attemptId: "att_n",
      baseRef: "main",
    });
    const nested = join(ws.workdir, "nested");
    const inNested = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: nested, encoding: "utf8" });
    execFileSync("mkdir", [nested]);
    inNested("init", "-q", "-b", "main");
    await writeFile(join(nested, "a.txt"), "a\n");
    inNested("add", ".");
    inNested("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
    const first = await commitChanges(ws, "add nested", {
      name: "K",
      email: "k@k",
    });
    expect(first).toMatch(/^[0-9a-f]{40}$/);

    await writeFile(join(nested, "a.txt"), "changed\n");
    expect(
      await commitChanges(ws, "edit inside nested", {
        name: "K",
        email: "k@k",
      }),
    ).toBe(first);
  });

  it("commits a merge the agent left in progress, even one that changes no files", async () => {
    const repo = await makeRepo();
    const root = await mkdtemp(join(tmpdir(), "kado-wt-"));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_m",
      attemptId: "att_m",
      baseRef: "main",
    });
    const run = (...args: Array<string>) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { cwd: ws.workdir, encoding: "utf8" },
      );
    await writeFile(join(ws.workdir, "side.txt"), "s\n");
    run("add", ".");
    run("commit", "-qm", "side");
    const side = run("rev-parse", "HEAD").trim();
    run("reset", "-q", "--hard", ws.baseSha);
    await writeFile(join(ws.workdir, "side.txt"), "s\n");
    run("add", ".");
    run("commit", "-qm", "same");
    const before = run("rev-parse", "HEAD").trim();
    run("merge", "--no-commit", "--no-ff", "-s", "ours", side);
    const head = await commitChanges(ws, "merge", { name: "K", email: "k@k" });
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(head).not.toBe(before);
    expect(
      run("rev-list", "--parents", "-n1", "HEAD").trim().split(" "),
    ).toHaveLength(3);
  });

  it("keeps credentials out of git errors", () => {
    const token = `ghs_${"a".repeat(36)}`;
    expect(
      redactGit(
        `git -c http.extraHeader=Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hz fetch https://x-access-token:${token}@github.com/o/r ${token}`,
      ),
    ).toBe(
      "git -c http.extraHeader=Authorization: Basic [redacted] fetch https://[redacted]@github.com/o/r [redacted]",
    );
  });

  it("commits agent changes on a task branch and bundles only the new commits", async () => {
    const repo = await makeRepo();
    const root = await mkdtemp(join(tmpdir(), "kado-wt-"));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_1",
      attemptId: "att_1",
      baseRef: "main",
    });
    expect(ws.branch).toBe("kado/tsk_1/att_1");

    expect(
      await commitChanges(ws, "nothing", { name: "K", email: "k@k" }),
    ).toBeUndefined();
    await writeFile(join(ws.workdir, "new.txt"), "x");
    const head = await commitChanges(ws, "add file", {
      name: "K",
      email: "k@k",
    });
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const bundle = join(root, "out.bundle");
    await createBundle(ws, bundle);
    const verify = execFileSync("git", ["bundle", "verify", bundle], {
      cwd: repo.dir,
      encoding: "utf8",
    });
    expect(verify).toContain(`${head} refs/heads/kado/tsk_1/att_1`);
    expect(verify).toContain(`requires this ref:\n${ws.baseSha}`);
    // The original clone's main branch is untouched.
    expect(repo.git("rev-parse", "main")).toBe(ws.baseSha);
  });

  it("collects changes from agent commits and leftovers, with modes and deletions", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.dir, "old.txt"), "old");
    repo.git("add", ".");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "two",
    );
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root: await mkdtemp(join(tmpdir(), "kado-wt-")),
      taskId: "tsk_2",
      attemptId: "att_2",
      baseRef: "main",
    });
    const wgit = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: ws.workdir, encoding: "utf8" });
    // The agent commits one change itself and leaves others uncommitted.
    await writeFile(join(ws.workdir, "a.txt"), "a");
    wgit("add", "a.txt");
    wgit(
      "-c",
      "user.name=agent",
      "-c",
      "user.email=a@a",
      "commit",
      "-qm",
      "agent",
    );
    await writeFile(join(ws.workdir, "run.sh"), "#!/bin/sh\n");
    await chmod(join(ws.workdir, "run.sh"), 0o755);
    wgit("rm", "-q", "old.txt");

    const head = await commitChanges(ws, "kado", { name: "K", email: "k@k" });
    expect(head).toBeDefined();
    const changes = await collectChanges(ws, head!);
    expect(changes).toEqual([
      {
        path: "a.txt",
        mode: "100644",
        contentBase64: Buffer.from("a").toString("base64"),
      },
      { path: "old.txt", deleted: true },
      {
        path: "run.sh",
        mode: "100755",
        contentBase64: Buffer.from("#!/bin/sh\n").toString("base64"),
      },
    ]);
  });
});

describe("starting from a commit", () => {
  it("fetches a commit the clone doesn't have, then branches from it", async () => {
    const origin = await makeRepo();
    const clone = await mkdtemp(join(tmpdir(), "kado-clone-"));
    execFileSync("git", ["clone", "-q", origin.dir, clone]);
    await writeFile(join(origin.dir, "fix.txt"), "pr head");
    origin.git("checkout", "-qb", "fix/thing");
    origin.git("add", ".");
    origin.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "pr",
    );
    const sha = origin.git("rev-parse", "HEAD");

    await ensureCommit(clone, sha);
    const ws = await createWorkspace({
      repoPath: clone,
      root: await mkdtemp(join(tmpdir(), "kado-wt-")),
      taskId: "tsk_1",
      attemptId: "att_2",
      baseRef: sha,
    });
    expect(ws.baseSha).toBe(sha);
    expect(await readFile(join(ws.workdir, "fix.txt"), "utf8")).toBe("pr head");
    // Branch names are left to the caller.
    await ensureCommit(clone, "main");
  });
});

describe("merged commits", () => {
  it("are the other parents of merges since the base", async () => {
    const repo = await makeRepo();
    const base = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-qb", "side");
    await writeFile(join(repo.dir, "side.txt"), "side\n");
    repo.git("add", ".");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "side",
    );
    const side = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "main.txt"), "main\n");
    repo.git("add", ".");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "main",
    );
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      side,
    );
    const head = repo.git("rev-parse", "HEAD");
    const workspace = {
      repoPath: repo.dir,
      workdir: repo.dir,
      branch: "main",
      baseSha: base,
    };
    expect(await mergedFrom(workspace, head)).toEqual([side]);
    expect(await mergedFrom(workspace, base)).toEqual([]);

    // Merging a branch that had merges of its own: only this branch's merge
    // counts, not the ones it brought along.
    repo.git("checkout", "-qb", "other", base);
    await writeFile(join(repo.dir, "other.txt"), "other\n");
    repo.git("add", ".");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "other",
    );
    const other = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "side");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      other,
    );
    const sideWithMerge = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "--no-edit",
      sideWithMerge,
    );
    const again = repo.git("rev-parse", "HEAD");
    expect(await mergedFrom({ ...workspace, baseSha: head }, again)).toEqual([
      sideWithMerge,
    ]);
  });
});

describe("a laptop clone's base", () => {
  it("is origin's default branch, not the branch checked out locally", async () => {
    const origin = await makeRepo();
    const clone = await mkdtemp(join(tmpdir(), "kado-clone-"));
    execFileSync("git", ["clone", "-q", origin.dir, clone]);
    execFileSync("git", ["checkout", "-qb", "my/local-work"], { cwd: clone });
    expect(await localBase(clone, "HEAD")).toBe("origin/main");
    expect(await localBase(clone, "develop")).toBe("develop");
  });

  it("refuses to guess when the clone has no origin", async () => {
    const lonely = await makeRepo();
    await expect(localBase(lonely.dir, "HEAD")).rejects.toThrow(
      "default branch",
    );
  });
});

describe("journal", () => {
  const done = { assignmentId: "asg_done", attemptId: "att_1" };
  const open = { assignmentId: "asg_open", attemptId: "att_2" };

  it("finds unfinished attempts and tolerates a torn last line", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    const journal = new Journal(home);
    await journal.append(done, { step: "started" });
    await journal.append(done, { step: "result_uploaded", state: "succeeded" });
    await journal.append(open, { step: "started" });
    const path = join(home, "journal", "asg_open.att_2.jsonl");
    await writeFile(path, `${await readFile(path, "utf8")}{"step":"agent_fin`);

    expect(await journal.unfinished()).toEqual([open]);
    expect((await journal.read(open)).map((r) => r.step)).toEqual(["started"]);
  });

  it("keeps each attempt of one assignment apart", async () => {
    const journal = new Journal(await mkdtemp(join(tmpdir(), "kado-home-")));
    const first = { assignmentId: "asg_1", attemptId: "att_a" };
    const retry = { assignmentId: "asg_1", attemptId: "att_b" };
    await journal.append(first, { step: "started" });
    await journal.append(first, { step: "reconciled", decision: "requeued" });
    await journal.append(retry, { step: "started" });

    expect(await journal.unfinished()).toEqual([retry]);
    expect((await journal.read(retry)).map((r) => r.step)).toEqual(["started"]);
  });
});

describe("PR title", () => {
  it("takes the agent's title line off the summary", () => {
    expect(
      splitTitle("Added the glossary.\n\nPR title: `docs: add a glossary`\n"),
    ).toEqual({
      summary: "Added the glossary.",
      title: "docs: add a glossary",
    });
    expect(splitTitle("**PR title:** fix(projen): pin in hashes")).toEqual({
      summary: "",
      title: "fix(projen): pin in hashes",
    });
  });

  it("uses the last title when the agent corrects itself, and drops the rest", () => {
    expect(
      splitTitle(
        [
          "Added CONTRIBUTING.md.",
          "",
          "PR title: docs: document PR conventions",
          "",
          "That title won't pass the title check, which accepts only feat, fix and chore. Use this one instead:",
          "",
          "PR title: chore: document PR conventions",
        ].join("\n"),
      ),
    ).toEqual({
      summary: "Added CONTRIBUTING.md.",
      title: "chore: document PR conventions",
    });
  });

  it("leaves a summary without one alone", () => {
    expect(splitTitle("Nothing to change.")).toEqual({
      summary: "Nothing to change.",
    });
  });
});

describe("a refused model", () => {
  it("is told from other failures", () => {
    const failed = (summary: string) => ({
      status: "failed" as const,
      summary,
    });
    expect(
      modelRefused(
        failed(
          "API Error: 403 Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions",
        ),
      ),
    ).toBe(true);
    expect(modelRefused(failed("The model gpt-9 does not exist"))).toBe(true);
    expect(modelRefused(failed("tests failed in src/app.ts"))).toBe(false);
    expect(
      modelRefused({ status: "completed", summary: "model access is fine" }),
    ).toBe(false);
  });
});

describe("commits on no branch", () => {
  it("are fetched by id, like a fork PR's head", async () => {
    const origin = await makeRepo();
    // A commit only refs/pull/1/head points at, as GitHub keeps a fork's.
    execFileSync("git", ["checkout", "-q", "-b", "fork"], { cwd: origin.dir });
    await writeFile(join(origin.dir, "fork.txt"), "from a fork\n");
    origin.git("add", ".");
    origin.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "fork change",
    );
    const sha = origin.git("rev-parse", "HEAD");
    origin.git("update-ref", "refs/pull/1/head", sha);
    origin.git("checkout", "-q", "main");
    origin.git("branch", "-q", "-D", "fork");
    const clone = await mkdtemp(join(tmpdir(), "kado-clone-"));
    execFileSync("git", ["clone", "-q", origin.dir, clone]);
    await ensureCommit(clone, sha);
    expect(
      execFileSync("git", ["cat-file", "-t", sha], {
        cwd: clone,
        encoding: "utf8",
      }).trim(),
    ).toBe("commit");
  });
});

describe("a conflict run's base", () => {
  const commit = (repo: Awaited<ReturnType<typeof makeRepo>>, msg: string) =>
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qam",
      msg,
    );

  it("must be an ancestor of the head and merge cleanly", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.dir, "a.txt"), "one\n");
    repo.git("add", ".");
    commit(repo, "a");
    const start = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-qb", "work");
    await writeFile(join(repo.dir, "a.txt"), "work\n");
    commit(repo, "work");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "a.txt"), "main\n");
    commit(repo, "main");
    const base = repo.git("rev-parse", "HEAD");
    const workspace = {
      repoPath: repo.dir,
      workdir: repo.dir,
      branch: "work",
      baseSha: start,
    };
    // Stacked on the old base: the new base isn't in it.
    expect(await baseNotMerged(workspace, base, "work")).toContain(
      "doesn't contain",
    );
    // Merged with the conflict left in: it is an ancestor, content is theirs.
    repo.git("checkout", "-q", "work");
    repo.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "merge",
      "-q",
      "-s",
      "ours",
      "--no-edit",
      base,
    );
    expect(await baseNotMerged(workspace, base, "HEAD")).toBeUndefined();
  });

  it("fails when the merge result still conflicts", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.dir, "a.txt"), "one\n");
    repo.git("add", ".");
    commit(repo, "a");
    const start = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-qb", "work");
    await writeFile(join(repo.dir, "a.txt"), "work\n");
    commit(repo, "work");
    repo.git("checkout", "-q", "main");
    await writeFile(join(repo.dir, "a.txt"), "main\n");
    commit(repo, "main");
    const base = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "work");
    // Not merged at all, and conflicting.
    const workspace = {
      repoPath: repo.dir,
      workdir: repo.dir,
      branch: "work",
      baseSha: start,
    };
    expect(await baseNotMerged(workspace, base, "HEAD")).toBeDefined();
  });
});
