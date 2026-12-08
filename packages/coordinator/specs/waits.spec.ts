import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  actionTools,
  Coordinator,
  createDocumentClient,
  createTable,
  DependencyWaits,
  FileArtifactStore,
  GitHubDeliveryTarget,
  GitHubIntegration,
  LOCAL_AWS_CONFIG,
  notesOf,
  startDynamoDbLocal,
  waitRefsOf,
  type AssistantContext,
  type AssistantGitHub,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubBoards,
  type WaitingRecord,
} from "../src";

let dynamo: DynamoDbLocal;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const SUMMARY = [
  "Both prerequisites are still open, so I changed nothing.",
  "",
  "Waiting on: #11, gizmo/gizmos#92 and https://github.com/tailspin/toys/pull/17",
].join("\n");

/** Issues and PRs as GitHub answers for them, by `owner/repo#N`. */
type Issues = Record<
  string,
  { state: string; state_reason?: string; merged?: boolean; pr?: boolean }
>;

const fakeApp = (issues: Issues, failPosts = { count: 0 }) => {
  const posted: Array<{ method: string; path: string; body?: unknown }> = [];
  const app = {
    serves: () => true,
    servesRepository: (owner: string) => owner !== "elsewhere",
    installationFor: async () => 7,
    request: async (
      _installation: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const m = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
      if (method === "GET" && m) {
        const found = issues[`${m[1]}/${m[2]}#${m[3]}`];
        if (!found) throw new Error("404 Not Found");
        return {
          state: found.state,
          state_reason: found.state_reason ?? null,
          ...(found.pr
            ? { pull_request: { merged_at: found.merged ? "now" : null } }
            : {}),
        };
      }
      if (method === "POST" && failPosts.count > 0) {
        failPosts.count--;
        throw new Error("502 Bad Gateway");
      }
      posted.push({ method, path, body });
      return { id: 900 + posted.length };
    },
  } as unknown as GitHubApp;
  return { app, posted };
};

/** The parts of the coordinator waits use, kept in memory. */
const fakeCoordinator = (waiting: WaitingRecord | undefined) => {
  const rows = new Set<string>();
  const answers: Array<{ taskId: string; text: string; by?: string }> = [];
  const claimed = new Set<string>();
  const task = {
    taskId: "tsk_1",
    waiting,
    source: { context: { owner: "tailspin" } },
  };
  const room = { used: 0, limit: 4 };
  const coordinator = {
    drinking: async () => room,
    markWaitLanded: async () => {
      if (task.waiting) task.waiting = { ...task.waiting, landed: true };
    },
    getTask: async () => task,
    answer: async (taskId: string, text: string, by?: string) => {
      if (!task.waiting) return undefined;
      answers.push({ taskId, text, by });
      task.waiting = undefined;
      return "resumed";
    },
    putWaitOn: async (ref: string, taskId: string) => {
      rows.add(`${ref}|${taskId}`);
    },
    waitersOn: async (ref: string) =>
      [...rows]
        .filter((r) => r.startsWith(`${ref}|`))
        .map((r) => r.split("|")[1]),
    listWaitOns: async () =>
      [...rows].map((r) => ({ ref: r.split("|")[0], taskId: r.split("|")[1] })),
    removeWaitOn: async (ref: string, taskId: string) => {
      rows.delete(`${ref}|${taskId}`);
    },
    claimEvent: async (source: string, id: string) => {
      const k = `${source}:${id}`;
      if (claimed.has(k)) return false;
      claimed.add(k);
      return true;
    },
    releaseEvent: async (source: string, id: string) => {
      claimed.delete(`${source}:${id}`);
    },
    getAssignment: async () => ({
      assignmentId: "asg_1",
      source: {
        context: {
          owner: "tailspin",
          repo: "toys",
          installationId: 7,
          issueNumber: 13,
          requestedBy: "drake",
        },
      },
    }),
  };
  return {
    coordinator: coordinator as unknown as Coordinator,
    rows,
    answers,
    task,
    room,
  };
};

const ON = ["tailspin/toys#11", "gizmo/gizmos#92", "tailspin/toys#17"];

