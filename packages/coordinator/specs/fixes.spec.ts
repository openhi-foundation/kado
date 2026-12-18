import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  decisionOf,
  excerpt,
  failedChecks,
  FileArtifactStore,
  fixRunning,
  GitHubCheckFixes,
  GitHubPullRequests,
  HELP_LABEL,
  LOCAL_AWS_CONFIG,
  MAX_RUNS,
  OrgMemory,
  startDynamoDbLocal,
  type AssignmentRecord,
  type AttemptRecord,
  type DynamoDbLocal,
  type GitHubApp,
} from "../src";
import { unfinishedChecks } from "../src/github/pulls";

/** An attempt as a run leaves it, with what each check needs filled in. */
const attemptWith = (fields: Partial<AttemptRecord>): AttemptRecord => ({
  assignmentId: "asg_1",
  attemptId: "att_1",
  workerId: "wrk_1",
  generation: 1,
  claimedAt: "2026-01-01T00:00:00.000Z",
  ...fields,
});

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

describe("the agent's decision", () => {
  it("takes the last Decision line, with its reason, out of the summary", () => {
    expect(
      decisionOf(
        "Read the log.\n\nDecision: fix\n\nThe test timed out.\nDecision: rerun - a timeout my change can't cause",
      ),
    ).toEqual({
      decision: "rerun",
      reason: "a timeout my change can't cause",
      summary: "Read the log.\n\nDecision: fix\n\nThe test timed out.",
    });
    expect(decisionOf("**Decision:** `help` — needs a secret").decision).toBe(
      "help",
    );
    expect(decisionOf("No decision here.")).toEqual({
      summary: "No decision here.",
    });
  });
});

describe("a job's log excerpt", () => {
  it("keeps the errors and the tail, without timestamps, under the cap", () => {
    const noise = Array.from({ length: 400 }, (_, i) => `step ${i} ok`);
    noise[10] = "error: missing module";
    const log = noise
      .map((line) => `2026-10-27T21:50:41.6918861Z ${line}`)
      .join("\n");
    const text = excerpt(log);
    expect(text).toContain("error: missing module");
    expect(text).toContain("step 399 ok");
    expect(text).not.toContain("step 100 ok");
    expect(text).not.toContain("2026-10-27T");
    expect(Buffer.byteLength(excerpt("x".repeat(50_000), 1_000))).toBeLessThan(
      1_010,
    );
  });
});

describe("failed checks", () => {
  it("names the newest run's job and workflow run", () => {
    expect(
      failedChecks(
        [
          {
            __typename: "CheckRun",
            name: "product",
            startedAt: "t1",
            databaseId: 1,
            checkSuite: { workflowRun: { databaseId: 10 } },
          },
          {
            __typename: "CheckRun",
            name: "product",
            startedAt: "t2",
            databaseId: 2,
            detailsUrl: "https://x/2",
            checkSuite: { workflowRun: { databaseId: 20 } },
          },
          { __typename: "StatusContext", context: "deploy", createdAt: "t1" },
        ],
        ["product", "deploy"],
      ),
    ).toEqual([
      {
        name: "product",
        jobId: 2,
        runId: 20,
        url: "https://x/2",
        startedAt: "t2",
      },
      { name: "deploy", startedAt: "t1" },
    ]);
  });
});

const SHA = "a".repeat(40);

const checkRun = (conclusion: string, startedAt: string) => ({
  __typename: "CheckRun",
  name: "build",
  status: "COMPLETED",
  conclusion,
  startedAt,
  databaseId: 7,
  checkSuite: { workflowRun: { databaseId: 70 } },
});

