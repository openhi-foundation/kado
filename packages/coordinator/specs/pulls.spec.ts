import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  evaluate,
  FileArtifactStore,
  GitHubPullRequests,
  LOCAL_AWS_CONFIG,
  resultsOf,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubBoards,
  type GitHubLead,
  type LeadPullResult,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const run = (name: string, conclusion: string | null, startedAt = "t1") => ({
  __typename: "CheckRun",
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  startedAt,
});

describe("validation phases", () => {
  const checks = { draft: ["build"], ready: ["browser"] };
  const results = (...contexts: Array<ReturnType<typeof run>>) =>
    resultsOf(contexts);

  it("waits for draft checks, then preview checks, then is validated", () => {
    expect(evaluate(checks, results()).phase).toBe("draft_checks");
    expect(evaluate(checks, results(run("build", null))).phase).toBe(
      "draft_checks",
    );
    expect(
      evaluate(
        checks,
        results(run("build", "SUCCESS"), run("browser", "SKIPPED")),
      ),
    ).toEqual({ phase: "ready_checks", failed: [], waiting: ["browser"] });
    expect(
      evaluate(
        checks,
        results(run("build", "SUCCESS"), run("browser", "SUCCESS")),
      ).phase,
    ).toBe("validated");
  });

  it("fails on any required check, and counts a check by its newest run", () => {
    expect(
      evaluate(
        checks,
        results(run("build", "SUCCESS"), run("browser", "FAILURE")),
      ),
    ).toEqual({ phase: "failed", failed: ["browser"], waiting: [] });
    // Skipped on the draft, then run for real after it left draft.
    expect(
      evaluate(
        checks,
        results(
          run("build", "SUCCESS"),
          run("browser", "SKIPPED", "t1"),
          run("browser", "SUCCESS", "t2"),
        ),
      ).phase,
    ).toBe("validated");
  });

  it("knows an opt-out from a repository that names no checks", () => {
    expect(evaluate("none", results()).phase).toBe("unvalidated");
    expect(evaluate(undefined, results()).phase).toBe("unconfigured");
  });
});