const waitingOn = (on: Array<string>): WaitingRecord => ({
  assignmentId: "asg_1",
  question: "I'm waiting on them to land.",
  hasSession: false,
  on,
});

describe("Waiting on lines", () => {
  it("name issues and PRs in any form, in the task's repository by default", () => {
    expect(waitRefsOf(SUMMARY, "tailspin/toys")).toEqual(ON);
    expect(waitRefsOf("No waiting here, see #4.", "acme/app")).toEqual([]);
  });

  it("stay out of the summary people see", () => {
    expect(notesOf(SUMMARY).summary).toBe(
      "Both prerequisites are still open, so I changed nothing.",
    );
  });
});

describe("wait records", () => {
  it("find a closed issue's waiting tasks, and go when settled", async () => {
    const tableName = "kado-waits-1";
    await createTable(dynamo.endpoint, tableName);
    const c = new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: dynamo.endpoint,
      }),
      tableName,
      artifacts: new FileArtifactStore(
        await mkdtemp(join(tmpdir(), "kado-art-")),
      ),
    });
    await c.putWaitOn("Tailspin/Toys#11", "tsk_a");
    await c.putWaitOn("tailspin/toys#11", "tsk_b");
    await c.putWaitOn("gizmo/gizmos#92", "tsk_a");
    expect((await c.waitersOn("tailspin/toys#11")).sort()).toEqual([
      "tsk_a",
      "tsk_b",
    ]);
    await c.removeWaitOn("tailspin/toys#11", "tsk_a");
    expect(await c.waitersOn("tailspin/toys#11")).toEqual(["tsk_b"]);
    expect(await c.listWaitOns()).toHaveLength(2);
  });
});