const setup = async (
  issue: { owner: string; repo: string; installationId: number } = {
    owner: "acme",
    repo: "app",
    installationId: 1,
  },
  checks: { draft: Array<string>; ready: Array<string> } = {
    draft: ["build"],
    ready: [],
  },
) => {
  const tableName = `kado-fixes-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let clock = Date.parse("2026-10-27T16:00:00.000Z");
  const now = () => new Date(clock).toISOString();
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });
  const memory = new OrgMemory(client, tableName, () => new Date(clock));
  const github = {
    sha: SHA,
    contexts: [checkRun("FAILURE", "2026-10-27T15:59:00.000Z")] as Array<
      Record<string, unknown>
    >,
    status: "<!-- kado:status -->\nDraft PR #5.",
    comments: [] as Array<string>,
    labels: [] as Array<string>,
    reruns: [] as Array<string>,
    retitled: [] as Array<{ title?: string; why?: string }>,
    rerunStatus: 201,
    paths: [] as Array<string>,
    /** Each commit's parents, for one GitHub made merging the base in. */
    parents: {} as Record<string, Array<string>>,
  };
  const app = {
    botLogin: "kado[bot]",
    accountLogin: "kado",
    installationFor: async () => 1,
    // Everyone's a member here.
    status: async () => 204,
    graphql: async () => ({
      repository: {
        pullRequest: {
          id: "PR_5",
          isDraft: false,
          state: "OPEN",
          headRefName: "fix/thing-abc",
          headRefOid: github.sha,
          commits: {
            nodes: [
              {
                commit: {
                  oid: github.sha,
                  statusCheckRollup: { contexts: { nodes: github.contexts } },
                },
              },
            ],
          },
        },
      },
    }),
    requestText: async () =>
      "2026-10-27T21:50:41Z (fail) builds > it [15019.66ms]\nerror: timed out",
    request: async (
      id: number,
      method: string,
      path: string,
      body?: { body?: string; labels?: Array<string> },
    ) => {
      github.paths.push(`${id} ${method} ${path}`);
      if (path.endsWith("/rerun-failed-jobs")) {
        if (github.rerunStatus === 403) {
          const { GitHubError } = await import("../src");
          throw new GitHubError(403, "Resource not accessible");
        }
        github.reruns.push(path);
        return {};
      }
      if (path.endsWith("/comments") && method === "POST") {
        github.comments.push(body!.body!);
        return { id: 1 };
      }
      if (path.endsWith("/labels") && method === "POST") {
        github.labels.push(...body!.labels!);
        return [];
      }
      if (method === "DELETE" && path.includes("/labels/")) {
        github.labels = github.labels.filter(
          (l) => !path.endsWith(encodeURIComponent(l)),
        );
        return {};
      }
      const commit = /\/commits\/(\w+)$/.exec(path);
      if (method === "GET" && commit) {
        return {
          parents: (github.parents[commit[1]] ?? ["0".repeat(40)]).map(
            (sha) => ({ sha }),
          ),
        };
      }
      if (method === "GET") return { body: github.status };
      github.status = body!.body!;
      return {};
    },
  } as unknown as GitHubApp;
  const pulls = new GitHubPullRequests(
    app,
    coordinator,
    undefined,
    now,
    memory,
  );
  const fixes = new GitHubCheckFixes(
    app,
    coordinator,
    now,
    () => undefined,
    memory,
  );

  const task = await coordinator.createTask({
    source: {
      kind: "github",
      deliveryId: `d-${tableCount}`,
      context: {
        ...issue,
        issueNumber: 3,
        defaultBranch: "main",
        requestedBy: "alice",
      },
      checks,
    },
    title: "Fix it",
    instructions: "GitHub issue acme/app#3: Fix it",
    repository: "acme/app",
    baseRef: "main",
  });
  await coordinator.setTaskReply(task.taskId, "statusCommentId", "77");
  await coordinator.putPullRequest({
    repository: "acme/app",
    number: 5,
    taskId: task.taskId,
    installationId: 1,
  });
  const reconcile = async () =>
    pulls.reconcile((await coordinator.getPullRequest("acme/app", 5))!);
  const record = async () => (await coordinator.getPullRequest("acme/app", 5))!;

  /** Finish the PR's current fix run as the agent would have. */
  const finish = async (
    summary: string,
    opts: {
      changes?: boolean;
      state?: string;
      push?: string;
      title?: string;
    } = {},
  ) => {
    const { fix } = await record();
    const assignment = (await coordinator.getAssignment(
      fix!.assignmentId!,
    ))! as AssignmentRecord;
    const attempt = attemptWith({
      result: { kind: opts.changes ? "changes" : "no_changes", summary },
      ...(opts.changes ? { changesRef: "ref" } : {}),
    });
    return fixes.finish(
      { ...assignment, state: (opts.state ?? "succeeded") as never },
      attempt,
      async () => opts.push,
      async (why) => {
        github.retitled.push({ title: opts.title, why });
        return opts.title;
      },
    );
  };
  return {
    coordinator,
    memory,
    github,
    reconcile,
    record,
    finish,
    task,
    tick: (ms: number) => (clock += ms),
  };
};

describe("fixing failed checks", () => {
  it("starts one run per failed commit, on that commit, with the log", async () => {
    const { coordinator, github, reconcile, record, task } = await setup();
    expect(await reconcile()).toBe("failed");
    await reconcile();
    const assignmentIds = (await coordinator.getTask(task.taskId))!
      .assignmentIds;
    expect(assignmentIds).toHaveLength(2);
    const run = (await coordinator.getAssignment(assignmentIds[1]))!;
    expect(run.baseRef).toBe(SHA);
    expect(run.instructions).toContain("GitHub issue acme/app#3");
    expect(run.instructions).toContain("error: timed out");
    expect(run.instructions).toContain("Decision: rerun");
    expect(run.source.context).toMatchObject({
      pullNumber: 5,
      headRef: "fix/thing-abc",
      headSha: SHA,
    });
    // The typed config travels with the source, not in `context`.
    const parent = (await coordinator.getAssignment(assignmentIds[0]))!;
    expect(parent.source.checks).toBeDefined();
    expect(run.source.checks).toEqual(parent.source.checks);
    expect(run.source.failedChecks?.length).toBeGreaterThan(0);
    expect((await record()).fix).toMatchObject({
      sha: SHA,
      state: "working",
      runs: 1,
      assignmentId: assignmentIds[1],
    });
    expect(github.status.split("\n")[1]).toBe(
      "PR #5: `build` failed on aaaaaaa. Working on it (run 1 of 3).",
    );
  });

  it("pushes a fix and checks the new commit as its own", async () => {
    const { github, reconcile, record, finish, coordinator, task } =
      await setup();
    await reconcile();
    const line = await finish("Fixed the import.\nDecision: fix - my bug", {
      changes: true,
      push: "b".repeat(40),
    });
    expect(line).toBe(
      "Pushed a fix to PR #5 as bbbbbbb (run 1 of 3); waiting for its checks.",
    );
    expect((await record()).fix?.pushed).toEqual(["b".repeat(40)]);
    // A retried delivery does nothing more.
    expect(
      await finish("again", { changes: true, push: "c".repeat(40) }),
    ).toBeUndefined();

    github.sha = "b".repeat(40);
    await reconcile();
    expect((await record()).fix).toMatchObject({
      sha: "b".repeat(40),
      runs: 2,
    });
    expect(
      (await coordinator.getTask(task.taskId))!.assignmentIds,
    ).toHaveLength(3);
  });

  it("reruns a flake once, waits for the rerun, then runs again without the option", async () => {
    const { github, reconcile, record, finish, tick } = await setup();
    await reconcile();
    tick(60_000);
    expect(await finish("Timeout.\nDecision: rerun - a timeout")).toBe(
      "PR #5: `build` looks flaky (a timeout), so I reran it.",
    );
    expect(github.reruns).toEqual([
      "/repos/acme/app/actions/runs/70/rerun-failed-jobs",
    ]);

    // The old failure is still the newest result until the rerun reports.
    await reconcile();
    expect((await record()).fix).toMatchObject({ state: "rerun", runs: 1 });

    github.contexts = [checkRun("FAILURE", "2026-10-27T16:05:00.000Z")];
    await reconcile();
    const fix = (await record()).fix!;
    expect(fix).toMatchObject({ state: "working", runs: 2, reruns: 1 });
  });

  it("asks the person who started it for help, once, and the label goes when it passes", async () => {
    const { github, reconcile, finish } = await setup();
    await reconcile();
    expect(await finish("Decision: help - needs the NPM_TOKEN secret")).toBe(
      "PR #5: `build` failed on aaaaaaa, and I need a hand. Needs the NPM_TOKEN secret",
    );
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]).toStartWith("@alice I need a hand with #5");
    expect(github.labels).toEqual([HELP_LABEL]);

    await reconcile();
    expect(github.comments).toHaveLength(1);

    github.contexts = [checkRun("SUCCESS", "2026-10-27T16:10:00.000Z")];
    expect(await reconcile()).toBe("validated");
    expect(github.labels).toEqual([]);
  });

  it("asks on the issue in its own repository when the PR is in another", async () => {
    const { github, reconcile, finish } = await setup({
      owner: "mercuryco",
      repo: "mercury",
      installationId: 2,
    });
    await reconcile();
    await finish("Decision: help - needs the NPM_TOKEN secret");
    expect(github.comments[0]).toStartWith(
      "@alice I need a hand with acme/app#5",
    );
    expect(github.paths.filter((p) => p.includes("/issues/3"))).toEqual([
      "2 POST /repos/mercuryco/mercury/issues/3/comments",
      "2 POST /repos/mercuryco/mercury/issues/3/labels",
    ]);

    github.contexts = [checkRun("SUCCESS", "2026-10-27T16:10:00.000Z")];
    await reconcile();
    expect(github.paths).toContain(
      `2 DELETE /repos/mercuryco/mercury/issues/3/labels/${encodeURIComponent(HELP_LABEL)}`,
    );
  });

  it("remembers a flake when its rerun passes, and says so next time", async () => {
    const { coordinator, memory, github, reconcile, finish, tick, task } =
      await setup();
    await reconcile();
    tick(60_000);
    await finish("Timeout.\nDecision: rerun - a timeout");
    github.contexts = [checkRun("SUCCESS", "2026-10-27T16:05:00.000Z")];
    expect(await reconcile()).toBe("validated");
    expect(await memory.list("acme")).toEqual([
      expect.objectContaining({ kind: "flaky", subject: "build", count: 1 }),
    ]);

    // Once more on another PR, then a new failure hears about it.
    await memory.learn("acme", {
      kind: "flaky",
      repository: "app",
      subject: "build",
      ref: "acme/app#9@x",
    });
    github.sha = "e".repeat(40);
    github.contexts = [checkRun("FAILURE", "2026-10-27T16:20:00.000Z")];
    await reconcile();
    const ids = (await coordinator.getTask(task.taskId))!.assignmentIds;
    const run = (await coordinator.getAssignment(ids[ids.length - 1]))!;
    expect(run.instructions).toContain(
      "`build` has failed and then passed on a rerun 2 times",
    );

    // A fix after all: it wasn't a flake.
    await finish("Fixed it.\nDecision: fix - a real bug", {
      changes: true,
      push: "f".repeat(40),
    });
    expect(await memory.list("acme")).toEqual([]);
  });

  it("asks the repository's usual helper as well", async () => {
    const { memory, github, reconcile, finish } = await setup();
    await memory.learn("acme", {
      kind: "person",
      role: "helper",
      repository: "app",
      subject: "sam",
      ref: "acme/app#1",
    });
    await reconcile();
    await finish("Decision: help - needs the NPM_TOKEN secret");
    expect(github.comments[0]).toStartWith("@alice @sam I need a hand with #5");
  });

  it("asks for help when it can't rerun", async () => {
    const { github, reconcile, finish } = await setup();
    await reconcile();
    github.rerunStatus = 403;
    expect(await finish("Decision: rerun - flaky")).toContain(
      "accept the App's Actions write permission",
    );
    expect(github.labels).toEqual([HELP_LABEL]);
  });

  it("stops after its run limit, and a push by someone else starts over", async () => {
    const { github, reconcile, record, coordinator } = await setup();
    await coordinator.updatePullRequest("acme/app", 5, {
      fix: {
        sha: "f".repeat(40),
        state: "working",
        runs: MAX_RUNS,
        reruns: 0,
        pushed: [SHA],
      },
    });
    await reconcile();
    expect((await record()).fix).toMatchObject({ state: "help" });
    expect(github.comments[0]).toContain(`I've made ${MAX_RUNS} attempts`);

    github.sha = "d".repeat(40);
    await reconcile();
    expect((await record()).fix).toMatchObject({
      sha: "d".repeat(40),
      state: "working",
      runs: 1,
      pushed: [],
    });
  });

  it("stays given up on when the base is merged in", async () => {
    const { github, reconcile, record, coordinator } = await setup();
    await coordinator.updatePullRequest("acme/app", 5, {
      fix: {
        sha: SHA,
        state: "help",
        runs: MAX_RUNS,
        reruns: 0,
        pushed: [],
      },
    });
    // Kado merged main in to keep the PR current; the checks still fail.
    const merge = "e".repeat(40);
    github.parents[merge] = [SHA, "b".repeat(40)];
    github.sha = merge;
    await reconcile();
    expect((await record()).fix).toMatchObject({
      sha: merge,
      state: "help",
      runs: MAX_RUNS,
      pushed: [merge],
    });
    expect(github.paths.some((p) => p.includes("/rerun-failed-jobs"))).toBe(
      false,
    );
  });

  it("leaves out a fix when the branch moved, and says so", async () => {
    const { reconcile, finish, record } = await setup();
    await reconcile();
    expect(
      await finish("Decision: fix - bug", { changes: true, push: undefined }),
    ).toContain("changed while I worked on it");
    expect((await record()).fix?.pushed).toEqual([]);
  });
});

