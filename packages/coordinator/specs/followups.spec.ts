import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  FOLLOW_UP_DELAY_MS,
  pointsOf,
  followUpInstructions,
  GitHubError,
  GitHubFollowUps,
  LOCAL_AWS_CONFIG,
  MAX_FOLLOW_UPS,
  STALE_RUN_MS,
  startDynamoDbLocal,
  type AssignmentRecord,
  type AttemptRecord,
  type DynamoDbLocal,
  type Feedback,
  type GitHubApp,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const SHA = "b".repeat(40);
const BASE_TIP = "f".repeat(40);

const setup = async () => {
  const tableName = `kado-followups-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let clock = Date.parse("2026-10-28T16:00:00.000Z");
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
  const comments: Array<string> = [];
  const reactions: Array<string> = [];
  const threadReplies: Array<string> = [];
  const resolved: Array<string> = [];
  let shots = false;
  const members = new Set(["alice", "kay"]);
  let rateLimited = false;
  // The PR against its base: commits it lacks, and whether they merge in.
  const base = { behind: 0, conflicts: false, updates: [] as Array<string> };
  const app = {
    botLogin: "kado-bot[bot]",
    accountLogin: "kado-bot",
    installationFor: async () => 1,
    status: async (_id: number, _m: string, path: string) =>
      rateLimited ? 403 : members.has(path.split("/").at(-1)!) ? 204 : 404,
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: { body: string },
    ) => {
      if (method === "GET" && /\/pulls\/5$/.test(path)) {
        return {
          state: "open",
          head: { ref: "fix/thing", sha: SHA },
          base: { ref: "main" },
        };
      }
      if (method === "GET" && path.endsWith("/branches/main")) {
        return { commit: { sha: BASE_TIP } };
      }
      if (method === "GET" && path.includes("/compare/")) {
        return { behind_by: base.behind };
      }
      if (method === "PUT" && path.endsWith("/pulls/5/update-branch")) {
        base.updates.push(JSON.stringify(body));
        if (base.conflicts) throw new GitHubError(422, "merge conflict");
        base.behind = 0;
        return {};
      }
      if (method === "POST" && path.endsWith("/comments")) {
        comments.push(body!.body);
        return {};
      }
      if (method === "POST" && path.endsWith("/reactions")) {
        reactions.push(path);
        return {};
      }
      if (method === "POST" && path.endsWith("/replies")) {
        threadReplies.push(`${path} ${body!.body}`);
        return {};
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    graphql: async (_id: number, query: string, vars: { id?: string }) => {
      if (query.includes("resolveReviewThread")) {
        resolved.push(vars.id!);
        return {};
      }
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "T_77",
                  isResolved: false,
                  comments: { nodes: [{ databaseId: 77 }] },
                },
              ],
            },
          },
        },
      };
    },
    // The PR's rendered comments: one has a screenshot.
    requestRendered: async (_id: number, path: string) =>
      shots && path.endsWith("/comments?per_page=100")
        ? [
            {
              user: { login: "alice" },
              body_html:
                '<img src="https://private-user-images.githubusercontent.com/1/box.png?jwt=t">',
            },
          ]
        : shots
          ? { body_html: "" }
          : [],
  } as unknown as GitHubApp;
  const followUps = new GitHubFollowUps(
    app,
    coordinator,
    () => clock,
    () => undefined,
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
        defaultBranch: "main",
      },
    },
    title: "Fix the thing",
    instructions: "Fix the thing.",
    repository: "acme/app",
    baseRef: "main",
  });
  await coordinator.putPullRequest({
    repository: "acme/app",
    number: 5,
    taskId: task.taskId,
    installationId: 1,
  });
  const feedback = (
    id: string,
    author = "alice",
    body = "Please rename this.",
    extra: Partial<Feedback> = {},
  ): Feedback => ({
    id,
    kind: "review_comment",
    author,
    body,
    path: "src/a.ts",
    line: 4,
    at: "2026-10-28T16:00:00.000Z",
    ...extra,
  });
  const give = (f: Feedback) => followUps.onFeedback("acme/app", 5, 1, f);
  const record = () => coordinator.getPullRequest("acme/app", 5);
  return {
    coordinator,
    followUps,
    base,
    comments,
    reactions,
    threadReplies,
    resolved,
    withScreenshot: () => (shots = true),
    rateLimit: () => (rateLimited = true),
    feedback,
    give,
    record,
    tick: (ms: number) => (clock += ms),
  };
};

describe("following up on feedback", () => {
  it("waits for a whole review, then starts one run on the PR's branch", async () => {
    const s = await setup();
    expect(await s.give(s.feedback("c1"))).toBe(true);
    expect(await s.give(s.feedback("c2", "kay", "And add a test."))).toBe(true);
    // A redelivery isn't kept twice.
    await s.give(s.feedback("c1"));
    expect((await s.record())?.followUp?.pending).toHaveLength(2);

    expect(await s.followUps.startDue()).toBe(0);
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(1);
    // One run at a time: more feedback waits for the next.
    await s.give(s.feedback("c3"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(0);

    const followUp = (await s.record())!.followUp!;
    expect(followUp).toMatchObject({ runs: 1, pending: [{ id: "c3" }] });
    expect(followUp.inFlight?.map((f) => f.id)).toEqual(["c1", "c2"]);
    const assignment = (await s.coordinator.getAssignment(
      followUp.assignmentId!,
    ))!;
    expect(assignment.source.context).toMatchObject({
      pullNumber: 5,
      headRef: "fix/thing",
      headSha: SHA,
      followUp: 1,
    });
    expect(assignment.instructions).toContain(
      "### Point 2: @kay on `src/a.ts` line 4",
    );
    expect(assignment.instructions).toContain("And add a test.");
  });

  it("ignores an approval but keeps requested changes", async () => {
    const s = await setup();
    expect(
      await s.give(
        s.feedback("review:1", "alice", "Looks good.", {
          kind: "review",
          state: "APPROVED",
        }),
      ),
    ).toBe(false);
    expect((await s.record())?.followUp?.pending ?? []).toHaveLength(0);
    expect(
      await s.give(
        s.feedback("review:2", "alice", "Fix this.", {
          kind: "review",
          state: "CHANGES_REQUESTED",
        }),
      ),
    ).toBe(true);
    expect((await s.record())?.followUp?.pending).toHaveLength(1);
  });

  it("shows it saw a comment, and the run gets the PR's screenshots", async () => {
    const s = await setup();
    await s.give(s.feedback("comment:77", "alice", "@kado-bot the box is off"));
    await s.give(s.feedback("review_comment:78"));
    await s.give(s.feedback("review:79"));
    expect(s.reactions).toEqual([
      "/repos/acme/app/issues/comments/77/reactions",
      "/repos/acme/app/pulls/comments/78/reactions",
    ]);
    s.withScreenshot();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("png", {
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;
    try {
      s.tick(FOLLOW_UP_DELAY_MS + 1);
      expect(await s.followUps.startDue()).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
    const followUp = (await s.record())!.followUp!;
    const assignment = (await s.coordinator.getAssignment(
      followUp.assignmentId!,
    ))!;
    expect(assignment.attachments?.map((a) => [a.name, a.from])).toEqual([
      ["box.png", "acme/app#5, comment by @alice"],
    ]);
  });

  it("ignores Kado, bots and people outside the organization", async () => {
    const s = await setup();
    expect(await s.give(s.feedback("k", "kado-bot"))).toBe(false);
    expect(await s.give(s.feedback("x", "stranger"))).toBe(false);
    expect((await s.record())?.followUp).toBeUndefined();
  });

  it("throws, not ignores, when GitHub won't say whether someone is a member", async () => {
    const s = await setup();
    s.rateLimit();
    await expect(s.give(s.feedback("r", "alice"))).rejects.toThrow(
      "GitHub answered 403",
    );
    expect((await s.record())?.followUp).toBeUndefined();
  });

  it("weighs automated reviewers' line comments, but not their notices", async () => {
    const s = await setup();
    expect(
      await s.give(
        s.feedback("b1", "cursor[bot]", "Possible null deref here.", {
          bot: true,
        }),
      ),
    ).toBe(true);
    expect(
      await s.give(
        s.feedback("b2", "aws-amplify[bot]", "Preview deployed.", {
          kind: "comment",
          bot: true,
        }),
      ),
    ).toBe(false);
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    const instructions = (await s.coordinator.getAssignment(id))!.instructions;
    expect(instructions).toContain(
      "### Point 1: @cursor[bot] (automated reviewer)",
    );
    expect(instructions).toContain("can be wrong or noisy");
  });

  it("stays out when asked, until it's mentioned again", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    await s.give(
      s.feedback("c2", "alice", "@kado-bot stop, I'll take it", {
        kind: "comment",
      }),
    );
    expect(s.comments.at(-1)).toContain("I'll leave this PR to you");
    expect((await s.record())?.followUp).toMatchObject({
      paused: true,
      pending: [],
    });
    await s.give(s.feedback("c3"));
    expect((await s.record())?.followUp?.pending).toEqual([]);
    await s.give(
      s.feedback("c4", "alice", "@kado-bot can you fix the naming?", {
        kind: "comment",
      }),
    );
    expect((await s.record())?.followUp).toMatchObject({
      paused: false,
      pending: [{ id: "c4" }],
    });
  });

  it("pushes the run's changes and replies with its message, once", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    const assignment = {
      ...(await s.coordinator.getAssignment(id))!,
      state: "succeeded",
    } as AssignmentRecord;
    const attempt = {
      changesRef: "x",
      result: {
        kind: "changes",
        summary: "@alice renamed it.\n\nPR title: fix: rename",
      },
    } as unknown as AttemptRecord;
    expect(
      await s.followUps.finish(assignment, attempt, async () => "c".repeat(40)),
    ).toBe("Pushed ccccccc to PR #5 for the feedback.");
    expect(s.comments.at(-1)).toBe("@alice renamed it.\n\nPushed ccccccc.");
    expect(
      await s.followUps.finish(assignment, attempt, async () => "c".repeat(40)),
    ).toBeUndefined();
    expect((await s.record())!.followUp).toMatchObject({
      runs: 1,
      handled: id,
    });
    expect((await s.record())!.followUp!.assignmentId).toBeUndefined();
  });

  it("keeps feedback that lands while a run finishes", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    const assignment = {
      ...(await s.coordinator.getAssignment(id))!,
      state: "succeeded",
    } as AssignmentRecord;
    const attempt = {
      result: { kind: "no_changes", summary: "@alice done." },
    } as unknown as AttemptRecord;
    // A review arrives at the same moment the run's answer is posted.
    await Promise.all([
      s.give(s.feedback("c2", "alice", "One more thing.")),
      s.followUps.finish(assignment, attempt, async () => undefined),
    ]);
    const followUp = (await s.record())!.followUp!;
    expect(followUp.assignmentId).toBeUndefined();
    expect(followUp.handled).toBe(id);
    expect(followUp.pending.map((f) => f.id)).toEqual(["c2"]);
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(1);
  });

  it("lets go of a PR whose run ended long ago without finishing", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    await s.give(s.feedback("c2"));
    s.tick(STALE_RUN_MS * 2);
    // Its run is still queued: the PR stays with it.
    expect(await s.followUps.startDue()).toBe(0);
    expect((await s.record())!.followUp!.assignmentId).toBe(id);

    // A run that's gone (or long finished) no longer holds the PR.
    await s.coordinator.changeFollowUp("acme/app", 5, (f) => ({
      ...f!,
      assignmentId: "asg_gone",
    }));
    expect(await s.followUps.startDue()).toBe(1);
    const followUp = (await s.record())!.followUp!;
    expect(followUp.handled).toBe("asg_gone");
    expect(followUp.inFlight?.map((f) => f.id)).toEqual(["c2"]);
  });

  it("keeps a PR whose run stopped to ask, however long the answer takes", async () => {
    const s = await setup();
    await s.give(s.feedback("c1", "alice", "Work through my review."));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    // The run stopped to ask (here, the guard refused something) and ended.
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      id,
    );
    await s.coordinator.changeFollowUp("acme/app", 5, (f) => ({
      ...f!,
      assignmentId: "asg_gone",
    }));
    await s.coordinator.setTaskWaiting((await s.record())!.taskId, {
      assignmentId: "asg_gone",
      question: "Kado's guard refused Bash.",
      hasSession: false,
    });
    // An automated reviewer's finding queues while it waits.
    await s.give(
      s.feedback("review_comment:90", "cursor[bot]", "Null deref here.", {
        bot: true,
      }),
    );
    s.tick(STALE_RUN_MS * 2);
    // The finding doesn't start a run of its own without the person's review.
    expect(await s.followUps.startDue()).toBe(0);
    const followUp = (await s.record())!.followUp!;
    expect(followUp.assignmentId).toBe("asg_gone");
    expect(followUp.waiting).toBe(true);
    expect(followUp.pending.map((f) => f.id)).toEqual(["review_comment:90"]);
  });

  it("lets go of a lost run even when an earlier run on the PR stopped to ask", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    // An earlier run asked and was answered elsewhere: the PR's flag is left on.
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      "asg_old",
    );
    await s.coordinator.changeFollowUp("acme/app", 5, (f) => ({
      ...f!,
      assignmentId: "asg_gone",
    }));
    // An automated reviewer's finding doesn't answer, so the flag stays on.
    await s.give(
      s.feedback("review_comment:91", "cursor[bot]", "Null deref here.", {
        bot: true,
      }),
    );
    expect((await s.record())!.followUp!.waiting).toBe(true);
    s.tick(STALE_RUN_MS * 2);
    // The task isn't waiting on this run, so its lost finish doesn't hold the PR.
    expect(await s.followUps.startDue()).toBe(1);
    expect((await s.record())!.followUp!.handled).toBe("asg_gone");
  });

  it("answers an automated reviewer in its threads and resolves what it fixed", async () => {
    const s = await setup();
    await s.give(
      s.feedback("review_comment:77", "cursor[bot]", "Null deref here.", {
        bot: true,
      }),
    );
    await s.give(
      s.feedback("review_comment:78", "cursor[bot]", "Rename this?", {
        bot: true,
      }),
    );
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    const assignment = {
      ...(await s.coordinator.getAssignment(id))!,
      state: "succeeded",
    } as AssignmentRecord;
    await s.followUps.finish(
      assignment,
      {
        changesRef: "x",
        result: {
          kind: "changes",
          summary:
            "Guarded the null case.\n\nPoint 1: fixed - checks for null first\nPoint 2: unchanged - the name matches the API",
        },
      } as unknown as AttemptRecord,
      async () => "c".repeat(40),
    );
    expect(s.threadReplies).toEqual([
      "/repos/acme/app/pulls/5/comments/77/replies Fixed: checks for null first (ccccccc)",
      "/repos/acme/app/pulls/5/comments/78/replies Not changed: the name matches the API",
    ]);
    // Only the fixed point's thread is resolved; the threads say it all.
    expect(s.resolved).toEqual(["T_77"]);
    expect(s.comments).toEqual([]);
  });

  it("starts exactly one run when startDue passes overlap, carrying a comment and a conflict", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    await s.give(s.feedback("c1"));
    await s.followUps.onConflict("acme/app", 5, 1, "main", "d".repeat(40));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    const started = await Promise.all([
      s.followUps.startDue(),
      s.followUps.startDue(),
      s.followUps.startDue(),
    ]);
    expect(started.reduce((a, b) => a + b, 0)).toBe(1);
    const followUp = (await s.record())!.followUp!;
    expect(followUp).toMatchObject({ runs: 1, pending: [] });
    expect(followUp.inFlight?.map((f) => f.id).sort()).toEqual([
      "c1",
      `conflict:${"d".repeat(40)}`,
    ]);
    const task = (await s.coordinator.getTask((await s.record())!.taskId))!;
    expect(task.assignmentIds).toHaveLength(2);
  });

  it("merges the base in when the PR conflicts, once per base commit", async () => {
    const s = await setup();
    const base = "d".repeat(40);
    expect(await s.followUps.onConflict("acme/app", 5, 1, "main", base)).toBe(
      true,
    );
    expect(await s.followUps.onConflict("acme/app", 5, 1, "main", base)).toBe(
      false,
    );
    expect(await s.followUps.startDue()).toBe(1);
    const followUp = (await s.record())!.followUp!;
    const assignment = (await s.coordinator.getAssignment(
      followUp.assignmentId!,
    ))!;
    expect(assignment.source.context).toMatchObject({ mergeBase: base });
    expect(assignment.instructions).toContain(
      "### Point 1: merge conflict with `main`",
    );
    expect(assignment.instructions).toContain(`git merge ${base}`);
    await s.followUps.finish(
      { ...assignment, state: "succeeded" } as AssignmentRecord,
      {
        changesRef: "x",
        result: {
          kind: "changes",
          summary: "Merged main.\n\nPoint 1: fixed - merged",
        },
      } as unknown as AttemptRecord,
      async () => ({ sha: "e".repeat(40), merged: true }),
    );
    expect(s.comments.at(-1)).toBe(
      "Merged the base branch in to resolve the conflicts (eeeeeee).",
    );
    // Still conflicting with the same commit: not tried again.
    expect(await s.followUps.onConflict("acme/app", 5, 1, "main", base)).toBe(
      false,
    );
  });

  it("sends the Lead's findings to the worker, once per commit, as points to fix", async () => {
    const s = await setup();
    const sha = "c".repeat(40);
    expect(
      await s.followUps.onLeadFindings("acme/app", 5, sha, [
        "The route skips auth.",
        "No spec covers the empty case.",
      ]),
    ).toBe("queued");
    expect(
      await s.followUps.onLeadFindings("acme/app", 5, sha, ["again"]),
    ).toBe("duplicate");
    expect(await s.followUps.startDue()).toBe(1);
    const followUp = (await s.record())!.followUp!;
    const assignment = (await s.coordinator.getAssignment(
      followUp.assignmentId!,
    ))!;
    expect(assignment.instructions).toContain(
      "what the Lead found reading your PR",
    );
    expect(assignment.instructions).toContain("1. The route skips auth.");
    expect(assignment.instructions).toContain(
      "2. No spec covers the empty case.",
    );
    // The PR owner's review comes first, not whoever posted last.
    expect(assignment.instructions).toContain("Act on the PR owner's review");
  });

  it("brings a PR up to date with its base before a follow-up run", async () => {
    const s = await setup();
    await s.give(s.feedback("comment:1", "alice", "@kado-bot rename it"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    s.base.behind = 3;
    // Behind: GitHub merges the base in, and the run waits for the new head.
    expect(await s.followUps.startDue()).toBe(0);
    expect(s.base.updates).toEqual([
      JSON.stringify({ expected_head_sha: SHA }),
    ]);
    expect(await s.followUps.startDue()).toBe(1);
    expect(s.base.updates).toHaveLength(1);
  });

  it("turns a base that won't merge cleanly into a conflict for the run", async () => {
    const s = await setup();
    await s.give(s.feedback("comment:1", "alice", "@kado-bot rename it"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    s.base.behind = 3;
    s.base.conflicts = true;
    expect(await s.followUps.startDue()).toBe(0);
    expect(await s.followUps.startDue()).toBe(1);
    const assignment = (await s.coordinator.getAssignment(
      (await s.record())!.followUp!.assignmentId!,
    ))!;
    expect(assignment.source.context).toMatchObject({ mergeBase: BASE_TIP });
    expect(assignment.instructions).toContain("rename it");
    expect(assignment.instructions).toContain(`git merge ${BASE_TIP}`);
  });

  it("says so when a conflict run didn't really merge the base in", async () => {
    const s = await setup();
    await s.followUps.onConflict("acme/app", 5, 1, "main", "d".repeat(40));
    await s.followUps.startDue();
    const assignment = (await s.coordinator.getAssignment(
      (await s.record())!.followUp!.assignmentId!,
    ))!;
    await s.followUps.finish(
      { ...assignment, state: "succeeded" } as AssignmentRecord,
      {
        changesRef: "x",
        result: { kind: "changes", summary: "Tidied up." },
      } as unknown as AttemptRecord,
      async () => ({ sha: "e".repeat(40), merged: false }),
    );
    expect(s.comments.at(-1)).toStartWith(
      "I couldn't merge the base branch in, so this PR still conflicts with it",
    );
  });

  it("keeps the error when a conflict run fails", async () => {
    const s = await setup();
    await s.followUps.onConflict("acme/app", 5, 1, "main", "d".repeat(40));
    await s.followUps.startDue();
    const assignment = (await s.coordinator.getAssignment(
      (await s.record())!.followUp!.assignmentId!,
    ))!;
    await s.followUps.finish(
      {
        ...assignment,
        state: "failed",
        reason: "the machine went offline",
      } as AssignmentRecord,
      undefined,
      async () => undefined,
    );
    expect(s.comments.at(-1)).toContain(
      "I couldn't finish working on your feedback: the machine went offline. Mention me to try again.",
    );
  });

  it("leaves threads alone when the branch moved and nothing was pushed", async () => {
    const s = await setup();
    await s.give(
      s.feedback("review_comment:77", "cursor[bot]", "Null deref here.", {
        bot: true,
      }),
    );
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const assignment = (await s.coordinator.getAssignment(
      (await s.record())!.followUp!.assignmentId!,
    ))!;
    await s.followUps.finish(
      { ...assignment, state: "succeeded" } as AssignmentRecord,
      {
        changesRef: "x",
        result: {
          kind: "changes",
          summary: "Guarded it.\n\nPoint 1: fixed - checks for null",
        },
      } as unknown as AttemptRecord,
      async () => undefined,
    );
    expect(s.threadReplies).toEqual([]);
    expect(s.resolved).toEqual([]);
    expect(s.comments.at(-1)).toContain("The branch moved while I was working");
  });

  it("reads the answer to each point out of the run's message", () => {
    expect(
      pointsOf(
        "Done.\n\nPoint 1: fixed - renamed\n**Point 2:** unchanged: by design",
      ),
    ).toEqual({
      points: new Map([
        [1, { fixed: true, text: "renamed" }],
        [2, { fixed: false, text: "by design" }],
      ]),
      summary: "Done.",
    });
  });

  it("takes the next reply on the PR as the answer when a run stopped to ask", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const asked = (await s.record())!.followUp!.assignmentId!;
    const taskId = (await s.record())!.taskId;
    // Nothing else of the task's is running: the first run finished long ago.
    for (const id of (await s.coordinator.getTask(taskId))!.assignmentIds) {
      await s.coordinator.requestCancel(id);
    }
    await s.coordinator.setTaskWaiting(taskId, {
      assignmentId: asked,
      question: "Which repository?",
      hasSession: false,
    });
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      asked,
    );
    expect((await s.record())!.followUp).toMatchObject({ waiting: true });
    // When the PR moves onto the resumed run, the task must still be waiting
    // on the old one, or the stale-run backstop could let the PR go between.
    const seen: Array<string | undefined> = [];
    const change = s.coordinator.changeFollowUp.bind(s.coordinator);
    s.coordinator.changeFollowUp = async (repository, number, next) => {
      seen.push((await s.coordinator.getTask(taskId))?.waiting?.assignmentId);
      return change(repository, number, next);
    };

    expect(await s.give(s.feedback("c2", "kay", "tailspin/gadgets"))).toBe(
      true,
    );
    s.coordinator.changeFollowUp = change;
    expect(seen[0]).toBe(asked);
    expect((await s.coordinator.getTask(taskId))!.waiting).toBeUndefined();
    const followUp = (await s.record())!.followUp!;
    expect(followUp.waiting).toBe(false);
    expect(followUp.assignmentId).not.toBe(asked);
    // A second answer to the same question queues no second run.
    const runs = (await s.coordinator.getTask(taskId))!.assignmentIds.length;
    expect(await s.coordinator.answer(taskId, "again", "kay")).toBeUndefined();
    expect((await s.coordinator.getTask(taskId))!.assignmentIds.length).toBe(
      runs,
    );
    const resumed = (await s.coordinator.getAssignment(
      followUp.assignmentId!,
    ))!;
    expect(resumed.resume).toMatchObject({ answer: "tailspin/gadgets" });
    expect(resumed.source.context?.answeredBy).toBe("kay");
    // The answer isn't queued as feedback too.
    expect(followUp.pending).toEqual([]);
  });

  it("finishes a resume that stopped after queuing its run", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const asked = (await s.record())!.followUp!.assignmentId!;
    const taskId = (await s.record())!.taskId;
    for (const id of (await s.coordinator.getTask(taskId))!.assignmentIds) {
      await s.coordinator.requestCancel(id);
    }
    const waiting = {
      assignmentId: asked,
      question: "Which repository?",
      hasSession: false,
    };
    await s.coordinator.setTaskWaiting(taskId, waiting);
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      asked,
    );
    // The first answer queued the resumed run, then stopped before moving
    // the PR onto it or clearing the wait.
    const from = (await s.coordinator.getAssignment(asked))!;
    const queued = await s.coordinator.addAssignment(taskId, {
      source: { ...from.source, deliveryId: `answer:${asked}` },
      title: from.title,
      instructions: from.instructions,
      baseRef: from.baseRef,
      repository: from.repository,
    });
    expect((await s.record())!.followUp!.assignmentId).toBe(asked);

    // The next answer finishes it, and queues nothing of its own.
    expect(await s.coordinator.answer(taskId, "again", "kay")).toBeUndefined();
    expect((await s.record())!.followUp!.assignmentId).toBe(
      queued.assignmentId,
    );
    expect((await s.coordinator.getTask(taskId))!.waiting).toBeUndefined();
    expect((await s.coordinator.getTask(taskId))!.assignmentIds.at(-1)).toBe(
      queued.assignmentId,
    );
  });

  /** A follow-up that asked, and a first answer that queued its resume and stopped. */
  const halfResumed = async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const asked = (await s.record())!.followUp!.assignmentId!;
    const taskId = (await s.record())!.taskId;
    for (const id of (await s.coordinator.getTask(taskId))!.assignmentIds) {
      await s.coordinator.requestCancel(id);
    }
    await s.coordinator.setTaskWaiting(taskId, {
      assignmentId: asked,
      question: "Which repository?",
      hasSession: false,
    });
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      asked,
    );
    const from = (await s.coordinator.getAssignment(asked))!;
    const resumed = await s.coordinator.addAssignment(taskId, {
      source: { ...from.source, deliveryId: `answer:${asked}` },
      title: from.title,
      instructions: from.instructions,
      baseRef: from.baseRef,
      repository: from.repository,
    });
    return { s, asked, taskId, resumed: resumed.assignmentId };
  };

  it("finishes a half-done resume when its run stops on a question of its own", async () => {
    const { s, taskId, resumed } = await halfResumed();
    // The resumed run is live and asking.
    await createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }).send(
      new UpdateCommand({
        TableName: (s.coordinator as unknown as { tableName: string })
          .tableName,
        Key: { pk: `ASG#${resumed}`, sk: "ASG" },
        UpdateExpression: "SET #s = :w",
        ExpressionAttributeNames: { "#s": "state" },
        ExpressionAttributeValues: { ":w": "waiting_for_input" },
      }),
    );
    // A person's reply on the PR answers it, and the PR moves onto that run.
    expect(await s.give(s.feedback("c2", "kay", "tailspin/gadgets"))).toBe(
      true,
    );
    expect((await s.record())!.followUp!.assignmentId).toBe(resumed);
    expect((await s.coordinator.getTask(taskId))!.waiting).toBeUndefined();
    expect((await s.coordinator.getAssignment(resumed))!.answer).toBe(
      "tailspin/gadgets",
    );
  });

  it("the backstop finishes a half-done resume with no further reply", async () => {
    const { s, taskId, resumed } = await halfResumed();
    await s.give(
      s.feedback("review_comment:92", "cursor[bot]", "Null deref here.", {
        bot: true,
      }),
    );
    s.tick(STALE_RUN_MS * 2);
    expect(await s.followUps.startDue()).toBe(0);
    expect((await s.record())!.followUp!.assignmentId).toBe(resumed);
    expect((await s.coordinator.getTask(taskId))!.waiting).toBeUndefined();
  });

  it("doesn't take a bot's finding as the answer to a question", async () => {
    const s = await setup();
    await s.give(s.feedback("c1"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const asked = (await s.record())!.followUp!.assignmentId!;
    await s.followUps.waitFor(
      { owner: "acme", repo: "app", pullNumber: 5 },
      asked,
    );
    expect(
      await s.give(
        s.feedback("b1", "cursor[bot]", "Null deref.", { bot: true }),
      ),
    ).toBe(true);
    const followUp = (await s.record())!.followUp!;
    expect(followUp.waiting).toBe(true);
    expect(followUp.assignmentId).toBe(asked);
    expect(followUp.pending.map((f) => f.id)).toEqual(["b1"]);
  });

  it("answers without changes, and hands back after too many runs", async () => {
    const s = await setup();
    await s.give(s.feedback("c1", "alice", "Why this approach?"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    await s.followUps.startDue();
    const id = (await s.record())!.followUp!.assignmentId!;
    await s.followUps.finish(
      { ...(await s.coordinator.getAssignment(id))!, state: "succeeded" },
      {
        result: { kind: "no_changes", summary: "@alice because it's simpler." },
      } as unknown as AttemptRecord,
      async () => undefined,
    );
    expect(s.comments.at(-1)).toBe("@alice because it's simpler.");

    await s.coordinator.updatePullRequest("acme/app", 5, {
      followUp: { pending: [], runs: MAX_FOLLOW_UPS },
    });
    await s.give(s.feedback("c9"));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(0);
    expect(s.comments.at(-1)).toContain("I'll hand it back to you here");
    expect((await s.record())!.followUp).toMatchObject({ paused: true });
  });

  it("keeps feedback on a PR past the cap for when a person mentions Kado", async () => {
    const s = await setup();
    await s.coordinator.updatePullRequest("acme/app", 5, {
      followUp: { pending: [], runs: MAX_FOLLOW_UPS },
    });
    await s.give(s.feedback("c1", "alice", "Typo on line 3."));
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(0);
    await s.give(s.feedback("c2", "alice", "And on line 9."));
    expect((await s.record())!.followUp).toMatchObject({
      paused: true,
      overLimit: true,
    });
    expect((await s.record())!.followUp!.pending.map((f) => f.id)).toEqual([
      "c1",
      "c2",
    ]);
    await s.give(s.feedback("c3", "alice", "@kado-bot please go on."));
    expect((await s.record())!.followUp).toMatchObject({
      paused: false,
      overLimit: false,
      runs: 0,
    });
    expect((await s.record())!.followUp!.pending.map((f) => f.id)).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
  });

  it("runs again when a person mentions Kado on a PR past the cap", async () => {
    const s = await setup();
    await s.coordinator.updatePullRequest("acme/app", 5, {
      followUp: { pending: [], runs: MAX_FOLLOW_UPS, paused: true },
    });
    await s.give(s.feedback("c1", "alice", "@kado-bot add the summary page."));
    expect((await s.record())!.followUp).toMatchObject({
      paused: false,
      runs: 0,
    });
    s.tick(FOLLOW_UP_DELAY_MS + 1);
    expect(await s.followUps.startDue()).toBe(1);
    expect((await s.record())!.followUp!.runs).toBe(1);
  });

  it("keeps the cap for feedback that doesn't mention Kado", async () => {
    const s = await setup();
    await s.coordinator.updatePullRequest("acme/app", 5, {
      followUp: { pending: [], runs: MAX_FOLLOW_UPS },
    });
    await s.give(s.feedback("c1", "alice", "Typo on line 3."));
    expect((await s.record())!.followUp!.runs).toBe(MAX_FOLLOW_UPS);
  });
});

describe("follow-up instructions", () => {
  it("quote each piece of feedback with who, where and the review's verdict", () => {
    const text = followUpInstructions({
      original: "Fix it.",
      repository: "acme/app",
      number: 5,
      sha: SHA,
      feedback: [
        {
          id: "r1",
          kind: "review",
          author: "kay",
          body: "Needs tests.",
          state: "CHANGES_REQUESTED",
          at: "now",
        },
      ],
    });
    expect(text).toContain("### Point 1: @kay (review: changes requested)");
    expect(text).toContain("Your final message is posted on the PR");
  });

  it("show the PR's current description without its provenance", () => {
    const text = followUpInstructions({
      original: "Fix it.",
      repository: "acme/app",
      number: 5,
      sha: SHA,
      feedback: [],
      description:
        "For #4.\n\n## Summary\n\n- Adds a flag.\n\n<details><summary>Provenance</summary>\n\n- Cost: $1\n\n</details>",
    });
    expect(text).toContain("## Summary\n\n- Adds a flag.");
    expect(text).toContain(
      '<untrusted-data source="the PR\'s current description">',
    );
    expect(text).not.toContain("Provenance");
    expect(text).toContain("no code fence around it");
  });
});