describe("dependency waits", () => {
  it("keep waiting while anything is open, and carry on once all have landed", async () => {
    const issues: Issues = {
      "tailspin/toys#11": { state: "closed", state_reason: "completed" },
      "gizmo/gizmos#92": { state: "open" },
      "tailspin/toys#17": { state: "closed", pr: true, merged: true },
    };
    const { app } = fakeApp(issues);
    const f = fakeCoordinator(waitingOn(ON));
    for (const ref of ON) await f.coordinator.putWaitOn(ref, "tsk_1");
    const waits = new DependencyWaits(app, f.coordinator, () => undefined);

    expect(await waits.onClosed("tailspin/toys#11")).toBe(0);
    expect(f.answers).toEqual([]);

    issues["gizmo/gizmos#92"] = {
      state: "closed",
      state_reason: "completed",
    };
    expect(await waits.onClosed("gizmo/gizmos#92")).toBe(1);
    expect(f.answers).toEqual([
      {
        taskId: "tsk_1",
        text: "tailspin/toys#11, gizmo/gizmos#92 and tailspin/toys#17 have landed. Start from the latest base branch and carry on with the task.",
        by: undefined,
      },
    ]);
    // Nothing left to watch.
    expect(f.rows.size).toBe(0);
  });

  it("wait for room in the working column once everything has landed", async () => {
    const { app } = fakeApp({ "tailspin/toys#11": { state: "closed" } });
    const { coordinator, answers, room, task } = fakeCoordinator(
      waitingOn(["tailspin/toys#11"]),
    );
    const waits = new DependencyWaits(app, coordinator);
    room.used = 4;
    expect(await waits.settle("tsk_1")).toBe("waiting");
    expect(answers).toEqual([]);
    expect(task.waiting?.landed).toBe(true);

    // Landed is final: the quick pass asks GitHub nothing more, and work
    // this pass already resumed counts against the room.
    const quiet = new DependencyWaits(fakeApp({}).app, coordinator);
    room.used = 3;
    expect(await quiet.settle("tsk_1", [], new Map([["tailspin", 1]]))).toBe(
      "waiting",
    );
    const started = new Map<string, number>();
    expect(await quiet.settle("tsk_1", [], started)).toBe("resumed");
    expect(started.get("tailspin")).toBe(1);
  });

  it("ask a person, once, when something closes without landing", async () => {
    const { app, posted } = fakeApp({
      "tailspin/toys#11": { state: "closed", state_reason: "not_planned" },
      "gizmo/gizmos#92": { state: "open" },
      "tailspin/toys#17": { state: "closed", pr: true, merged: false },
    });
    const f = fakeCoordinator(waitingOn(ON));
    for (const ref of ON) await f.coordinator.putWaitOn(ref, "tsk_1");
    const waits = new DependencyWaits(app, f.coordinator, () => undefined);

    expect(await waits.settle("tsk_1", ON)).toBe("asked");
    expect(await waits.settle("tsk_1", ON)).toBe("asked");
    expect(posted).toEqual([
      {
        method: "POST",
        path: "/repos/tailspin/toys/issues/13/comments",
        body: {
          body: "@drake tailspin/toys#11 and tailspin/toys#17 closed without landing. Should I go ahead without them, or wait for something else?\n\nReply here and I'll carry on.",
        },
      },
    ]);
    // The question stays for a person: no answer of Kado's own.
    expect(f.answers).toEqual([]);
    expect(f.rows.size).toBe(0);
  });

  it("keep watching when asking fails, and ask on the next try", async () => {
    const failPosts = { count: 1 };
    const { app, posted } = fakeApp(
      {
        "tailspin/toys#11": {
          state: "closed",
          state_reason: "not_planned",
        },
      },
      failPosts,
    );
    const f = fakeCoordinator(waitingOn(["tailspin/toys#11"]));
    await f.coordinator.putWaitOn("tailspin/toys#11", "tsk_1");
    const waits = new DependencyWaits(app, f.coordinator, () => undefined);
    await expect(waits.onClosed("tailspin/toys#11")).rejects.toThrow("502");
    expect(f.rows.size).toBe(1);
    expect(await waits.sweep()).toBe(1);
    expect(posted).toHaveLength(1);
    expect(f.rows.size).toBe(0);
  });

  it("leave the rows to whoever is asking, when two settle at once", async () => {
    const failPosts = { count: 1 };
    const { app, posted } = fakeApp(
      {
        "tailspin/toys#11": {
          state: "closed",
          state_reason: "not_planned",
        },
      },
      failPosts,
    );
    const f = fakeCoordinator(waitingOn(["tailspin/toys#11"]));
    await f.coordinator.putWaitOn("tailspin/toys#11", "tsk_1");
    const waits = new DependencyWaits(app, f.coordinator, () => undefined);
    // The webhook's settle asks and fails; the sweep's, alongside it, loses
    // the claim and must keep the rows.
    const [webhook, sweep] = await Promise.allSettled([
      waits.settle("tsk_1", ["tailspin/toys#11"]),
      waits.settle("tsk_1", ["tailspin/toys#11"]),
    ]);
    expect(webhook.status).toBe("rejected");
    expect(sweep).toMatchObject({ status: "fulfilled", value: "asked" });
    expect(f.rows.size).toBe(1);
    expect(await waits.sweep()).toBe(1);
    expect(posted).toHaveLength(1);
    expect(f.rows.size).toBe(0);
  });

  it("let go of a task a person already answered", async () => {
    const { app } = fakeApp({});
    const f = fakeCoordinator(undefined);
    await f.coordinator.putWaitOn("tailspin/toys#11", "tsk_1");
    const waits = new DependencyWaits(app, f.coordinator, () => undefined);
    expect(await waits.sweep()).toBe(1);
    expect(f.rows.size).toBe(0);
  });

  it("can't see what's outside the organizations it serves", async () => {
    const { app } = fakeApp({});
    const waits = new DependencyWaits(
      app,
      fakeCoordinator(undefined).coordinator,
      () => undefined,
    );
    expect(await waits.stateOf("elsewhere/app#1")).toBe("unknown");
    expect(await waits.stateOf("acme/app#404")).toBe("unknown");
  });
});