const running = (name: string) => ({
  __typename: "CheckRun",
  name,
  status: "IN_PROGRESS",
  conclusion: null,
  startedAt: "2026-10-27T16:00:00.000Z",
});

const failedRun = (name: string, startedAt: string) => ({
  ...checkRun("FAILURE", startedAt),
  name,
});

describe("a title that fails the title check", () => {
  it("is fixed by retitling, without asking for help", async () => {
    const { github, reconcile, record, finish, tick } = await setup(undefined, {
      draft: ["Validate PR title"],
      ready: [],
    });
    github.contexts = [
      {
        ...checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
        name: "Validate PR title",
      },
    ];
    await reconcile();
    tick(60_000);
    const line = await finish(
      "It's the title: `docs` isn't allowed.\nPR title: chore: add dashboards\nDecision: fix - retitled",
      { title: "chore: add dashboards" },
    );
    expect(line).toContain("retitled it to `chore: add dashboards`");
    expect(github.retitled).toEqual([
      { title: "chore: add dashboards", why: "retitled" },
    ]);
    expect(github.labels).toEqual([]);
    expect((await record()).fix?.state).toBe("working");
  });
});

describe("unfinishedChecks", () => {
  const at = Date.parse("2026-10-27T16:10:00.000Z");
  const queued = (name: string) => ({
    __typename: "CheckRun",
    name,
    status: "QUEUED",
    conclusion: null,
  });

  it("counts running and queued checks, not waiting ones", () => {
    const contexts = [
      running("a"),
      queued("b"),
      { ...running("c"), status: "WAITING" },
    ];
    expect(unfinishedChecks(contexts, ["a", "b", "c", "d"], at)).toEqual([
      "a",
      "b",
    ]);
  });

  it("takes a queued rerun with no start time as the newest run", () => {
    const contexts = [failedRun("a", "2026-10-27T16:00:00.000Z"), queued("a")];
    expect(unfinishedChecks(contexts, ["a"], at)).toEqual(["a"]);
  });

  it("stops waiting once the checks have been going too long", () => {
    const late = Date.parse("2026-10-27T18:00:00.000Z");
    expect(unfinishedChecks([running("a")], ["a"], late)).toEqual([]);
  });

  it("counts the cap from the newest check start", () => {
    const old = { ...running("a"), startedAt: "2026-10-27T10:00:00.000Z" };
    const fresh = { ...running("b"), startedAt: "2026-10-27T17:30:00.000Z" };
    const late = Date.parse("2026-10-27T18:00:00.000Z");
    expect(unfinishedChecks([old, fresh], ["a", "b"], late)).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("deciding on failed checks", () => {
  it("waits while a required check is still running, then sees every failure", async () => {
    const { coordinator, github, reconcile, record, task } = await setup(
      undefined,
      { draft: ["build", "e2e"], ready: [] },
    );
    github.contexts = [
      checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
      running("e2e"),
    ];
    expect(await reconcile()).toBe("failed");
    expect((await record()).fix).toBeUndefined();
    expect(github.status).toContain("Waiting for `e2e` to finish");
    expect(
      (await coordinator.getTask(task.taskId))!.assignmentIds,
    ).toHaveLength(1);

    github.contexts = [
      checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
      failedRun("e2e", "2026-10-27T16:00:00.000Z"),
    ];
    await reconcile();
    const ids = (await coordinator.getTask(task.taskId))!.assignmentIds;
    expect(ids).toHaveLength(2);
    expect((await coordinator.getAssignment(ids[1]))!.instructions).toContain(
      "### e2e",
    );
  });

  it("doesn't only retitle while another check is also red", async () => {
    const { coordinator, github, reconcile, finish, task, tick } = await setup(
      undefined,
      { draft: ["Validate PR title", "e2e"], ready: [] },
    );
    github.contexts = [
      {
        ...checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
        name: "Validate PR title",
      },
      failedRun("e2e", "2026-10-27T15:59:30.000Z"),
    ];
    await reconcile();
    tick(60_000);
    const line = await finish(
      "PR title: chore: add dashboards\nDecision: fix - title",
      { title: "chore: add dashboards" },
    );
    expect(line).not.toContain("retitled it");
    expect(
      (await coordinator.getTask(task.taskId))!.assignmentIds,
    ).toHaveLength(2);
  });

  it("picks up checks that fail after it asked for help", async () => {
    const { coordinator, github, reconcile, record, finish, task } =
      await setup(undefined, { draft: ["build", "e2e"], ready: [] });
    github.contexts = [
      checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
      checkRun("SUCCESS", "2026-10-27T15:59:00.000Z"),
    ].map((c, i) => ({ ...c, name: i ? "e2e" : "build" }));
    await reconcile();
    await finish("Decision: help - the title needs a person");
    expect((await record()).fix?.state).toBe("help");

    github.contexts = [
      checkRun("FAILURE", "2026-10-27T15:59:00.000Z"),
      failedRun("e2e", "2026-10-27T16:30:00.000Z"),
    ];
    await reconcile();
    expect((await record()).fix).toMatchObject({
      state: "working",
      runs: 2,
      checks: ["build", "e2e"],
    });
    expect(
      (await coordinator.getTask(task.taskId))!.assignmentIds,
    ).toHaveLength(3);
  });
});

describe("fixRunning", () => {
  const fix = {
    sha: "a".repeat(40),
    state: "working" as const,
    runs: 1,
    reruns: 0,
    pushed: [],
    assignmentId: "asg_1",
  };

  it("holds while a fix run is under way", () => {
    expect(fixRunning(fix)).toBe(true);
    expect(fixRunning({ ...fix, assignmentId: undefined })).toBe(true);
  });

  it("lets go once the run's result was acted on, even if its push was refused", () => {
    expect(fixRunning({ ...fix, handled: "asg_1" })).toBe(false);
    expect(fixRunning({ ...fix, state: "help" })).toBe(false);
    expect(fixRunning(undefined)).toBe(false);
  });
});
