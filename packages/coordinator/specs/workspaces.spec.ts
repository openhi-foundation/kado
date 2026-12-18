import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RepositorySettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  carryOver,
  contextForPull,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  fixInstructions,
  followUpInstructions,
  LOCAL_AWS_CONFIG,
  onlyThisRepository,
  startDynamoDbLocal,
  GitHubDeliveryTarget,
  saveForAnswer,
  withWorkspaceLinks,
  withWorkspacePulls,
  type AssignmentRecord,
  type AttemptRecord,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubPublisher,
} from "../src";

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

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

describe("workspaces", () => {
  it("give code tasks the repository's related repositories, at their own bases", async () => {
    await createTable(dynamo.endpoint, "kado-workspaces");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspaces",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    await c.putRepository(
      "mercuryco/mercury",
      RepositorySettings.parse({
        related: [
          {
            repository: "tailspin/gadgets",
            note: "shared/ is synced from it",
          },
          { repository: "mercuryco/mercury" },
        ],
      }),
    );
    await c.putRepository(
      "tailspin/gadgets",
      RepositorySettings.parse({ base: "develop" }),
    );
    const task = (kind?: "converse") =>
      c.createTask({
        source: { kind: "github", deliveryId: `d-${kind ?? "code"}` },
        title: "Fix it",
        instructions: "Fix it.",
        repository: "mercuryco/mercury",
        ...(kind ? { kind } : {}),
      });
    const code = await c.getAssignment((await task()).assignmentId);
    expect(code?.workspace).toEqual([
      {
        repository: "tailspin/gadgets",
        baseRef: "develop",
        note: "shared/ is synced from it",
      },
    ]);
    const talk = await c.getAssignment((await task("converse")).assignmentId);
    expect(talk?.workspace).toBeUndefined();

    // A run on the other repository's PR is that repository's, with none.
    const { assignmentId } = await c.addAssignment(code!.taskId, {
      source: { kind: "github", deliveryId: "d-follow" },
      title: "Fix it",
      instructions: "Feedback.",
      baseRef: "abc",
      repository: "tailspin/gadgets",
      workspace: [],
    });
    const follow = await c.getAssignment(assignmentId);
    expect(follow?.repository).toBe("tailspin/gadgets");
    expect(follow?.workspace).toBeUndefined();
  });

  it("remember a task's PRs in other repositories, once each", async () => {
    await createTable(dynamo.endpoint, "kado-workspace-prs");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspace-prs",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const { taskId } = await c.createTask({
      source: { kind: "github", deliveryId: "d-prs" },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "example/app",
    });
    const other = "https://github.example.com/example/lib/pull/7";
    await c.addWorkspacePullRequests(taskId, [other]);
    await c.addWorkspacePullRequests(taskId, [other]);
    await c.addWorkspacePullRequests(taskId, []);
    expect((await c.getTask(taskId))?.workspacePullRequests).toEqual([other]);
  });

  it("give a fix run the related repositories, even on a task from before they were set", async () => {
    await createTable(dynamo.endpoint, "kado-workspaces-late");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspaces-late",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const { taskId, assignmentId } = await c.createTask({
      source: { kind: "github", deliveryId: "d-old" },
      title: "Move the pin",
      instructions: "Move the pin.",
      repository: "tailspin/toys",
    });
    expect((await c.getAssignment(assignmentId))?.workspace).toBeUndefined();

    await c.putRepository(
      "tailspin/toys",
      RepositorySettings.parse({
        related: [{ repository: "gizmo/gizmos", note: "synced in" }],
      }),
    );
    const gadgets = {
      repository: "gizmo/gizmos",
      baseRef: "HEAD",
      note: "synced in",
    };
    // A fix run names no other repositories; the related one comes anyway.
    const fix = await c.addAssignment(taskId, {
      source: { kind: "github", deliveryId: "d-fix" },
      title: "Move the pin",
      instructions: "Checks failed.",
      baseRef: "abc",
      repository: "tailspin/toys",
      workspace: [],
    });
    expect((await c.getAssignment(fix.assignmentId))?.workspace).toEqual([
      gadgets,
    ]);

    // One already named keeps its own base, and isn't added twice.
    const named = await c.addAssignment(taskId, {
      source: { kind: "github", deliveryId: "d-answer" },
      title: "Move the pin",
      instructions: "Answered.",
      baseRef: "abc",
      workspace: [{ ...gadgets, baseRef: "saved" }],
    });
    expect((await c.getAssignment(named.assignmentId))?.workspace).toEqual([
      { ...gadgets, baseRef: "saved" },
    ]);
  });

  it("start a task's later runs from the base its repository uses now", async () => {
    await createTable(dynamo.endpoint, "kado-workspaces-base");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspaces-base",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const context = { owner: "acme", repo: "web", defaultBranch: "main" };
    const { taskId } = await c.createTask({
      source: { kind: "github", deliveryId: "d-start", context },
      title: "Build the page",
      instructions: "Build it.",
      repository: "acme/web",
      baseRef: "main",
    });
    // The repository moves to another base.
    await c.putRepository(
      "acme/web",
      RepositorySettings.parse({ base: "develop" }),
    );
    const retry = await c.addAssignment(taskId, {
      source: { kind: "github", deliveryId: "d-retry", context },
      title: "Build the page",
      instructions: "Build it.",
      baseRef: "main",
    });
    const run = await c.getAssignment(retry.assignmentId);
    expect(run?.baseRef).toBe("develop");
    // Its PR targets the new base too.
    expect(run?.source.context?.defaultBranch).toBe("develop");

    // Saved work or a PR head is a commit, and stays as it is.
    const answered = await c.addAssignment(taskId, {
      source: { kind: "github", deliveryId: "d-answer", context },
      title: "Build the page",
      instructions: "Answered.",
      baseRef: "abc123",
    });
    expect((await c.getAssignment(answered.assignmentId))?.baseRef).toBe(
      "abc123",
    );
  });

  it("tell a run on a PR that only the PR's repository changes", () => {
    const fix = fixInstructions({
      original: "Move the pin.",
      repository: "tailspin/toys",
      number: 17,
      sha: "abc1234",
      checks: [],
      canRerun: false,
    });
    const follow = followUpInstructions({
      original: "Move the pin.",
      repository: "tailspin/toys",
      number: 17,
      sha: "abc1234",
      feedback: [],
    });
    for (const text of [fix, follow]) {
      expect(text).toContain(onlyThisRepository("tailspin/toys"));
    }
  });

  it("move a PR's run to its own repository, without the other's issue", () => {
    const source = {
      kind: "github",
      deliveryId: "d",
      context: {
        owner: "mercuryco",
        repo: "mercury",
        installationId: 1,
        issueNumber: 7,
        issueNodeId: "I_7",
        defaultBranch: "develop",
      },
    };
    expect(
      contextForPull(source, "tailspin/gadgets", 2, { pullNumber: 9 }),
    ).toEqual({
      owner: "tailspin",
      repo: "gadgets",
      installationId: 2,
      defaultBranch: "develop",
      pullNumber: 9,
    });
    expect(
      contextForPull(source, "mercuryco/mercury", 1, { pullNumber: 5 }),
    ).toMatchObject({ issueNumber: 7, pullNumber: 5 });
  });

  it("say where the other PRs are in the status", () => {
    const others = [{ ref: "tailspin/gadgets#9", url: "https://x/9" }];
    expect(
      withWorkspacePulls(
        "<!-- kado:status -->\nDone, no changes were needed.",
        others,
      ),
    ).toContain(
      "Opened draft PRs in the other repositories: [tailspin/gadgets#9](https://x/9).",
    );
    expect(
      withWorkspacePulls(
        "<!-- kado:status -->\nOpened draft PR #5.\n\n> did it",
        others,
      ),
    ).toContain(
      "Opened draft PR #5.\nAlso changed: [tailspin/gadgets#9](https://x/9).",
    );
  });

  it("save every repository's work when a run stops to ask, and continue each from it", async () => {
    await createTable(dynamo.endpoint, "kado-workspaces-ask");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspaces-ask",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const { taskId, assignmentId } = await c.createTask({
      source: {
        kind: "github",
        deliveryId: "d-ask",
        context: { owner: "mercuryco", repo: "mercury", installationId: 1 },
      },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "mercuryco/mercury",
      workspace: [
        { repository: "tailspin/gadgets", baseRef: "develop", note: "" },
      ],
    });
    await c.requestCancel(assignmentId);
    const pushed: Array<{ repo: string; branch: string; changesRef?: string }> =
      [];
    const publisher = {
      pushWork: async (
        context: { repo: string },
        _a: unknown,
        branch: string,
        changesRef?: string,
      ) => {
        pushed.push({ repo: context.repo, branch, changesRef });
        return changesRef
          ? { sha: "g".repeat(40), baseSha: "b".repeat(40) }
          : { sha: "m".repeat(40), baseSha: "a".repeat(40) };
      },
      contextFor: async (repository: string) => ({
        owner: repository.split("/")[0],
        repo: repository.split("/")[1],
      }),
    } as unknown as GitHubPublisher;
    const assignment = (await c.getAssignment(
      assignmentId,
    )) as AssignmentRecord;
    await saveForAnswer(
      c,
      publisher,
      { owner: "mercuryco", repo: "mercury" } as never,
      assignment,
      attemptWith({
        changesRef: "primary.json",
        workspaceChanges: [
          {
            repository: "tailspin/gadgets",
            changesRef: "gadgets.json",
            commitsRef: "gadgets.commits",
            baseSha: "b".repeat(40),
            headSha: "g".repeat(40),
            branch: "kado/gadgets",
          },
        ],
        result: { kind: "needs_input", summary: "Question: which?" },
      }),
    );
    expect(pushed).toEqual([
      { repo: "mercury", branch: `kado/wip/${taskId}`, changesRef: undefined },
      {
        repo: "gadgets",
        branch: `kado/wip/${taskId}`,
        changesRef: "gadgets.json",
      },
    ]);
    expect((await c.getTask(taskId))?.waiting?.workspace).toEqual([
      {
        repository: "tailspin/gadgets",
        fromSha: "g".repeat(40),
        diffBase: "b".repeat(40),
      },
    ]);

    expect(await c.answer(taskId, "this one")).toBe("resumed");
    const next = (await c.getTask(taskId))!.assignmentIds.at(-1)!;
    const resumed = await c.getAssignment(next);
    expect(resumed?.baseRef).toBe("m".repeat(40));
    expect(resumed?.workspace).toEqual([
      {
        repository: "tailspin/gadgets",
        baseRef: "g".repeat(40),
        note: "",
        diffBase: "b".repeat(40),
      },
    ]);
  });

  it("ask a fix run's question on a workspace repository's PR, where the reply answers it", async () => {
    await createTable(dynamo.endpoint, "kado-workspaces-fix");
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName: "kado-workspaces-fix",
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    const context = {
      installationId: 2,
      owner: "tailspin",
      repo: "gadgets",
      defaultBranch: "develop",
      pullNumber: 9,
      headRef: "fix/x",
      headSha: "c".repeat(40),
      fixRun: 1,
    };
    const { taskId, assignmentId } = await c.createTask({
      source: { kind: "github", deliveryId: "d-fix", context },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "tailspin/gadgets",
    });
    await c.putPullRequest({
      repository: "tailspin/gadgets",
      number: 9,
      taskId,
      installationId: 2,
    });
    const posted: Array<string> = [];
    const target = new GitHubDeliveryTarget(
      {
        servesRepository: () => true,
        request: async (_i: number, method: string, path: string) => {
          if (method === "POST") posted.push(path);
          return { id: 1 };
        },
      } as unknown as GitHubApp,
      c,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    await target.deliver({
      outboxId: "o-fix",
      taskId,
      assignmentId,
      state: "waiting_for_input",
      detail: { question: "Rerun or fix?" },
      source: { kind: "github", deliveryId: "d-fix", context },
    } as never);
    expect(posted).toEqual(["/repos/tailspin/gadgets/issues/9/comments"]);
    expect(
      (await c.getPullRequest("tailspin/gadgets", 9))?.followUp?.waiting,
    ).toBe(true);

    // The answer continues the fix as a new run, and the PR's fix waits on
    // that run, so its changes get pushed.
    await c.updatePullRequest("tailspin/gadgets", 9, {
      fix: {
        sha: "c".repeat(40),
        state: "working",
        runs: 1,
        reruns: 0,
        pushed: [],
        assignmentId,
      },
    });
    await c.requestCancel(assignmentId);
    await c.setTaskWaiting(taskId, {
      assignmentId,
      question: "Rerun or fix?",
      hasSession: false,
    });
    expect(await c.answer(taskId, "fix it", "dana")).toBe("resumed");
    const resumed = (await c.getTask(taskId))!.assignmentIds.at(-1)!;
    expect(resumed).not.toBe(assignmentId);
    expect(
      (await c.getPullRequest("tailspin/gadgets", 9))?.fix?.assignmentId,
    ).toBe(resumed);
  });

  it("say on Slack when only the other repositories changed", () => {
    const others = [{ ref: "tailspin/gadgets#9", url: "https://x/9" }];
    expect(
      withWorkspaceLinks("Done, no changes were needed.", others, true),
    ).toBe(
      "Opened draft PRs in the other repositories: <https://x/9|tailspin/gadgets#9>.",
    );
    expect(withWorkspaceLinks("Draft PR #4 is open.", others, false)).toBe(
      "Draft PR #4 is open. Also: <https://x/9|tailspin/gadgets#9>.",
    );
    expect(withWorkspaceLinks("Canceled.", [], false)).toBe("Canceled.");
  });

  it("keep earlier saved work in repositories a handed-back attempt didn't save again", () => {
    const at = (repository: string, headSha: string) => ({
      repository,
      headSha,
      baseSha: "b",
      commitsRef: `${repository}.bundle`,
    });
    expect(
      carryOver(
        [at("mercuryco/mercury", "new")],
        [at("mercuryco/mercury", "old"), at("tailspin/gadgets", "kept")],
      ),
    ).toEqual([at("mercuryco/mercury", "new"), at("tailspin/gadgets", "kept")]);
    expect(carryOver([], undefined)).toEqual([]);
  });
});