describe("delivering a run that waits", () => {
  it("waits for a reply, not for its own issue to land", async () => {
    const { app, posted } = fakeApp({
      "tailspin/toys#13": { state: "open" },
    });
    let waiting: WaitingRecord | undefined;
    const rows: Array<string> = [];
    const moved: Array<[string, string]> = [];
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => ({
          assignmentId: "asg_1",
          taskId: "tsk_1",
          state: "succeeded",
          currentAttemptId: "att_1",
          instructions: "Move the site. Wait for Alice's go-ahead.",
          source: { context: {} },
        }),
        getAttempt: async () => ({
          attemptId: "att_1",
          result: {
            kind: "no_changes",
            summary:
              "The card says to wait for Alice's go-ahead, so I haven't started.\n\nWaiting on: tailspin/toys#13",
          },
        }),
        getTask: async () => ({
          taskId: "tsk_1",
          assignmentIds: ["asg_1"],
          waiting,
        }),
        setTaskWaiting: async (_t: string, w: WaitingRecord) => {
          waiting = w;
        },
        setTaskReply: async () => true,
        putWaitOn: async (ref: string) => {
          rows.push(ref);
        },
        waitersOn: async () => [],
        removeWaitOn: async () => undefined,
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
      {
        move: async (contentId: string, state: string) => {
          moved.push([contentId, state]);
        },
        unmovable: async () => [],
        blockedLabel: async () => undefined,
      } as unknown as GitHubBoards,
    );
    await target.deliver({
      outboxId: "o",
      taskId: "tsk_1",
      assignmentId: "asg_1",
      state: "succeeded",
      source: {
        kind: "github",
        context: {
          installationId: 7,
          owner: "tailspin",
          repo: "toys",
          defaultBranch: "main",
          issueNumber: 13,
          issueNodeId: "I_13",
        },
      },
    } as never);
    expect(rows).toEqual([]);
    expect(waiting?.on).toBeUndefined();
    expect(waiting?.question).toBe(
      "this card says to wait for a go-ahead here before I start.",
    );
    const body = JSON.stringify(posted.map((p) => p.body));
    expect(body).toContain("Waiting for an answer");
    expect(body).not.toContain("Waiting on tailspin/toys#13");
    // No blocked column on its board: the card stays, and gets no label.
    expect(moved).toEqual([]);
    expect(posted.some((p) => p.path.endsWith("/labels"))).toBe(false);
  });

  it("moves a card waiting on a person to the blocked column, with the label", async () => {
    const { app, posted } = fakeApp({});
    let waiting: WaitingRecord | undefined;
    const moved: Array<[string, string]> = [];
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => ({
          assignmentId: "asg_1",
          taskId: "tsk_1",
          state: "succeeded",
          currentAttemptId: "att_1",
          instructions: "Fix the form.",
          source: { context: {} },
        }),
        getAttempt: async () => ({
          attemptId: "att_1",
          result: {
            kind: "needs_input",
            summary: "Which captcha should the form use?",
            question: "Which captcha should the form use?",
          },
        }),
        getTask: async () => ({
          taskId: "tsk_1",
          assignmentIds: ["asg_1"],
          waiting,
        }),
        setTaskWaiting: async (_t: string, w: WaitingRecord) => {
          waiting = w;
        },
        setTaskReply: async () => true,
        putWaitOn: async () => undefined,
        waitersOn: async () => [],
        removeWaitOn: async () => undefined,
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
      {
        move: async (contentId: string, state: string) => {
          moved.push([contentId, state]);
        },
        unmovable: async () => [],
        blockedLabel: async () => "blocked",
      } as unknown as GitHubBoards,
    );
    await target.deliver({
      outboxId: "o",
      taskId: "tsk_1",
      assignmentId: "asg_1",
      state: "succeeded",
      source: {
        kind: "github",
        context: {
          installationId: 7,
          owner: "tailspin",
          repo: "toys",
          defaultBranch: "main",
          issueNumber: 13,
          issueNodeId: "I_13",
        },
      },
    } as never);
    expect(waiting?.question).toBeDefined();
    expect(moved).toEqual([["I_13", "blocked"]]);
    expect(
      posted.find((p) => p.path === "/repos/tailspin/toys/issues/13/labels"),
    ).toEqual({
      method: "POST",
      path: "/repos/tailspin/toys/issues/13/labels",
      body: { labels: ["blocked"] },
    });
  });

  it("says what it waits on instead of Done, and remembers it", async () => {
    const { app, posted } = fakeApp({
      "tailspin/toys#11": { state: "open" },
      "gizmo/gizmos#92": { state: "open" },
      "tailspin/toys#17": { state: "open", pr: true },
    });
    let waiting: WaitingRecord | undefined;
    const assignmentIds = ["asg_1"];
    const rows: Array<string> = [];
    const moved: Array<[string, string]> = [];
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => ({
          assignmentId: "asg_1",
          taskId: "tsk_1",
          state: "succeeded",
          currentAttemptId: "att_1",
          source: { context: {} },
        }),
        getAttempt: async () => ({
          attemptId: "att_1",
          result: { kind: "no_changes", summary: SUMMARY },
        }),
        getTask: async () => ({ taskId: "tsk_1", assignmentIds, waiting }),
        setTaskWaiting: async (_t: string, w: WaitingRecord) => {
          waiting = w;
        },
        setTaskReply: async () => true,
        putWaitOn: async (ref: string) => {
          rows.push(ref);
        },
        waitersOn: async () => [],
        removeWaitOn: async () => undefined,
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
      {
        move: async (contentId: string, state: string) => {
          moved.push([contentId, state]);
        },
        unmovable: async () => [],
        blockedLabel: async () => undefined,
      } as unknown as GitHubBoards,
    );
    const delivered = {
      outboxId: "o",
      taskId: "tsk_1",
      assignmentId: "asg_1",
      state: "succeeded",
      source: {
        kind: "github",
        context: {
          installationId: 7,
          owner: "tailspin",
          repo: "toys",
          defaultBranch: "main",
          issueNumber: 13,
          issueNodeId: "I_13",
        },
      },
    } as never;
    await target.deliver(delivered);
    expect(waiting).toMatchObject({ assignmentId: "asg_1", on: ON });
    expect(rows).toEqual(ON);
    const status = posted.find((p) => p.method === "POST")!;
    expect(status.path).toBe("/repos/tailspin/toys/issues/13/comments");
    const body = (status.body as { body: string }).body;
    expect(body).toContain(
      "Waiting on tailspin/toys#11, gizmo/gizmos#92 and tailspin/toys#17. I'll carry on when they've all landed",
    );
    expect(body).not.toContain("Done");
    expect(body).not.toContain("Waiting on:");
    // The card waits back in the ready column.
    expect(moved).toEqual([["I_13", "ready"]]);

    // It landed and the task carried on; a late redelivery of this run
    // leaves it alone.
    waiting = undefined;
    rows.length = 0;
    assignmentIds.push("asg_2");
    const before = posted.length;
    await target.deliver(delivered);
    expect(waiting).toBeUndefined();
    expect(rows).toEqual([]);
    expect(posted).toHaveLength(before);
  });
});