describe("reconcile", () => {
  const setup = async () => {
    const tableName = `kado-pulls-${++tableCount}`;
    await createTable(dynamo.endpoint, tableName);
    const coordinator = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName,
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const github = {
      isDraft: true,
      state: "OPEN",
      sha: "a".repeat(40),
      contexts: [] as Array<
        ReturnType<typeof run> & {
          databaseId?: number;
          checkSuite?: { workflowRun?: { databaseId?: number } | null };
        }
      >,
      comment: "<!-- kado:status -->\nOpened draft PR #5.\n\n> Did it.",
      failPatch: false,
      readied: 0,
      patches: 0,
      /** Other PRs of the task, as REST reports them. */
      restState: "open",
      mergeable: "MERGEABLE",
      /** Base commits the PR lacks, and the merges Kado asked GitHub for. */
      behind: 0,
      /** Files the base changed since the PR branched, and a merge queue. */
      baseFiles: [] as Array<string>,
      mergeQueue: false,
      jobLog: "",
      updates: [] as Array<string>,
      /** Where the status comment was read and written. */
      commentPaths: [] as Array<string>,
      /** The PR's description. */
      prBody: "",
    };
    const app = {
      botLogin: "kado[bot]",
      accountLogin: "kado",
      requestText: async () => github.jobLog,
      graphql: async (_id: number, query: string) => {
        if (query.includes("mergeQueue")) {
          return {
            repository: { mergeQueue: github.mergeQueue ? { id: "mq" } : null },
          };
        }
        if (query.includes("markPullRequestReadyForReview")) {
          github.readied++;
          github.isDraft = false;
          return {};
        }
        return {
          repository: {
            pullRequest: {
              id: "PR_5",
              isDraft: github.isDraft,
              state: github.state,
              headRefOid: github.sha,
              baseRefName: "main",
              // Stale on purpose: the base branch has moved since.
              baseRefOid: "0".repeat(40),
              baseRef: { target: { oid: "d".repeat(40) } },
              mergeable: github.mergeable,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: github.sha,
                      statusCheckRollup: {
                        contexts: { nodes: github.contexts },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      },
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: { body: string },
      ) => {
        if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
          return { state: github.restState, body: github.prBody };
        }
        if (method === "PATCH" && /\/pulls\/\d+$/.test(path)) {
          github.prBody = body!.body;
          return {};
        }
        if (method === "GET" && path.endsWith("/branches/main")) {
          return { commit: { sha: "d".repeat(40) } };
        }
        if (method === "GET" && path.includes("/compare/")) {
          return {
            behind_by: github.behind,
            files: github.baseFiles.map((filename) => ({ filename })),
          };
        }
        if (method === "PUT" && path.endsWith("/update-branch")) {
          github.updates.push(`${path} ${JSON.stringify(body)}`);
          return {};
        }
        if (path.includes("/issues/comments/")) github.commentPaths.push(path);
        if (method === "GET") return { body: github.comment };
        if (github.failPatch) throw new Error("PATCH failed");
        github.patches++;
        github.comment = body!.body;
        return {};
      },
    } as unknown as GitHubApp;
    const moves: Array<string> = [];
    const boards = {
      move: async (_id: string, state: string) => {
        moves.push(state);
      },
    } as unknown as GitHubBoards;
    const pulls = new GitHubPullRequests(
      app,
      coordinator,
      boards,
      () => "2026-10-27T16:00:00.000Z",
    );

    const task = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: `d-${tableCount}`,
        context: {
          installationId: 1,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          issueNodeId: "I_a",
          defaultBranch: "main",
          checks: JSON.stringify({ draft: ["build"], ready: ["browser"] }),
        },
      },
      title: "Fix it",
      instructions: "x",
      repository: "acme/app",
      baseRef: "main",
    });
    await coordinator.setTaskReply(task.taskId, "statusCommentId", "77");
    const record = {
      repository: "acme/app",
      number: 5,
      taskId: task.taskId,
      installationId: 1,
    };
    await coordinator.putPullRequest(record);
    return { pulls, github, moves, coordinator, record };
  };

  it("takes a draft through both phases to review, and a repeat changes nothing", async () => {
    const { pulls, github, moves, coordinator, record } = await setup();
    expect(await pulls.reconcile(record)).toBe("draft_checks");
    expect(github.isDraft).toBe(true);
    expect(github.comment.split("\n")[1]).toBe(
      "Draft PR #5: waiting for `build` on aaaaaaa.",
    );

    github.contexts = [run("build", "SUCCESS"), run("browser", "SKIPPED")];
    expect(await pulls.reconcile(record)).toBe("ready_checks");
    expect(github.isDraft).toBe(false);

    github.contexts = [
      run("build", "SUCCESS"),
      run("browser", "SUCCESS", "t2"),
    ];
    expect(await pulls.reconcile(record)).toBe("validated");
    expect(moves).toEqual(["working", "review", "review"]);
    expect(github.comment).toContain("is validated");
    expect(github.comment).toContain("> Did it.");

    const patches = github.patches;
    await pulls.reconcile(record);
    expect(github.patches).toBe(patches);
    expect(github.readied).toBe(1);
    expect(await coordinator.getPullRequest("acme/app", 5)).toMatchObject({
      applied: { phase: "validated", sha: github.sha },
    });
  });

  it("updates the status comment on the task's issue when the PR is in another repository", async () => {
    const { pulls, github, coordinator, record } = await setup();
    // A task on acme/app that also changed acme/core: its acme/core PR.
    const core = { ...record, repository: "acme/core", number: 9 };
    await coordinator.putPullRequest(core);
    await pulls.reconcile(core);
    expect(github.commentPaths.length).toBeGreaterThan(0);
    expect(
      github.commentPaths.every((p) =>
        p.startsWith("/repos/acme/app/issues/comments/77"),
      ),
    ).toBe(true);
  });

  it("repairs a comment that failed to update after the PR went ready", async () => {
    const { pulls, github, record } = await setup();
    github.contexts = [run("build", "SUCCESS")];
    github.failPatch = true;
    await expect(pulls.reconcile(record)).rejects.toThrow("PATCH failed");
    expect(github.isDraft).toBe(false);

    github.failPatch = false;
    expect(await pulls.reconcile(record)).toBe("ready_checks");
    expect(github.comment).toContain("out of draft");
  });

  describe("a PR held for checks that didn't run", () => {
    const hold = async () => {
      const s = await setup();
      s.github.prBody =
        "Did it.\n\n**Not verified:** these checks didn't run, so this PR stays a draft:\n- coordinator specs - no Docker\n\nfooter";
      await s.coordinator.updatePullRequest("acme/app", 5, {
        unverified: ["coordinator specs"],
      });
      // reconcile reads the record it is given, so hand it the stored one.
      const record = (await s.coordinator.getPullRequest("acme/app", 5))!;
      return { ...s, record };
    };

    it("stays a draft while draft CI hasn't passed", async () => {
      const { pulls, github, coordinator, record } = await hold();
      github.contexts = [run("build", null)];
      await pulls.reconcile(record);
      expect(github.isDraft).toBe(true);
      expect(github.readied).toBe(0);
      expect(github.comment).toContain(
        "hasn't run, so I haven't marked it ready",
      );
      expect(
        (await coordinator.getPullRequest("acme/app", 5))?.unverified,
      ).toEqual(["coordinator specs"]);
    });

    it("clears when draft CI passes, readies the PR and drops the notice", async () => {
      const { pulls, github, coordinator, record } = await hold();
      github.contexts = [run("build", "SUCCESS"), run("browser", "SKIPPED")];
      await pulls.reconcile(record);
      expect(github.isDraft).toBe(false);
      expect(github.prBody).toBe("Did it.\n\nfooter");
      expect(
        (await coordinator.getPullRequest("acme/app", 5))?.unverified,
      ).toBeUndefined();
    });

    it("clears when a person marks it ready", async () => {
      const { pulls, github, coordinator, record } = await hold();
      github.isDraft = false;
      await pulls.reconcile(record);
      expect(github.readied).toBe(0);
      expect(github.prBody).not.toContain("Not verified");
      expect(
        (await coordinator.getPullRequest("acme/app", 5))?.unverified,
      ).toBeUndefined();
    });

    it("goes to Stuck, not Working, when its CI fails", async () => {
      const { pulls, github, moves, record } = await hold();
      github.contexts = [run("build", "FAILURE")];
      expect(await pulls.reconcile(record)).toBe("failed");
      expect(moves.at(-1)).toBe("stuck");
    });
  });

  it("notices a failure after the PR is ready, and a new commit starts over", async () => {
    const { pulls, github, moves, record } = await setup();
    github.contexts = [run("build", "SUCCESS"), run("browser", "SUCCESS")];
    await pulls.reconcile(record);
    github.contexts = [
      run("build", "SUCCESS"),
      run("browser", "FAILURE", "t3"),
    ];
    expect(await pulls.reconcile(record)).toBe("failed");
    expect(moves.at(-1)).toBe("stuck");
    expect(github.comment).toContain(
      "PR #5: `browser` failed on aaaaaaa. Reading the logs to work out a fix (run 1 of 3).",
    );

    github.sha = "b".repeat(40);
    github.contexts = [];
    expect(await pulls.reconcile(record)).toBe("draft_checks");
    expect(github.isDraft).toBe(false);
    expect(moves.at(-1)).toBe("working");
  });

  it("queues a merge of the base branch's tip, not the PR's stale recorded base, when the PR conflicts", async () => {
    const { pulls, github, coordinator, record } = await setup();
    github.mergeable = "CONFLICTING";
    await pulls.reconcile(record);
    expect(
      (await coordinator.getPullRequest("acme/app", 5))?.followUp?.pending,
    ).toMatchObject([{ id: `conflict:${"d".repeat(40)}`, kind: "conflict" }]);
  });

  it("leaves a PR that is behind its base alone while its checks are green", async () => {
    const { pulls, github, record } = await setup();
    github.behind = 3;
    await pulls.reconcile(record);
    expect(github.updates).toEqual([]);
  });

  it("merges the base in when a failed check looks like it comes from the base", async () => {
    const { pulls, github, coordinator, record } = await setup();
    github.behind = 2;
    github.baseFiles = ["src/shared/config.ts"];
    github.jobLog = "Error: cannot find src/shared/config.ts";
    github.contexts = [
      { ...run("build", "SUCCESS"), databaseId: 9 },
      {
        ...run("browser", "FAILURE"),
        databaseId: 10,
        checkSuite: { workflowRun: { databaseId: 7 } },
      },
    ];
    await pulls.reconcile(record);
    expect(github.updates).toEqual([
      `/repos/acme/app/pulls/5/update-branch {"expected_head_sha":"${github.sha}"}`,
    ]);
    // No fix run for a head that is about to be replaced.
    expect(
      (await coordinator.getPullRequest("acme/app", 5))?.fix,
    ).toBeUndefined();
  });

  it("does not merge the base in for a failure the base did not cause", async () => {
    const { pulls, github, record } = await setup();
    github.behind = 2;
    github.baseFiles = ["src/shared/config.ts"];
    github.jobLog = "Error: expected 1 to be 2 in src/mine.ts";
    github.contexts = [
      {
        ...run("browser", "FAILURE"),
        databaseId: 10,
        checkSuite: { workflowRun: { databaseId: 7 } },
      },
    ];
    await pulls.reconcile(record);
    expect(github.updates).toEqual([]);
  });

  it("never merges the base in for being behind in a repository with a merge queue", async () => {
    const { pulls, github, record } = await setup();
    github.behind = 2;
    github.mergeQueue = true;
    github.baseFiles = ["src/shared/config.ts"];
    github.jobLog = "Error: cannot find src/shared/config.ts";
    github.contexts = [
      {
        ...run("browser", "FAILURE"),
        databaseId: 10,
        checkSuite: { workflowRun: { databaseId: 7 } },
      },
    ];
    await pulls.reconcile(record);
    expect(github.updates).toEqual([]);
  });

  it("merges the base in for being behind when the repository sets baseUpdates to behind", async () => {
    const { pulls, coordinator, github, record } = await setup();
    await coordinator.putRepository("acme/app", {
      baseUpdates: "behind",
    } as never);
    github.behind = 2;
    await pulls.reconcile(record);
    expect(github.updates).toHaveLength(1);
    github.updates = [];
    github.mergeQueue = true;
    await pulls.reconcile(record);
    expect(github.updates).toEqual([]);
  });

  it("leaves a base-caused failure alone when baseUpdates is never", async () => {
    const { pulls, coordinator, github, record } = await setup();
    await coordinator.putRepository("acme/app", {
      baseUpdates: "never",
    } as never);
    github.behind = 2;
    github.baseFiles = ["src/shared/config.ts"];
    github.jobLog = "Error: cannot find src/shared/config.ts";
    github.contexts = [
      {
        ...run("browser", "FAILURE"),
        databaseId: 10,
        checkSuite: { workflowRun: { databaseId: 7 } },
      },
    ];
    await pulls.reconcile(record);
    expect(github.updates).toEqual([]);
  });

  it("stops following a closed PR", async () => {
    const { pulls, github, coordinator, record, moves } = await setup();
    github.state = "CLOSED";
    expect(await pulls.reconcile(record)).toBeUndefined();
    expect(await coordinator.listPullRequests()).toEqual([]);
    expect(moves).toEqual([]);
  });

  it("moves a merged PR's card to testing, once the task's last PR merges", async () => {
    const { pulls, github, coordinator, record, moves } = await setup();
    // The same change's PR in another repository, still open.
    const sibling = {
      repository: "acme/lib",
      number: 9,
      taskId: record.taskId,
      installationId: 1,
    };
    await coordinator.putPullRequest(sibling);
    github.state = "MERGED";
    github.restState = "open";
    expect(await pulls.reconcile(record)).toBeUndefined();
    expect(moves).toEqual([]);
    expect(await pulls.reconcile(sibling)).toBeUndefined();
    // Boards without a testing column leave the card where it is.
    expect(moves).toEqual(["testing"]);
    expect(await coordinator.listPullRequests()).toEqual([]);
  });

  it("moves to testing when two PRs of a task merge at once", async () => {
    const { pulls, github, coordinator, record, moves } = await setup();
    const sibling = {
      repository: "acme/lib",
      number: 9,
      taskId: record.taskId,
      installationId: 1,
    };
    await coordinator.putPullRequest(sibling);
    // Both merged before either was reconciled.
    github.state = "MERGED";
    github.restState = "closed";
    await Promise.all([pulls.reconcile(record), pulls.reconcile(sibling)]);
    expect(moves).toEqual(["testing", "testing"]);
  });
  describe("the Lead reads a PR before a person is asked", () => {
    const withLead = async (results: Array<LeadPullResult>) => {
      const s = await setup();
      const reads: Array<string> = [];
      const notes: Array<string> = [];
      s.pulls.withLead({
        readPull: async (args: { sha: string }) => {
          reads.push(args.sha);
          return results.shift()!;
        },
        note: async (
          _where: unknown,
          _record: unknown,
          _sha: string,
          text: string,
        ) => {
          notes.push(text);
        },
      } as unknown as GitHubLead);
      const stored = async () =>
        (await s.coordinator.getPullRequest("acme/app", 5))!;
      return { ...s, reads, notes, stored };
    };
    const draftChecksPassed = [
      run("build", "SUCCESS"),
      run("browser", "SKIPPED"),
    ];
    const allPassed = [
      run("build", "SUCCESS"),
      run("browser", "SUCCESS", "t2"),
    ];

    it("keeps a draft a draft and sends findings back to the worker, once per commit", async () => {
      const { pulls, github, coordinator, reads, stored } = await withLead([
        { state: "findings", findings: ["The route skips auth."], note: "n" },
      ]);
      github.contexts = draftChecksPassed;
      await pulls.reconcile(await stored());
      expect(github.isDraft).toBe(true);
      expect(github.readied).toBe(0);
      expect(github.comment).toContain("The Lead found 1 problem");
      const record = await stored();
      expect(record.lead).toMatchObject({ state: "findings", rounds: 1 });
      expect(record.followUp?.pending).toHaveLength(1);
      expect(record.followUp?.pending[0]).toMatchObject({
        kind: "lead",
        body: "1. The route skips auth.",
      });
      // The same commit is read once.
      await pulls.reconcile(await stored());
      expect(reads).toHaveLength(1);
      expect(github.readied).toBe(0);
      expect(await coordinator.getPullRequest("acme/app", 5)).toBeDefined();
    });

    it("reads a commit once when two events arrive together, and keeps the PR a draft while findings are out", async () => {
      const { pulls, github, reads, stored } = await withLead([
        { state: "findings", findings: ["The route skips auth."], note: "n" },
        { state: "findings", findings: ["The route skips auth."], note: "n" },
      ]);
      github.contexts = draftChecksPassed;
      const record = await stored();
      await Promise.all([pulls.reconcile(record), pulls.reconcile(record)]);
      expect(reads).toHaveLength(1);
      expect(github.readied).toBe(0);
      expect((await stored()).lead).toMatchObject({ state: "findings" });
    });

    it("marks it ready when the checklist is met, and posts its note once the full suite has run", async () => {
      const { pulls, github, reads, notes, stored } = await withLead([
        { state: "ready", note: "Checked the diff and the thread." },
      ]);
      github.contexts = draftChecksPassed;
      await pulls.reconcile(await stored());
      expect(github.isDraft).toBe(false);
      expect(github.readied).toBe(1);
      // Nobody is asked while the ready-state checks still run.
      expect(notes).toEqual([]);
      expect((await stored()).reviewRequested).toBeUndefined();
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      expect(notes).toEqual(["Checked the diff and the thread."]);
      expect((await stored()).lead).toMatchObject({
        state: "ready",
        noted: true,
      });
      await pulls.reconcile(await stored());
      expect(notes).toHaveLength(1);
      expect(reads).toHaveLength(1);
    });

    it("reads the PR again for a new commit", async () => {
      const { pulls, github, reads, stored } = await withLead([
        { state: "ready", note: "one" },
        { state: "ready", note: "two" },
      ]);
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      github.sha = "b".repeat(40);
      await pulls.reconcile(await stored());
      expect(reads).toEqual(["a".repeat(40), "b".repeat(40)]);
    });

    it("a review brings the Lead back: what it cleared is read again", async () => {
      const { pulls, github, coordinator, stored } = await withLead([
        { state: "ready", note: "one" },
      ]);
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      expect((await stored()).lead?.state).toBe("ready");
      await coordinator.updatePullRequest("acme/app", 5, { lead: null });
      expect((await stored()).lead).toBeUndefined();
    });

    describe("a review on the PR", () => {
      const review = async (state: string, body: string) => {
        const s = await withLead([{ state: "ready", note: "one" }]);
        s.github.contexts = allPassed;
        await s.pulls.reconcile(await s.stored());
        const given: Array<{ state?: string }> = [];
        (s.pulls.followUps as unknown as { onFeedback: unknown }).onFeedback =
          async (_r: string, _n: number, _i: number, f: { state?: string }) => {
            given.push(f);
            return true;
          };
        await s.pulls.onEvent("pull_request_review", {
          action: "submitted",
          repository: { full_name: "acme/app", name: "app" },
          installation: { id: 1 },
          pull_request: { number: 5 },
          review: {
            id: 9,
            state,
            body,
            user: { login: "alice", type: "User" },
          },
        } as never);
        return { ...s, given };
      };

      for (const body of ["", "Looks good to me."]) {
        it(`an approval ${body ? "with" : "without"} a body leaves the Lead's reading and queues nothing`, async () => {
          const { given, stored } = await review("approved", body);
          expect(given).toEqual([]);
          expect((await stored()).lead?.state).toBe("ready");
        });
      }

      it("requested changes clear the reading and queue a follow-up", async () => {
        const { given, stored } = await review("changes_requested", "");
        expect(given).toHaveLength(1);
        expect((await stored()).lead).toBeUndefined();
      });

      it("a comment asking for changes clears the reading and queues a follow-up", async () => {
        const { given, stored } = await review("commented", "Please rename x.");
        expect(given).toHaveLength(1);
        expect((await stored()).lead).toBeUndefined();
      });
    });

    it("goes to a person with the note when the Lead did less", async () => {
      const { pulls, github, notes, stored } = await withLead([
        {
          state: "skipped",
          why: "near_budget",
          note: "I didn't read this PR: I'm at my share of the budget.",
        },
      ]);
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      expect(github.isDraft).toBe(false);
      expect(notes[0]).toContain("my share of the budget");
    });

    it("posts one note per commit when events arrive together after a skipped read", async () => {
      const { pulls, github, notes, stored } = await withLead([
        {
          state: "skipped",
          why: "error",
          reason: "model timed out",
          note: "I couldn't read this PR.",
        },
      ]);
      // A skipped read is noted on the draft checks, before the PR leaves draft.
      github.contexts = draftChecksPassed;
      await pulls.reconcile(await stored());
      expect(notes).toEqual(["I couldn't read this PR."]);
      expect(github.isDraft).toBe(false);
      github.contexts = allPassed;
      const record = await stored();
      await Promise.all([
        pulls.reconcile(record),
        pulls.reconcile(record),
        pulls.reconcile(record),
      ]);
      expect(notes).toEqual(["I couldn't read this PR."]);
    });

    it("posts only the first verdict note for a commit that is read again", async () => {
      const { pulls, github, notes, coordinator, stored } = await withLead([
        { state: "escalate", note: "Question for a person." },
        { state: "ready", note: "Looks right." },
      ]);
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      const { lead: _cleared, ...record } = await stored();
      await coordinator.putPullRequest(record);
      await pulls.reconcile(await stored());
      expect(notes).toEqual(["Question for a person."]);
    });

    it("reads the PR once its mergeable state settles, without a webhook", async () => {
      const { pulls, github, reads, stored } = await withLead([
        { state: "ready", note: "Looks right." },
      ]);
      github.mergeable = "UNKNOWN";
      github.contexts = draftChecksPassed;
      await pulls.reconcile(await stored());
      expect(github.isDraft).toBe(true);
      // The Lead sweep reconciles PRs it hasn't read; nothing else changed.
      github.mergeable = "MERGEABLE";
      await pulls.reconcile(await stored());
      expect(reads).toHaveLength(1);
      expect(github.isDraft).toBe(false);
    });

    it("still posts a real review on a commit that already got a 'couldn't read' note", async () => {
      const { pulls, github, notes, coordinator, stored } = await withLead([
        { state: "skipped", why: "error", note: "I couldn't read this PR." },
        { state: "ready", note: "Looks right." },
      ]);
      github.contexts = allPassed;
      await pulls.reconcile(await stored());
      expect(notes).toEqual(["I couldn't read this PR."]);
      // A review cleared the Lead's record: the same commit is read again.
      const { lead: _cleared, ...record } = await stored();
      await coordinator.putPullRequest(record);
      await pulls.reconcile(await stored());
      expect(notes).toEqual(["I couldn't read this PR.", "Looks right."]);
    });

    it("does not take a PR out of draft when the Lead couldn't read it yet", async () => {
      const { pulls, github, reads, stored } = await withLead([]);
      github.mergeable = "UNKNOWN";
      github.contexts = draftChecksPassed;
      await pulls.reconcile(await stored());
      expect(reads).toHaveLength(0);
      expect(github.isDraft).toBe(true);
      expect(github.readied).toBe(0);
    });

    it("sends nothing to the Lead while a check is red", async () => {
      const { pulls, github, reads, stored } = await withLead([]);
      github.contexts = [run("build", "FAILURE")];
      await pulls.reconcile(await stored());
      expect(reads).toHaveLength(0);
      expect(github.isDraft).toBe(true);
    });
  });
});
