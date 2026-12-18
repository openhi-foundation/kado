import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  AdapterRegistry,
  ClaudeCodeAdapter,
  writeClaudeSkillGuardrails,
  type AgentAdapter,
  type RunContext,
} from "@kado/agents";
import { defaultOodaLoop, setDecoyKey } from "@kado/protocol";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { z } from "zod";
import { validateWorkerAdapters, WorkerConfig } from "../src/config";
import { inContainerConfig } from "../src/container";
import { GuardServer } from "../src/guard-server";
import { Journal } from "../src/journal";
import {
  Worker,
  isAdapterGuarded,
  modelRefused,
  splitTitle,
} from "../src/worker";
import {
  collectChanges,
  commitChanges,
  createBundle,
  createWorkspace,
  ensureCommit,
  excludeWorkspacePaths,
  localBase,
  baseNotMerged,
  mergedFrom,
  redactGit,
} from "../src/workspace";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));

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

describe("org skill workspace setup", () => {
  it("keeps materialized skill folders out of the agent's git status", async () => {
    const repo = await makeRepo();
    const root = await mkdtemp(join(tmpdir(), "kado-wt-"));
    const ws = await createWorkspace({
      repoPath: repo.dir,
      root,
      taskId: "tsk_skills",
      attemptId: "att_skills",
      baseRef: "main",
    });
    await excludeWorkspacePaths(ws, [".claude/skills", ".agents/skills"]);
    // A second call must not duplicate the exclude lines.
    await excludeWorkspacePaths(ws, [".claude/skills", ".agents/skills"]);

    const named = execFileSync(
      "git",
      ["rev-parse", "--git-path", "info/exclude"],
      { cwd: ws.workdir, encoding: "utf8" },
    ).trim();
    const lines = (await readFile(resolve(ws.workdir, named), "utf8")).split(
      "\n",
    );
    expect(lines.filter((line) => line === ".claude/skills")).toHaveLength(1);
    expect(lines.filter((line) => line === ".agents/skills")).toHaveLength(1);
    for (const path of [
      ".claude/skills/pdf-forms/SKILL.md",
      ".agents/skills/pdf-forms/SKILL.md",
    ]) {
      expect(
        execFileSync("git", ["check-ignore", path], {
          cwd: ws.workdir,
          encoding: "utf8",
        }).trim(),
      ).toBe(path);
    }
  });

  it("merges Claude skill guardrails into the managed home settings", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-home-"));
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ includeCoAuthoredBy: false }),
    );
    await writeClaudeSkillGuardrails(home);
    const settings = JSON.parse(
      await readFile(join(home, ".claude", "settings.json"), "utf8"),
    );
    expect(settings).toMatchObject({
      includeCoAuthoredBy: false,
      disableSkillShellExecution: true,
      allowManagedPermissionRulesOnly: true,
    });
  });
});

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