describe("waiting from a conversation", () => {
  const setup = (
    opts: {
      running?: boolean;
      noTask?: boolean;
      states?: Record<string, string>;
      settles?: string;
    } = {},
  ) => {
    const { coordinator, rows, task } = fakeCoordinator(undefined);
    const fake = coordinator as unknown as Record<string, unknown>;
    const task2 = task as { taskId: string; assignmentIds?: Array<string> };
    task2.assignmentIds = ["asg_1"];
    fake.taskForConversation = async (conversation: string) =>
      opts.noTask || conversation !== "github:I_14" ? undefined : task;
    fake.activeAssignment = async () =>
      opts.running ? { assignmentId: "asg_1" } : undefined;
    fake.setTaskWaiting = async (_t: string, w: WaitingRecord) => {
      task.waiting = w;
    };
    const github = {
      visibleOwner: () => undefined,
      requireRole: async () => undefined,
      issue: async (ref: string) => ({
        node_id: `I_${ref.split("#")[1]}`,
        state: "open",
      }),
    } as unknown as AssistantGitHub;
    const settled: Array<{ taskId: string; refs: ReadonlyArray<string> }> = [];
    const shelved: Array<string> = [];
    const tool = actionTools({
      github,
      proposals: {} as never,
      coordinator,
      waits: {
        settle: async (taskId, refs = []) => {
          settled.push({ taskId, refs });
          return (opts.settles ?? "waiting") as "waiting";
        },
        stateOf: async (ref) =>
          (opts.states?.[ref] ?? "open") as "open" | "unknown",
      },
      shelve: async (contentId) => {
        shelved.push(contentId);
      },
    }).find((t) => t.spec.name === "wait_for")!;
    const c = {
      team: "T",
      channel: "C",
      threadTs: "1",
      user: "U",
      userName: "Alice",
      login: "drake",
      owners: ["tailspin", "gizmo"],
      surface: "github",
    } as unknown as AssistantContext;
    return { tool, c, task, rows, settled, shelved };
  };

  it("holds the work until what it names lands, instead of promising it", async () => {
    const { tool, c, task, rows, settled, shelved } = setup();
    const result = await tool.run(
      {
        item: "tailspin/toys#14",
        on: ["#11", "gizmo/gizmos#92"],
        then: "build the Slack member sync",
      },
      c,
    );
    const on = ["tailspin/toys#11", "gizmo/gizmos#92"];
    expect(task.waiting).toMatchObject({ assignmentId: "asg_1", on });
    expect(task.waiting?.question).toContain("build the Slack member sync");
    expect([...rows].sort()).toEqual(on.map((r) => `${r}|tsk_1`).sort());
    expect(shelved).toEqual(["I_14"]);
    expect(settled).toEqual([{ taskId: "tsk_1", refs: on }]);
    expect(result).toMatchObject({ waiting: on });
  });

  it("watches the new list afresh when it was waiting on something that landed", async () => {
    const { tool, c, task } = setup();
    task.waiting = { ...waitingOn(["tailspin/toys#9"]), landed: true };
    await tool.run({ item: "tailspin/toys#14", on: ["#11"] }, c);
    expect(task.waiting).toMatchObject({ on: ["tailspin/toys#11"] });
    expect(task.waiting?.landed).toBeUndefined();
  });

  it("refuses while a run is going, or with no work to hold", async () => {
    const running = setup({ running: true });
    await expect(
      running.tool.run({ item: "tailspin/toys#14", on: ["#11"] }, running.c),
    ).rejects.toThrow("right now");
    expect(running.task.waiting).toBeUndefined();
    const none = setup({ noTask: true });
    await expect(
      none.tool.run({ item: "tailspin/toys#14", on: ["#11"] }, none.c),
    ).rejects.toThrow("start_work");
  });

  it("won't wait on what it can't see, and says when something already closed without landing", async () => {
    const hidden = setup({ states: { "elsewhere/x#1": "unknown" } });
    await expect(
      hidden.tool.run(
        { item: "tailspin/toys#14", on: ["elsewhere/x#1"] },
        hidden.c,
      ),
    ).rejects.toThrow("can't see elsewhere/x#1");
    expect(hidden.task.waiting).toBeUndefined();

    const dropped = setup({ settles: "asked" });
    const result = await dropped.tool.run(
      { item: "tailspin/toys#14", on: ["#11"] },
      dropped.c,
    );
    expect(result).toMatchObject({ notWaiting: ["tailspin/toys#11"] });
  });
});

describe("assigned while waiting", () => {
  it("goes ahead with the saved work instead of starting a second task", async () => {
    const { coordinator, answers } = fakeCoordinator(
      waitingOn(["tailspin/toys#11"]),
    );
    (coordinator as unknown as Record<string, unknown>).taskForConversation =
      async () => coordinator.getTask("tsk_1");
    const app = {
      installationFor: async () => 7,
      request: async (_i: number, _m: string, path: string) =>
        path.endsWith("/issues/14")
          ? { number: 14, node_id: "I_14", state: "open", title: "t", body: "" }
          : { full_name: "tailspin/toys", default_branch: "main" },
    } as unknown as GitHubApp;
    const integration = new GitHubIntegration(
      app,
      "secret",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coordinator,
    );
    expect(
      await integration.workOnIssue({
        repository: "tailspin/toys",
        number: 14,
        requestedBy: "drake",
      }),
    ).toEqual({ taskId: "tsk_1" });
    expect(answers).toHaveLength(1);
    expect(answers[0].text).toContain("go ahead now");
    expect(answers[0].by).toBe("drake");
  });
});