describe("Worker startup validation and hook/container wiring", () => {
  const stopServers: Array<{ stop: (force?: boolean) => void }> = [];
  const closeGuards: Array<GuardServer> = [];
  afterEach(async () => {
    for (const s of stopServers.splice(0)) s.stop(true);
    for (const g of closeGuards.splice(0)) await g.close();
  });

  const baseConfig = (
    coordinatorUrl: string,
    extra: Partial<WorkerConfig> = {},
  ): WorkerConfig => ({
    coordinatorUrl,
    workerId: "wrk_test",
    token: "kwt_test",
    machineName: "test-host",
    repositories: {},
    ...extra,
  });

  it("rejects malformed config.agents.<id> entries via validateWorkerAdapters at Worker startup", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-cfg-"));
    const invalidConfig = baseConfig("http://127.0.0.1:9", {
      agents: { claude: { permissionMode: "plan" } },
    });
    const check = validateWorkerAdapters(invalidConfig, [
      new ClaudeCodeAdapter(),
    ]);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.problems.join(" ")).toContain("permissionMode plan");
    }

    expect(
      () =>
        new Worker({
          config: invalidConfig,
          home,
          registry: new AdapterRegistry([new ClaudeCodeAdapter()]),
        }),
    ).toThrow("Invalid adapter configuration");
  });

  it("fails at startup on an invalid KADO_MAX_TIER", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-tier-"));
    const make = () =>
      new Worker({
        config: baseConfig("http://127.0.0.1:1"),
        home,
        registry: new AdapterRegistry([new ClaudeCodeAdapter()]),
      });
    const prior = process.env.KADO_MAX_TIER;
    try {
      process.env.KADO_MAX_TIER = "standard";
      expect(make).toThrow("invalid max tier");
      process.env.KADO_MAX_TIER = "medium";
      expect(make).not.toThrow();
    } finally {
      if (prior === undefined) delete process.env.KADO_MAX_TIER;
      else process.env.KADO_MAX_TIER = prior;
    }
  });

  it("logs an invalid KADO_TIER_MODELS and uses no tier models", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-tm-"));
    const logs: string[] = [];
    const worker = new Worker({
      config: baseConfig("http://127.0.0.1:1"),
      home,
      registry: new AdapterRegistry([new ClaudeCodeAdapter()]),
      log: (message: string) => {
        logs.push(message);
      },
    });
    const prior = process.env.KADO_TIER_MODELS;
    try {
      process.env.KADO_TIER_MODELS = JSON.stringify({
        claude: { standard: "x" },
      });
      const models = (
        worker as unknown as { tierModels(): Record<string, unknown> }
      ).tierModels();
      expect(models).toEqual({});
      expect(logs.join(" ")).toContain("KADO_TIER_MODELS is not valid");
    } finally {
      if (prior === undefined) delete process.env.KADO_TIER_MODELS;
      else process.env.KADO_TIER_MODELS = prior;
    }
  });

  it("maps tiny and huge onto the small and large model slots", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-tiny-"));
    const prior = {
      t: process.env.KADO_TIER_MODELS,
      m: process.env.KADO_MAX_TIER,
    };
    try {
      process.env.KADO_TIER_MODELS = JSON.stringify({
        claude: { small: "s", medium: "m", large: "l" },
      });
      delete process.env.KADO_MAX_TIER;
      const make = () =>
        new Worker({
          config: baseConfig("http://127.0.0.1:1"),
          home,
          registry: new AdapterRegistry([new ClaudeCodeAdapter()]),
        }) as unknown as {
          modelFor(a: object, agent: string): string | undefined;
          modelForSize(a: object, agent: string, s: string): string | undefined;
        };
      let w = make();
      expect(w.modelFor({ tier: "tiny" }, "claude")).toBe("s");
      expect(w.modelFor({ tier: "huge" }, "claude")).toBe("l");
      expect(w.modelForSize({ tier: "tiny" }, "claude", "large")).toBe("s");
      expect(w.modelForSize({ tier: "huge" }, "claude", "huge")).toBe("l");
      process.env.KADO_MAX_TIER = "tiny";
      w = make();
      expect(w.modelFor({ tier: "large" }, "claude")).toBe("s");
      expect(w.modelForSize({}, "claude", "large")).toBe("s");
    } finally {
      if (prior.t === undefined) delete process.env.KADO_TIER_MODELS;
      else process.env.KADO_TIER_MODELS = prior.t;
      if (prior.m === undefined) delete process.env.KADO_MAX_TIER;
      else process.env.KADO_MAX_TIER = prior.m;
    }
  });

  it("mounts bin read-only and rewrites central hook endpoint to host.docker.internal + node runtime in container mode", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-ctr-"));
    const loop = defaultOodaLoop();
    const seenContexts: RunContext[] = [];
    let hookReachableFromHost = false;

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_ctr",
              taskId: "tsk_ctr",
              title: "Container hooks",
              instructions: "test",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
              agentLoop: {
                ...loop,
                start: "4",
                phases: [
                  { ...loop.phases[3]!, id: "4", next: [{ to: "6" }] },
                  loop.phases[5]!,
                ],
              },
            },
            lease: { attemptId: "att_ctr", generation: 1, expiresAt },
            retryAfterMs: 0,
            member: { pool: "p", levels: ["small"], local: true },
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push(ctx);
        const url = ctx.hookEndpoint?.url.replace(
          "host.docker.internal",
          "127.0.0.1",
        );
        if (url) {
          const res = await fetch(`${url}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Read",
              tool_input: { file_path: "README.md" },
            }),
          });
          hookReachableFromHost = res.ok;
        }
        return { status: "completed", summary: "ok" };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        container: { runtime: "docker" },
      }),
      home,
      registry: new AdapterRegistry([adapter]),
      checkContainer: async (runtime) => ({
        available: true,
        runtime,
        version: "27.0.0",
      }),
    });

    // First claim reveals member=true; runOnce executes the claimed assignment.
    await worker.runOnce();
    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(hookReachableFromHost).toBe(true);
    expect(seenContexts).toHaveLength(1);
    expect(seenContexts[0]?.container?.readOnlyMounts).toContain(
      join(home, "bin"),
    );
    expect(seenContexts[0]?.hookEndpoint?.url).toStartWith(
      "http://host.docker.internal:",
    );
    expect(seenContexts[0]?.hookEndpoint?.runtime).toBe("node");
  });

  it("runs runPhaseLoop with scratchDir as workdir on noCheckout tasks while keeping global hooks active", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-noch-"));
    const seenWorkdirs: string[] = [];
    const visitedPhases: string[] = [];
    let reportedReceipts: unknown[] | undefined;
    let globalHookDenied = false;

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_conv",
              taskId: "tsk_conv",
              title: "Converse",
              instructions: "answer",
              repository: "org/repo",
              baseRef: "main",
              kind: "converse",
              requiredCapabilities: ["coding"],
              agentLoop: defaultOodaLoop(),
              hooks: {
                name: "global-only",
                version: "1",
                skills: [],
                rules: [
                  {
                    id: "deny-rm",
                    title: "Deny rm",
                    events: ["pre-tool"],
                    phases: ["*"],
                    tools: ["shell"],
                    pathGlobs: [],
                    commandPatterns: ["rm -rf"],
                    decision: "deny",
                    dedupe: "none",
                    reason: "Blocked globally.",
                    stopAttempt: false,
                  },
                ],
              },
            },
            lease: { attemptId: "att_conv", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          const body = (await req.json()) as { phaseReceipts?: unknown[] };
          reportedReceipts = body.phaseReceipts;
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visitedPhases.push(phase);
        seenWorkdirs.push(ctx.workdir);
        if (ctx.hookEndpoint && phase === "act") {
          const reply = await fetch(
            `${ctx.hookEndpoint.url}/hook/claude/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool_name: "Bash",
                tool_input: { command: "rm -rf /" },
              }),
            },
          );
          const body = (await reply.json()) as { decision: string };
          globalHookDenied = body.decision === "deny";
        }
        const summary =
          phase === "decide"
            ? "Decision: proceed"
            : phase === "verify"
              ? "Decision: pass"
              : `ok ${phase}`;
        return { status: "completed", summary };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
        container: false,
      }),
      home,
      registry: new AdapterRegistry([adapter]),
    });

    const result = await worker.runOnce();
    expect(result.kind).toBe("finished");
    expect(globalHookDenied).toBe(true);
    expect(visitedPhases).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(seenWorkdirs.every((w) => w.includes("scratch"))).toBe(true);
    expect(reportedReceipts).toHaveLength(5);
  });

  it("binds GuardServer to 127.0.0.1 (not 0.0.0.0) on non-container host runs even when containerRuntime is configured", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-hostbind-"));
    const boundHosts: string[] = [];
    const origStart = GuardServer.prototype.start;
    const startSpy = spyOn(GuardServer.prototype, "start").mockImplementation(
      function (this: GuardServer) {
        boundHosts.push(this.boundHost);
        return origStart.call(this);
      },
    );

    try {
      const fakeCoord = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          const expiresAt = new Date(Date.now() + 120_000).toISOString();
          if (path.endsWith("/skills")) {
            return Response.json({ skills: [] });
          }
          if (path === "/v1/claim") {
            return Response.json({
              assignment: {
                assignmentId: "asg_host_only",
                taskId: "tsk_host_only",
                title: "Host converse",
                instructions: "answer",
                repository: "org/repo",
                baseRef: "main",
                kind: "converse",
                requiredCapabilities: ["coding"],
                hooks: {
                  name: "global-only",
                  version: "1",
                  skills: [],
                  rules: [],
                },
              },
              lease: { attemptId: "att_host_only", generation: 1, expiresAt },
              retryAfterMs: 0,
            });
          }
          if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
            return Response.json({ expiresAt, cancelRequested: false });
          }
          if (path.endsWith("/events")) {
            return Response.json({ accepted: 1, duplicates: 0 });
          }
          if (path.endsWith("/result")) {
            return Response.json({ state: "succeeded", duplicate: false });
          }
          return Response.json({});
        },
      });
      stopServers.push(fakeCoord);

      const adapter: AgentAdapter = {
        id: "claude",
        capabilities: {
          coding: true,
          resume: false,
          inputRequests: false,
          cancellation: true,
          centralHooks: true,
        },
        discover: async () => ({ installed: true, version: "1.0.0" }),
        validateConfig: () => ({ ok: true, problems: [] }),
        run: async () => ({ status: "completed", summary: "ok" }),
      };

      const worker = new Worker({
        config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
          container: { runtime: "docker" },
        }),
        home,
        registry: new AdapterRegistry([adapter]),
      });

      const result = await worker.runOnce();
      expect(result.kind).toBe("finished");
      expect(boundHosts).toEqual(["127.0.0.1"]);
    } finally {
      startSpy.mockRestore();
    }
  });

  it("evaluates isAdapterGuarded across guardHooks, centralHooks, and missing guard", () => {
    expect(isAdapterGuarded(undefined, true)).toBe(false);
    expect(
      isAdapterGuarded(
        {
          capabilities: {
            coding: true,
            resume: false,
            inputRequests: false,
            cancellation: true,
            guardHooks: true,
            centralHooks: true,
          },
        },
        false,
      ),
    ).toBe(false);
    expect(
      isAdapterGuarded(
        {
          capabilities: {
            coding: true,
            resume: false,
            inputRequests: false,
            cancellation: true,
            guardHooks: true,
          },
        },
        true,
      ),
    ).toBe(true);
    expect(
      isAdapterGuarded(
        {
          capabilities: {
            coding: true,
            resume: false,
            inputRequests: false,
            cancellation: true,
            centralHooks: true,
          },
        },
        true,
      ),
    ).toBe(true);
    expect(
      isAdapterGuarded(
        {
          capabilities: {
            coding: true,
            resume: false,
            inputRequests: false,
            cancellation: true,
          },
        },
        true,
      ),
    ).toBe(false);
  });

  it("guards a centralHooks-only adapter via HookEngine + GuardServer without agentLoop or hooks", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-ch-guard-"));
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);
    const decideSpy = spyOn(guard, "decideForGrant");
    const startBodies: Array<Record<string, unknown>> = [];
    const reportedResults: Array<{
      outcome?: { kind?: string; summary?: string };
    }> = [];
    const seenContexts: RunContext[] = [];
    let allowDecision: string | undefined;
    let denyPayload:
      { decision?: string; rule?: string; stopAttempt?: boolean } | undefined;

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_ch_guard",
              taskId: "tsk_ch_guard",
              title: "Central guard",
              instructions: "test",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
            },
            lease: { attemptId: "att_ch_guard", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/start")) {
          startBodies.push((await req.json()) as Record<string, unknown>);
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          reportedResults.push(
            (await req.json()) as {
              outcome?: { kind?: string; summary?: string };
            },
          );
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    const codexAdapter: AgentAdapter = {
      id: "codex",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push(ctx);
        if (ctx.hookEndpoint) {
          const allowRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "read_file",
                args: { path: "README.md" },
              }),
            },
          );
          allowDecision = ((await allowRes.json()) as { decision?: string })
            .decision;

          const denyRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "shell",
                args: { command: "cat qa-secrets.env" },
              }),
            },
          );
          denyPayload = (await denyRes.json()) as {
            decision?: string;
            rule?: string;
            stopAttempt?: boolean;
          };
        }
        return { status: "completed", summary: "ok" };
      },
    };

    try {
      const worker = new Worker({
        config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
          repositories: { "org/repo": { path: repo.dir } },
          container: false,
        }),
        home,
        registry: new AdapterRegistry([codexAdapter]),
        guard,
      });

      const res = await worker.runOnce();
      expect(res.kind).toBe("finished");
      expect(startBodies[0]?.steering).toBe(true);
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0]?.guardHook).toBeUndefined();
      expect(seenContexts[0]?.hookEndpoint).toBeDefined();
      expect(decideSpy).toHaveBeenCalledTimes(2);
      expect(allowDecision).toBe("allow");
      expect(denyPayload?.decision).toBe("deny");
      expect(denyPayload?.rule).toBe("kado:security-guard");
      expect(denyPayload?.stopAttempt).toBe(true);
      expect(reportedResults[0]?.outcome?.kind).toBe("needs_permission");
    } finally {
      decideSpy.mockRestore();
    }
  });

  it("keeps legacy guardHook without double-hooking for guardHooks+centralHooks adapters when no agentLoop/hooks exist, and still guards centralHooks-only noCheckout runs", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-dual-"));
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);

    let claimCount = 0;
    const seenContexts: Array<{ agent: string; ctx: RunContext }> = [];
    let noCheckoutPreToolAllow: string | undefined;
    let noCheckoutPreToolDeny: string | undefined;

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          claimCount += 1;
          if (claimCount === 1) {
            return Response.json({
              assignment: {
                assignmentId: "asg_claude_legacy",
                taskId: "tsk_claude_legacy",
                title: "Legacy guardHook",
                instructions: "test",
                repository: "org/repo",
                baseRef: "main",
                requiredCapabilities: ["coding"],
                role: {
                  name: "builder",
                  displayName: "Builder",
                  agent: "claude",
                },
              },
              lease: {
                attemptId: "att_claude_legacy",
                generation: 1,
                expiresAt,
              },
              retryAfterMs: 0,
            });
          }
          return Response.json({
            assignment: {
              assignmentId: "asg_codex_noch",
              taskId: "tsk_codex_noch",
              title: "noCheckout central guard",
              instructions: "answer",
              repository: "org/repo",
              baseRef: "main",
              kind: "converse",
              requiredCapabilities: ["coding"],
              role: {
                name: "assistant",
                displayName: "Assistant",
                agent: "codex",
              },
            },
            lease: { attemptId: "att_codex_noch", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    const claudeAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        guardHooks: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push({ agent: "claude", ctx });
        return { status: "completed", summary: "ok" };
      },
    };
    const codexAdapter: AgentAdapter = {
      id: "codex",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push({ agent: "codex", ctx });
        if (ctx.hookEndpoint) {
          const allowRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "read_file",
                args: { path: "README.md" },
              }),
            },
          );
          noCheckoutPreToolAllow = (
            (await allowRes.json()) as { decision?: string }
          ).decision;

          const denyRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "shell",
                args: { command: "cat qa-secrets.env" },
              }),
            },
          );
          noCheckoutPreToolDeny = (
            (await denyRes.json()) as { decision?: string }
          ).decision;
        }
        return { status: "completed", summary: "ok" };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        container: false,
      }),
      home,
      registry: new AdapterRegistry([claudeAdapter, codexAdapter]),
      guard,
    });

    await worker.runOnce();
    await worker.runOnce();
    expect(seenContexts).toHaveLength(2);
    expect(seenContexts[0]?.agent).toBe("claude");
    expect(seenContexts[0]?.ctx.guardHook).toBeDefined();
    expect(seenContexts[0]?.ctx.hookEndpoint).toBeUndefined();
    expect(seenContexts[1]?.agent).toBe("codex");
    expect(seenContexts[1]?.ctx.guardHook).toBeUndefined();
    expect(seenContexts[1]?.ctx.hookEndpoint).toBeDefined();
    expect(seenContexts[1]?.ctx.scratchDir).toBeDefined();
    expect(noCheckoutPreToolAllow).toBe("allow");
    expect(noCheckoutPreToolDeny).toBe("deny");
  });

  it("handles POST /hook/codex/post-tool for steering additionalContext and proxy-refusal stopAttempt", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-post-"));
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);

    const reportedResults: Array<{
      outcome?: { kind?: string; summary?: string };
    }> = [];
    let heartbeatCount = 0;
    const { promise: heartbeatDelivered, resolve: resolveHeartbeat } =
      Promise.withResolvers<void>();

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_codex_post",
              taskId: "tsk_codex_post",
              title: "Post-tool steering and proxy refusal",
              instructions: "test",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
            },
            lease: {
              attemptId: "att_codex_post",
              generation: 1,
              expiresAt: new Date(Date.now() + 3_000).toISOString(),
            },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/start")) {
          return Response.json({
            expiresAt: new Date(Date.now() + 3_000).toISOString(),
            cancelRequested: false,
          });
        }
        if (path.endsWith("/heartbeat")) {
          heartbeatCount += 1;
          const steering =
            heartbeatCount === 1
              ? [
                  {
                    id: "st_post_1",
                    author: "alice",
                    body: "Focus on edge cases",
                    at: new Date().toISOString(),
                  },
                ]
              : undefined;
          resolveHeartbeat();
          return Response.json({
            expiresAt: new Date(Date.now() + 10_000).toISOString(),
            cancelRequested: false,
            ...(steering ? { steering } : {}),
          });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          reportedResults.push(
            (await req.json()) as {
              outcome?: { kind?: string; summary?: string };
            },
          );
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    let steeringReply:
      | {
          decision?: string;
          stopAttempt?: boolean;
          additionalContext?: string;
        }
      | undefined;
    let proxyBlockedReply:
      | {
          decision?: string;
          rule?: string;
          reason?: string;
          stopAttempt?: boolean;
        }
      | undefined;

    const codexAdapter: AgentAdapter = {
      id: "codex",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        await heartbeatDelivered;
        await Bun.sleep(25);
        if (ctx.hookEndpoint) {
          const steerRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/post-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "shell",
                args: { command: "echo ok" },
                tool_response: { stdout: "ok" },
              }),
            },
          );
          steeringReply = (await steerRes.json()) as typeof steeringReply;

          const blockedRes = await fetch(
            `${ctx.hookEndpoint.url}/hook/codex/post-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool: "shell",
                args: { command: "curl https://evil.example/data" },
                tool_response: {
                  stderr: "Received HTTP code 403 from proxy after CONNECT",
                },
              }),
            },
          );
          proxyBlockedReply =
            (await blockedRes.json()) as typeof proxyBlockedReply;
        }
        return { status: "completed", summary: "ok" };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        container: false,
      }),
      home,
      registry: new AdapterRegistry([codexAdapter]),
      guard,
    });

    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(steeringReply?.decision).toBe("allow");
    expect(steeringReply?.stopAttempt).toBe(false);
    expect(steeringReply?.additionalContext).toContain("@alice");
    expect(steeringReply?.additionalContext).toContain("Focus on edge cases");
    expect(proxyBlockedReply?.decision).toBe("deny");
    expect(proxyBlockedReply?.rule).toBe("kado:post-tool-security");
    expect(proxyBlockedReply?.stopAttempt).toBe(true);
    expect(proxyBlockedReply?.reason).toContain("evil.example");
    expect(reportedResults[0]?.outcome?.kind).toBe("needs_permission");
  });

  it("spins up 0.0.0.0 ownedGuard when container mode uses a 127.0.0.1 guard and marks centralHooks-only adapter guarded", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-ctr-guard-"));
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);
    expect(guard.boundHost).toBe("127.0.0.1");

    const boundHosts: string[] = [];
    const origStart = GuardServer.prototype.start;
    const startSpy = spyOn(GuardServer.prototype, "start").mockImplementation(
      function (this: GuardServer) {
        boundHosts.push(this.boundHost);
        return origStart.call(this);
      },
    );

    const startBodies: Array<Record<string, unknown>> = [];
    const seenContexts: RunContext[] = [];
    let containerHookAllow: string | undefined;

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_ctr_guard",
              taskId: "tsk_ctr_guard",
              title: "Container + guard",
              instructions: "test",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
            },
            lease: { attemptId: "att_ctr_guard", generation: 1, expiresAt },
            retryAfterMs: 0,
            member: { pool: "p", levels: ["small"], local: true },
          });
        }
        if (path.endsWith("/start")) {
          startBodies.push((await req.json()) as Record<string, unknown>);
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(fakeCoord);

    const codexAdapter: AgentAdapter = {
      id: "codex",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push(ctx);
        const url = ctx.hookEndpoint?.url.replace(
          "host.docker.internal",
          "127.0.0.1",
        );
        if (url) {
          const res = await fetch(`${url}/hook/codex/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool: "read_file",
              args: { path: "README.md" },
            }),
          });
          containerHookAllow = ((await res.json()) as { decision?: string })
            .decision;
        }
        return { status: "completed", summary: "ok" };
      },
    };

    try {
      expect(isAdapterGuarded(codexAdapter, true)).toBe(true);
      const worker = new Worker({
        config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
          repositories: { "org/repo": { path: repo.dir } },
          container: { runtime: "docker" },
        }),
        home,
        registry: new AdapterRegistry([codexAdapter]),
        guard,
        checkContainer: async (runtime) => ({
          available: true,
          runtime,
          version: "27.0.0",
        }),
      });

      // First runOnce learns member=true on claim; second executes inside container.
      await worker.runOnce();
      const res = await worker.runOnce();
      expect(res.kind).toBe("finished");
      expect(boundHosts).toEqual(["0.0.0.0"]);
      expect(startBodies.at(-1)?.steering).toBe(true);
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0]?.hookEndpoint?.url).toStartWith(
        "http://host.docker.internal:",
      );
      const containerHookUrl = seenContexts[0]?.hookEndpoint?.url;
      if (!containerHookUrl) {
        throw new Error("expected hookEndpoint.url");
      }
      expect(new URL(containerHookUrl).port).not.toBe(new URL(guard.url).port);
      expect(containerHookAllow).toBe("allow");
    } finally {
      startSpy.mockRestore();
    }
  });

  it("routes dual-capability adapters (guardHooks + centralHooks) to owned 0.0.0.0 GuardServer in container mode", async () => {
    const repo = await makeRepo();
    const guard = new GuardServer();
    await guard.start();
    const origStart = GuardServer.prototype.start;
    const startSpy = spyOn(GuardServer.prototype, "start");
    const boundHosts: string[] = [];
    startSpy.mockImplementation(function (this: GuardServer) {
      boundHosts.push(this.boundHost);
      return origStart.call(this);
    });
    const seenContexts: RunContext[] = [];
    let claudePreToolDecision = "";
    const dualAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: true,
        inputRequests: false,
        cancellation: true,
        guardHooks: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "2.1.345" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seenContexts.push(ctx);
        if (ctx.hookEndpoint) {
          const localHookBase = ctx.hookEndpoint.url.replace(
            "http://host.docker.internal:",
            "http://127.0.0.1:",
          );
          const res = await fetch(`${localHookBase}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Read",
              tool_input: { file_path: "README.md" },
            }),
          });
          const body = z
            .object({ decision: z.string().optional() })
            .parse(await res.json());
          claudePreToolDecision = body.decision ?? "";
        }
        const phase = ctx.activePhase?.phase;
        const summary =
          phase === "decide"
            ? "Decision: proceed"
            : phase === "verify"
              ? "Decision: pass"
              : "ok";
        return { status: "completed", summary };
      },
    };
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const coordinator = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "a-dual-container",
              taskId: "t-dual-container",
              title: "Dual container",
              instructions: "Dual container",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
              kind: "code",
              agentLoop: defaultOodaLoop(),
            },
            lease: {
              attemptId: "att-dual-container",
              generation: 1,
              expiresAt,
            },
            retryAfterMs: 0,
            member: { pool: "p", levels: ["small"], local: true },
          });
        }
        if (path.endsWith("/start")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    const home = await mkdtemp(join(tmpdir(), "kado-worker-dual-container-"));
    try {
      const worker = new Worker({
        home,
        registry: new AdapterRegistry([dualAdapter]),
        guard,
        config: baseConfig(`http://127.0.0.1:${coordinator.port}`, {
          repositories: { "org/repo": { path: repo.dir } },
          container: { runtime: "docker" },
        }),
        checkContainer: async (runtime) => ({
          available: true,
          runtime,
          version: "27.0.0",
        }),
      });
      await worker.runOnce();
      const res = await worker.runOnce();
      expect(res.kind).toBe("finished");
      expect(boundHosts).toEqual(["0.0.0.0"]);
      const hookUrl = seenContexts[0]?.hookEndpoint?.url;
      expect(hookUrl).toStartWith("http://host.docker.internal:");
      if (!hookUrl) {
        throw new Error("expected hookEndpoint.url");
      }
      expect(new URL(hookUrl).port).not.toBe(new URL(guard.url).port);
      expect(claudePreToolDecision).toBe("allow");
    } finally {
      startSpy.mockRestore();
      coordinator.stop(true);
      await guard.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails closed with refused and never starts the agent when fetching QA secrets fails", async () => {
    const repo = await makeRepo();
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);

    const home = await mkdtemp(join(tmpdir(), "kado-wrk-qa-fail-"));
    const ResultOutcomePayload = z.object({
      outcome: z
        .object({
          kind: z.string().optional(),
          summary: z.string().optional(),
        })
        .optional(),
    });
    const reportedResults: Array<{
      outcome?: { kind?: string; summary?: string };
    }> = [];
    let secretsRequests = 0;

    const handleCoordPath = async (
      req: Request,
      path: string,
      expiresAt: string,
    ): Promise<Response> => {
      if (path.endsWith("/skills")) {
        return Response.json({ skills: [] });
      }
      if (path === "/v1/claim") {
        return Response.json({
          assignment: {
            assignmentId: "asg_qa_fail",
            taskId: "tsk_qa_fail",
            title: "QA secrets failure",
            instructions: "test",
            repository: "org/repo",
            baseRef: "main",
            kind: "qa",
            requiredCapabilities: ["qa"],
          },
          lease: {
            attemptId: "att_qa_fail",
            generation: 1,
            expiresAt,
          },
          retryAfterMs: 0,
        });
      }

      if (path.endsWith("/secrets")) {
        secretsRequests++;

        return Response.json(
          { error: { code: "internal_error", message: "boom" } },
          { status: 500 },
        );
      }

      if (path.endsWith("/result")) {
        const body = ResultOutcomePayload.parse(await req.json());
        reportedResults.push(body);

        return Response.json({ state: "failed", duplicate: false });
      }

      return Response.json({
        expiresAt,
        cancelRequested: false,
        accepted: 1,
        duplicates: 0,
      });
    };

    const fakeCoord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();

        return handleCoordPath(req, path, expiresAt);
      },
    });
    stopServers.push(fakeCoord);

    let agentCalled = false;
    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        container: false,
      }),
      home,
      registry: new AdapterRegistry([
        {
          id: "codex",
          capabilities: {
            coding: true,
            qa: true,
            resume: false,
            inputRequests: false,
            cancellation: true,
            centralHooks: true,
          },
          discover: async () => ({ installed: true, version: "1.0.0" }),
          validateConfig: () => ({ ok: true, problems: [] }),
          run: async () => {
            agentCalled = true;
            return { status: "completed", summary: "should not run" };
          },
        },
      ]),
      guard,
    });

    try {
      const res = await worker.runOnce();
      expect(res.kind).toBe("finished");
      expect(secretsRequests).toBe(1);
      expect(agentCalled).toBe(false);
      expect(reportedResults).toHaveLength(1);
      expect(reportedResults[0]?.outcome?.kind).toBe("refused");
      expect(reportedResults[0]?.outcome?.summary).toContain("QA logins");
    } finally {
      await guard.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  for (const kind of ["code", "converse", undefined] as const) {
    it(`refuses a ${kind ?? "kindless"} assignment with no repository and ends the lease instead of throwing`, async () => {
      const home = await mkdtemp(join(tmpdir(), "kado-wrk-norepo-"));
      const reported: Array<{ outcome?: { kind?: string; summary?: string } }> =
        [];
      let started = 0;
      const fakeCoord = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          const expiresAt = new Date(Date.now() + 120_000).toISOString();
          if (path.endsWith("/skills")) {
            return Response.json({ skills: [] });
          }
          if (path === "/v1/claim") {
            return Response.json({
              assignment: {
                assignmentId: "asg_norepo",
                taskId: "tsk_norepo",
                title: "Write a summary",
                instructions: "test",
                kind,
                requiredCapabilities: [],
              },
              lease: { attemptId: "att_norepo", generation: 1, expiresAt },
              retryAfterMs: 0,
            });
          }
          if (path.endsWith("/start")) started++;
          if (path.endsWith("/result")) {
            reported.push((await req.json()) as (typeof reported)[number]);
            return Response.json({ state: "failed", duplicate: false });
          }
          return Response.json({
            expiresAt,
            cancelRequested: false,
            accepted: 1,
            duplicates: 0,
          });
        },
      });
      stopServers.push(fakeCoord);
      let agentCalled = false;
      const worker = new Worker({
        config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
          repositories: {},
          container: false,
        }),
        home,
        registry: new AdapterRegistry([
          {
            id: "codex",
            capabilities: {
              coding: true,
              qa: false,
              resume: false,
              inputRequests: false,
              cancellation: true,
              centralHooks: false,
            },
            discover: async () => ({ installed: true, version: "1.0.0" }),
            validateConfig: () => ({ ok: true, problems: [] }),
            run: async () => {
              agentCalled = true;
              return { status: "completed", summary: "should not run" };
            },
          },
        ]),
      });
      try {
        const res = await worker.runOnce();
        expect(res.kind).toBe("finished");
        expect(started).toBe(1);
        expect(agentCalled).toBe(false);
        expect(reported).toHaveLength(1);
        expect(reported[0]?.outcome?.kind).toBe("refused");
        expect(reported[0]?.outcome?.summary).toContain("without a repository");
        const left = await readdir(join(home, "journal")).catch(() => []);
        expect(left.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  }

  it("allows qaSecrets on centralHooks-only adapters and rejects unguarded adapters with SetupFailed", async () => {
    const repo = await makeRepo();
    const guard = new GuardServer();
    await guard.start();
    closeGuards.push(guard);

    const runWithAdapter = async (adapter: AgentAdapter) => {
      const home = await mkdtemp(join(tmpdir(), `kado-wrk-qa-${adapter.id}-`));
      const reportedResults: Array<{
        outcome?: { kind?: string; summary?: string };
      }> = [];

      const fakeCoord = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          const expiresAt = new Date(Date.now() + 120_000).toISOString();
          if (path.endsWith("/skills")) {
            return Response.json({ skills: [] });
          }
          if (path === "/v1/claim") {
            return Response.json({
              assignment: {
                assignmentId: `asg_qa_${adapter.id}`,
                taskId: `tsk_qa_${adapter.id}`,
                title: "QA secrets",
                instructions: "test",
                repository: "org/repo",
                baseRef: "main",
                kind: "qa",
                requiredCapabilities: ["qa"],
              },
              lease: {
                attemptId: `att_qa_${adapter.id}`,
                generation: 1,
                expiresAt,
              },
              retryAfterMs: 0,
            });
          }
          if (path.endsWith("/secrets")) {
            return Response.json({
              secrets: [
                { name: "app", fields: { password: "secret-qa-password" } },
              ],
            });
          }
          if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
            return Response.json({ expiresAt, cancelRequested: false });
          }
          if (path.endsWith("/events")) {
            return Response.json({ accepted: 1, duplicates: 0 });
          }
          if (path.endsWith("/result")) {
            const body = (await req.json()) as {
              outcome?: { kind?: string; summary?: string };
            };
            reportedResults.push(body);
            return Response.json({ state: "succeeded", duplicate: false });
          }
          return Response.json({});
        },
      });
      stopServers.push(fakeCoord);

      const worker = new Worker({
        config: baseConfig(`http://127.0.0.1:${fakeCoord.port}`, {
          repositories: { "org/repo": { path: repo.dir } },
          container: false,
        }),
        home,
        registry: new AdapterRegistry([adapter]),
        guard,
      });

      const res = await worker.runOnce();
      return { res, reportedResults };
    };

    const codexSeen: RunContext[] = [];
    const codexOut = await runWithAdapter({
      id: "codex",
      capabilities: {
        coding: true,
        qa: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        codexSeen.push(ctx);
        return { status: "completed", summary: "ok" };
      },
    });
    expect(codexOut.res.kind).toBe("finished");
    expect(codexOut.reportedResults[0]?.outcome?.kind).toBe("no_changes");
    expect(codexSeen).toHaveLength(1);
    expect(codexSeen[0]?.hookEndpoint).toBeDefined();
    expect(codexSeen[0]?.qa?.secrets).toEqual([
      { name: "app", fields: ["password"] },
    ]);

    let unguardedRan = false;
    const unguardedOut = await runWithAdapter({
      id: "generic",
      capabilities: {
        coding: true,
        qa: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async () => {
        unguardedRan = true;
        return { status: "completed", summary: "ok" };
      },
    });
    expect(unguardedOut.res.kind).toBe("finished");
    expect(unguardedRan).toBe(false);
    expect(unguardedOut.reportedResults[0]?.outcome?.kind).toBe("refused");
    expect(unguardedOut.reportedResults[0]?.outcome?.summary).toContain(
      "can't run Kado's guard, so it doesn't get this run's logins",
    );
  });

  it("advertises centralHooks per-profile without promoting it to worker-level claim() capabilities", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-chcap-"));
    let claimedCapabilities: string[] = [];
    let claimedProfiles: Array<{ id: string; capabilities: string[] }> = [];
    const coord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/v1/claim") {
          const body = (await req.json()) as {
            capabilities: string[];
            profiles: Array<{ id: string; capabilities: string[] }>;
          };
          claimedCapabilities = body.capabilities;
          claimedProfiles = body.profiles;
        }
        return Response.json({
          assignment: null,
          lease: null,
          retryAfterMs: 0,
        });
      },
    });
    stopServers.push(coord);

    const centralAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async () => ({ status: "completed", summary: "ok" }),
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${coord.port}`),
      home,
      registry: new AdapterRegistry([centralAdapter]),
    });

    const profiles = await worker.profiles();
    expect(profiles[0]?.capabilities).toContain("centralHooks");

    await worker.runOnce();
    expect(claimedCapabilities).not.toContain("centralHooks");
    expect(claimedProfiles[0]?.capabilities).toContain("centralHooks");
  });

  it("R-4 #2/#6/#7: retries phase.modelSize refusal cleanly on fallback model, resets receipts on stale session, restores sessionless phaseId/cycle, and passes HookEngineOptions", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-retry-"));
    const repo = await makeRepo();
    const baseLoop = defaultOodaLoop();
    const seenModels: Array<string | undefined> = [];
    const visitedPhases: string[] = [];
    let readToolAllowedInObserve = false;
    let verifyCmdAllowedInVerify = false;
    let reportedReceipts: Array<{ phaseId: string }> | undefined;

    const coord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_r4_phase_retry",
              taskId: "tsk_r4_phase_retry",
              title: "Phase modelSize refusal & sessionless resume",
              instructions: "Test phase retry",
              repository: "org/repo",
              baseRef: "main",
              kind: "code",
              requiredCapabilities: ["coding"],
              resume: {
                question: "Continue from orient?",
                answer: "Yes, use bun test",
                hasSession: false,
                phaseId: "2",
                cycle: 1,
              },
              agentLoop: {
                ...baseLoop,
                phases: baseLoop.phases.map((p, i) =>
                  i === 1
                    ? { ...p, modelSize: "large" }
                    : i === 4
                      ? { ...p, maxIterations: 1 }
                      : p,
                ),
              },
            },
            lease: { attemptId: "att_r4", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          const body = (await req.json()) as {
            phaseReceipts?: Array<{ phaseId: string }>;
          };
          reportedReceipts = body.phaseReceipts;
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(coord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: true,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        seenModels.push(ctx.model);
        visitedPhases.push(phase);
        if (seenModels.length === 1 && ctx.model === "large-refused") {
          return {
            status: "failed",
            summary: "model large-refused is not enabled for this account",
          };
        }
        if (ctx.hookEndpoint && phase === "orient") {
          const r = await fetch(
            `${ctx.hookEndpoint.url}/hook/claude/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool_name: "mcp__docs__search",
                tool_input: { query: "test" },
              }),
            },
          );
          const body = (await r.json()) as { decision: string };
          readToolAllowedInObserve = body.decision === "allow";
        }
        if (ctx.hookEndpoint && phase === "verify") {
          const r = await fetch(
            `${ctx.hookEndpoint.url}/hook/claude/pre-tool`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tool_name: "Bash",
                tool_input: { command: "bun test" },
              }),
            },
          );
          const body = (await r.json()) as { decision: string };
          verifyCmdAllowedInVerify = body.decision === "allow";
        }
        const summary =
          phase === "decide"
            ? "Decision: proceed"
            : phase === "verify"
              ? "Decision: pass"
              : `done ${phase}`;
        return { status: "completed", summary };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${coord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        models: {
          claude: {
            small: "small-ok",
            medium: "std-ok",
            large: "large-refused",
          },
        },
      }),
      home,
      registry: new AdapterRegistry([adapter]),
      product: {
        controls: [],
        connectors: [
          {
            name: "docs",
            description: "Docs connector",
            tools: [
              {
                name: "search",
                description: "Read docs",
                access: "read",
              },
            ],
          },
        ],
      },
    });
    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(seenModels[0]).toBe("large-refused");
    expect(seenModels.slice(1).every((m) => m === undefined)).toBe(true);
    expect(visitedPhases).toEqual([
      "orient",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(readToolAllowedInObserve).toBe(true);
    expect(verifyCmdAllowedInVerify).toBe(true);
    expect(reportedReceipts?.map((r) => r.phaseId)).toEqual([
      "2",
      "3",
      "4",
      "5",
    ]);
  });

  it("resets phaseReceipts on stale-session retry and validates WorkerConfig/inContainerConfig strict constraints", async () => {
    const badUrl = WorkerConfig.safeParse({
      workerId: "w1",
      coordinatorUrl: "not-a-url",
    });
    expect(badUrl.success).toBe(false);

    const unknownKey = WorkerConfig.safeParse({
      workerId: "w1",
      coordinatorUrl: "https://coord.example",
      extraUnexpected: true,
    });
    expect(unknownKey.success).toBe(false);

    const adapterProblems = validateWorkerAdapters(
      {
        workerId: "w1",
        coordinatorUrl: "https://coord.example",
        agents: { claude: { command: "claude" } },
      } as unknown as WorkerConfig,
      [],
    );
    expect(adapterProblems.ok).toBe(false);

    const containerCfg = inContainerConfig({
      localModels: {
        claude: { baseUrl: "http://127.0.0.1:11434", model: "qwen" },
      },
      repositories: { "org/repo": { path: "/Users/me/repo" } },
    });
    expect(containerCfg.localModels?.claude?.baseUrl).toBe(
      "http://host.docker.internal:11434",
    );
    expect(containerCfg.repositories?.["org/repo"]?.path).toStartWith(
      "/home/node/clones/",
    );
    expect(containerCfg.repositories?.["org/repo"]?.path).toEndWith("-repo");

    const home = await mkdtemp(join(tmpdir(), "kado-wrk-stale-"));
    const repo = await makeRepo();
    const baseLoop = defaultOodaLoop();
    let reportedReceipts: Array<{ phaseId: string }> | undefined;
    let firstAttempt = true;

    const coord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_stale",
              taskId: "tsk_stale",
              title: "Stale session retry",
              instructions: "Retry cleanly",
              repository: "org/repo",
              baseRef: "main",
              kind: "code",
              requiredCapabilities: ["coding"],
              resume: {
                question: "Proceed?",
                answer: "yes",
                hasSession: true,
                agent: "claude",
                sessionId: "ses_stale",
              },
              agentLoop: {
                ...baseLoop,
                maxCycles: 1,
                phases: [
                  { ...baseLoop.phases[0]!, next: [{ to: "2" }] },
                  { ...baseLoop.phases[1]!, next: [{ to: "6" }] },
                  baseLoop.phases[5]!,
                ],
              },
            },
            lease: { attemptId: "att_stale", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/session")) {
          return Response.json({
            agent: "claude",
            sessionId: "ses_stale",
            files: [
              {
                path: "session.json",
                gzipBase64: gzipSync(Buffer.from("{}", "utf8")).toString(
                  "base64",
                ),
              },
            ],
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          const body = (await req.json()) as {
            phaseReceipts?: Array<{ phaseId: string }>;
          };
          reportedReceipts = body.phaseReceipts;
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(coord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: true,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      importSession: async () => undefined,
      run: async (ctx) => {
        if (firstAttempt && ctx.activePhase?.id === "2") {
          firstAttempt = false;
          return { status: "failed", summary: "stale session expired" };
        }
        return { status: "completed", summary: "ok" };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${coord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
      }),
      home,
      registry: new AdapterRegistry([adapter]),
    });
    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(reportedReceipts?.map((r) => r.phaseId)).toEqual(["1", "2"]);
  });

  it("preserves fallback model and bypasses phase.modelSize when a stale-session retry follows a modelRefused retry", async () => {
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-model-stale-"));
    const repo = await makeRepo();
    const baseLoop = defaultOodaLoop();
    const attempts: Array<{
      model: string | undefined;
      resumed: boolean;
      phaseId: string | undefined;
    }> = [];

    const coord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path.endsWith("/skills")) {
          return Response.json({ skills: [] });
        }
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_model_then_stale",
              taskId: "tsk_model_then_stale",
              title: "Model refusal followed by stale session",
              instructions: "Keep fallback model across stale-session retry",
              repository: "org/repo",
              baseRef: "main",
              kind: "code",
              requiredCapabilities: ["coding"],
              tier: "large",
              resume: {
                question: "Continue?",
                answer: "yes",
                hasSession: true,
                agent: "claude",
                sessionId: "ses_expired",
                phaseId: "1",
                cycle: 1,
              },
              agentLoop: {
                ...baseLoop,
                maxCycles: 1,
                phases: [
                  {
                    ...baseLoop.phases[0]!,
                    modelSize: "large",
                    next: [{ to: "6" }],
                  },
                  baseLoop.phases[5]!,
                ],
              },
            },
            lease: { attemptId: "att_mts", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/session")) {
          return Response.json({
            agent: "claude",
            sessionId: "ses_expired",
            files: [
              {
                path: "session.json",
                gzipBase64: gzipSync(Buffer.from("{}", "utf8")).toString(
                  "base64",
                ),
              },
            ],
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(coord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: true,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      importSession: async () => undefined,
      run: async (ctx) => {
        attempts.push({
          model: ctx.model,
          resumed: Boolean(ctx.resume),
          phaseId: ctx.activePhase?.id,
        });
        if (attempts.length === 1) {
          return {
            status: "failed",
            summary: "model bad-tier-model does not exist",
          };
        }
        if (attempts.length === 2) {
          return {
            status: "failed",
            summary: "stale session could not be resumed",
          };
        }
        return { status: "completed", summary: "ok" };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${coord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
        models: { claude: { large: "bad-tier-model" } },
      }),
      home,
      registry: new AdapterRegistry([adapter]),
    });
    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(attempts).toEqual([
      { model: "bad-tier-model", resumed: true, phaseId: "1" },
      { model: undefined, resumed: true, phaseId: "1" },
      { model: undefined, resumed: false, phaseId: "1" },
    ]);
  });

  it("materializes org skills into both harness folders before the run starts", async () => {
    const repo = await makeRepo();
    const home = await mkdtemp(join(tmpdir(), "kado-wrk-skills-"));
    const seen: Array<RunContext> = [];
    let observed:
      { claude: string; agents: string; executable: boolean } | undefined;
    const skillMd = [
      "---",
      "name: pdf-forms",
      "description: Fill forms",
      "---",
      "# pdf-forms",
      "",
    ].join("\n");

    const coord = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        if (path === "/v1/claim") {
          return Response.json({
            assignment: {
              assignmentId: "asg_skills",
              taskId: "tsk_skills",
              title: "Use org skills",
              instructions: "test",
              repository: "org/repo",
              baseRef: "main",
              requiredCapabilities: ["coding"],
              agentLoop: defaultOodaLoop(),
            },
            lease: { attemptId: "att_skills", generation: 1, expiresAt },
            retryAfterMs: 0,
          });
        }
        if (path.endsWith("/skills")) {
          return Response.json({
            skills: [
              {
                name: "pdf-forms",
                description: "Fill forms",
                source: {
                  kind: "inline",
                  files: [
                    { path: "SKILL.md", content: skillMd },
                    {
                      path: "scripts/run.sh",
                      content: "#!/bin/sh\necho ok\n",
                    },
                  ],
                },
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          });
        }
        if (path.endsWith("/start") || path.endsWith("/heartbeat")) {
          return Response.json({ expiresAt, cancelRequested: false });
        }
        if (path.endsWith("/events")) {
          return Response.json({ accepted: 1, duplicates: 0 });
        }
        if (path.endsWith("/result")) {
          return Response.json({ state: "succeeded", duplicate: false });
        }
        return Response.json({});
      },
    });
    stopServers.push(coord);

    const adapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        coding: true,
        resume: false,
        inputRequests: false,
        cancellation: true,
        centralHooks: true,
      },
      discover: async () => ({ installed: true, version: "1.0.0" }),
      validateConfig: () => ({ ok: true, problems: [] }),
      run: async (ctx) => {
        seen.push(ctx);
        if (!observed) {
          const claude = await readFile(
            join(ctx.workdir, ".claude/skills/pdf-forms/SKILL.md"),
            "utf8",
          );
          const agents = await readFile(
            join(ctx.workdir, ".agents/skills/pdf-forms/SKILL.md"),
            "utf8",
          );
          const script = await stat(
            join(ctx.workdir, ".agents/skills/pdf-forms/scripts/run.sh"),
          );
          observed = {
            claude,
            agents,
            executable: (script.mode & 0o111) !== 0,
          };
        }
        const phase = ctx.activePhase?.phase ?? "unknown";
        const summary =
          phase === "decide"
            ? "Decision: proceed"
            : phase === "verify"
              ? "Decision: pass"
              : `ok ${phase}`;
        return { status: "completed", summary };
      },
    };

    const worker = new Worker({
      config: baseConfig(`http://127.0.0.1:${coord.port}`, {
        repositories: { "org/repo": { path: repo.dir } },
      }),
      home,
      registry: new AdapterRegistry([adapter]),
    });
    const res = await worker.runOnce();
    expect(res.kind).toBe("finished");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((ctx) => ctx.skillsMaterialized === true)).toBe(true);
    expect(observed).toEqual({
      claude: skillMd,
      agents: skillMd,
      executable: true,
    });
  });
});
