import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVED_PROMPT,
  PLAN_MARKER,
  planPending,
  PROTOCOL_VERSION,
} from "@kado/protocol";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { OcelEventInput } from "../src";
import { key } from "../src/table";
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

const fakeApp = (
  issues: Issues,
  failPosts = { count: 0 },
  /** The labels the repository has. */
  labels: Array<string> = ["blocked"],
) => {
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
      const label = /\/labels\/([^/]+)$/.exec(path);
      if (method === "GET" && label) {
        if (!labels.includes(decodeURIComponent(label[1]))) {
          throw new Error("404 Not Found");
        }
        return { name: decodeURIComponent(label[1]) };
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
    pools: {
      drinking: async () => room,
    },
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
        noteBlocked: async () => undefined,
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

  const blockedRun = async (
    opts: {
      labels?: Array<string>;
      state?: string;
      result?: Record<string, unknown>;
      blockedAt?: string;
    } = {},
  ) => {
    const { app, posted } = fakeApp({}, { count: 0 }, opts.labels);
    let waiting: WaitingRecord | undefined;
    const moved: Array<[string, string]> = [];
    const noted: Array<string | undefined> = [];
    const state = opts.state ?? "succeeded";
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => ({
          assignmentId: "asg_1",
          taskId: "tsk_1",
          state,
          currentAttemptId: "att_1",
          instructions: "Fix the form.",
          source: { context: {} },
        }),
        getAttempt: async () => ({
          attemptId: "att_1",
          result: opts.result ?? {
            kind: "needs_input",
            summary: "Which captcha should the form use?",
            question: "Which captcha should the form use?",
          },
        }),
        getTask: async () => ({
          taskId: "tsk_1",
          assignmentIds: ["asg_1"],
          waiting,
          blockedAt: opts.blockedAt,
        }),
        setTaskWaiting: async (_t: string, w: WaitingRecord) => {
          waiting = w;
        },
        noteBlocked: async (_t: string, at: string | undefined) => {
          noted.push(at);
        },
        setTaskReply: async () => true,
        putWaitOn: async () => undefined,
        waitersOn: async () => [],
        removeWaitOn: async () => undefined,
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
      {
        move: async (contentId: string, to: string) => {
          moved.push([contentId, to]);
        },
        unmovable: async () => [],
        blockedLabel: async () => "blocked",
      } as unknown as GitHubBoards,
    );
    await target.deliver({
      outboxId: "o",
      taskId: "tsk_1",
      assignmentId: "asg_1",
      state,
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
    return { posted, moved, noted };
  };

  it("records when a card was blocked", async () => {
    const { noted } = await blockedRun();
    expect(noted.length).toBe(1);
    expect(Number.isNaN(Date.parse(noted[0]!))).toBe(false);
  });

  it("moves the card but creates no label the repository lacks", async () => {
    const { moved, posted } = await blockedRun({ labels: [] });
    expect(moved).toEqual([["I_13", "blocked"]]);
    expect(posted.some((p) => p.path.endsWith("/labels"))).toBe(false);
  });

  it("blocks a card whose run gave up", async () => {
    const { moved, posted } = await blockedRun({
      state: "failed",
      result: { kind: "failed", summary: "It broke twice." },
    });
    expect(moved.at(-1)).toEqual(["I_13", "blocked"]);
    expect(posted.some((p) => p.path.endsWith("/labels"))).toBe(true);
  });

  it("moves a card whose run finished with no changes to testing", async () => {
    const { moved } = await blockedRun({
      result: { kind: "no_changes", summary: "Nothing to do." },
    });
    expect(moved.at(-1)).toEqual(["I_13", "testing"]);
  });

  it("takes the label off and moves the card back when the run resumes", async () => {
    const { moved, posted, noted } = await blockedRun({
      state: "running",
      result: { kind: "no_changes", summary: "" },
      blockedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(moved).toEqual([["I_13", "working"]]);
    expect(noted).toEqual([undefined]);
    expect(posted.find((p) => p.method === "DELETE")?.path).toBe(
      "/repos/tailspin/toys/issues/13/labels/blocked",
    );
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
  it("preserves open dependency waits by default and only overrides when explicitly requested", async () => {
    const { coordinator, answers } = fakeCoordinator(
      waitingOn(["tailspin/toys#11"]),
    );
    (coordinator as unknown as Record<string, unknown>).taskForConversation =
      async () => coordinator.getTask("tsk_1");
    const app = {
      servesRepository: () => true,
      installationFor: async () => 7,
      request: async (_i: number, _m: string, path: string) =>
        path.endsWith("/issues/14")
          ? { number: 14, node_id: "I_14", state: "open", title: "t", body: "" }
          : path.endsWith("/issues/11")
            ? { number: 11, state: "open" }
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
    ).toEqual({ waitingOn: ["tailspin/toys#11"], taskId: "tsk_1" });
    expect(answers).toHaveLength(0);

    expect(
      await integration.workOnIssue({
        repository: "tailspin/toys",
        number: 14,
        requestedBy: "drake",
        overrideDependencies: true,
      }),
    ).toEqual({ taskId: "tsk_1" });
    expect(answers).toHaveLength(1);
    expect(answers[0].text).toContain("explicitly overrode");
    expect(answers[0].by).toBe("drake");
  });
});

let liveWaitTables = 0;

const setupLiveWaits = async () => {
  const tableName = `kado-waits-live-${++liveWaitTables}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date("2026-10-26T12:00:00.000Z");
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts,
    leaseMs: 60_000,
    now: () => now,
  });
  const recordedEvents: Array<OcelEventInput> = [];
  const origRecord = coordinator.events.record.bind(coordinator.events);

  coordinator.events.record = async (owner, event) => {
    recordedEvents.push(event);

    return origRecord(owner, event);
  };

  return {
    client,
    coordinator,
    artifacts,
    recordedEvents,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
};

const enrollLiveWorker = async (coordinator: Coordinator) => {
  const { code } = await coordinator.createGrant();
  const { token } = await coordinator.enroll({
    grant: code,
    machineName: "laptop",
    platform: "darwin",
    versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
  });

  return coordinator.authenticateWorker(token);
};

const startWaitingRun = async (
  coordinator: Coordinator,
  opts: {
    readonly deliveryId: string;
    readonly instructions?: string;
    readonly question: string;
  },
) => {
  const { taskId, assignmentId } = await coordinator.createTask({
    source: { kind: "operator", deliveryId: opts.deliveryId },
    title: "Fix it",
    instructions: opts.instructions ?? "Fix it.",
    repository: "acme/app",
  });
  const worker = await enrollLiveWorker(coordinator);
  const claimed = await coordinator.claim(worker, {
    capabilities: [],
    profiles: [],
    repositories: [],
    anyRepository: true,
  });

  if (!claimed.lease) {
    throw new Error("expected lease");
  }

  const lease = {
    generation: claimed.lease.generation,
    attemptId: claimed.lease.attemptId,
  };

  await coordinator.start(worker, assignmentId, lease);
  await coordinator.wait(worker, assignmentId, {
    ...lease,
    question: opts.question,
  });

  return { taskId, assignmentId, worker, lease };
};

const getAssignmentStrict = async (
  coordinator: Coordinator,
  assignmentId: string,
) => {
  const assignment = await coordinator.getAssignment(assignmentId);

  if (!assignment) {
    throw new Error(`missing assignment ${assignmentId}`);
  }

  return assignment;
};

const samplePartial = (base = "b") => ({
  baseSha: base.repeat(40),
  headSha: "c".repeat(40),
  branch: "kado/fix",
  bundleBase64: Buffer.from("bundle").toString("base64"),
  message: "wip",
  files: [],
});

const injectAnswerOnFirstPut = (
  artifacts: FileArtifactStore,
  coordinator: Coordinator,
  taskId: string,
) => {
  const origPut = artifacts.put.bind(artifacts);
  let injected = false;

  artifacts.put = async (name, bytes) => {
    if (!injected) {
      injected = true;
      await coordinator.answer(taskId, "late blue", "kay");
    }

    return origPut(name, bytes);
  };
};

describe("expired waiting_for_input answer recovery", () => {
  it("accepts an answer while reconciliation_required and carries it into resume on handback", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-recon-answer", question: "Which color?" },
    );

    s.advance(120_000);
    await s.coordinator.expireLeases();
    expect((await getAssignmentStrict(s.coordinator, assignmentId)).state).toBe(
      "reconciliation_required",
    );

    expect(await s.coordinator.answer(taskId, "blue", "kay")).toBe("live");
    expect(await s.coordinator.answer(taskId, "red", "kay")).toBeUndefined();
    expect(
      await getAssignmentStrict(s.coordinator, assignmentId),
    ).toMatchObject({
      answer: "blue",
      answeredBy: "kay",
    });

    const handback = await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
    });

    expect(handback).toEqual({ decision: "requeued", state: "queued" });
    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.state).toBe("queued");
    expect(requeued.question).toBeUndefined();
    expect(requeued.answer).toBeUndefined();
    expect(requeued.resume).toEqual({
      question: "Which color?",
      answer: "blue",
      hasSession: false,
    });
  });

  it("carries an answer given before expiry across reconciliation_required into queued", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-pre-expiry", question: "Pick env?" },
    );

    expect(await s.coordinator.answer(taskId, "staging", "kay")).toBe("live");
    s.advance(120_000);
    await s.coordinator.expireLeases();

    const handback = await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
    });

    expect(handback).toEqual({ decision: "requeued", state: "queued" });
    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.resume).toEqual({
      question: "Pick env?",
      answer: "staging",
      hasSession: false,
    });
  });

  it("marks planApproved and logs approval once when approving in reconciliation_required", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      {
        deliveryId: "d-recon-plan",
        instructions: `Do it.\n\n${PLAN_MARKER}\nPlan.`,
        question: "Approve plan?",
      },
    );

    s.advance(120_000);
    await s.coordinator.expireLeases();

    expect(await s.coordinator.answer(taskId, "approved", "kay")).toBe("live");
    expect(
      s.recordedEvents.filter((e) => e.type === "approval_given"),
    ).toHaveLength(1);

    await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
    });

    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.resume).toEqual({
      question: "Approve plan?",
      answer: APPROVED_PROMPT,
      hasSession: false,
    });
    expect(planPending(requeued)).toBe(false);
  });

  it("carries primary diffBase, hasSession, and sessionFrom while ignoring secondary repos", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-recon-session", question: "Which color?" },
    );

    await s.coordinator.putSession(worker, assignmentId, {
      ...lease,
      agent: "fake",
      sessionId: "ses_1",
      files: [],
    });
    s.advance(120_000);
    await s.coordinator.expireLeases();
    expect(await s.coordinator.answer(taskId, "blue", "kay")).toBe("live");

    const baseSha = "b".repeat(40);
    const headSha = "c".repeat(40);

    await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
      partial: {
        baseSha,
        headSha,
        branch: "kado/fix",
        bundleBase64: Buffer.from("bundle").toString("base64"),
        message: "wip",
        files: [],
      },
      workspacePartials: [
        {
          repository: "acme/lib",
          baseSha: "a".repeat(40),
          headSha: "d".repeat(40),
          branch: "kado/fix",
          bundleBase64: Buffer.from("lib").toString("base64"),
          message: "lib wip",
          files: [],
        },
      ],
    });

    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.resume).toEqual({
      question: "Which color?",
      answer: "blue",
      diffBase: baseSha,
      agent: "fake",
      sessionId: "ses_1",
      hasSession: true,
      sessionFrom: assignmentId,
    });

    const nextClaim = await s.coordinator.claim(worker, {
      capabilities: ["coding"],
      profiles: [{ id: "fake", agent: "fake", capabilities: ["coding"] }],
      repositories: [],
      anyRepository: true,
    });
    expect(nextClaim.assignment?.resume).toEqual({
      question: "Which color?",
      answer: "blue",
      diffBase: baseSha,
      agent: "fake",
      sessionId: "ses_1",
      hasSession: true,
    });
    const restored = await s.coordinator.getSession(worker, assignmentId);
    expect(restored).toMatchObject({ agent: "fake", sessionId: "ses_1" });
  });

  it("carries accepted live answer and session metadata into resume on operator requeue", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-operator-requeue-answer", question: "Which port?" },
    );

    await s.coordinator.putSession(worker, assignmentId, {
      ...lease,
      agent: "fake",
      sessionId: "ses_op_1",
      files: [],
    });
    s.advance(120_000);
    await s.coordinator.expireLeases();
    expect(await s.coordinator.answer(taskId, "8080", "kay")).toBe("live");

    await s.coordinator.requeue(assignmentId);

    const nextClaim = await s.coordinator.claim(worker, {
      capabilities: ["coding"],
      profiles: [{ id: "fake", agent: "fake", capabilities: ["coding"] }],
      repositories: [],
      anyRepository: true,
    });
    expect(nextClaim.assignment?.resume).toEqual({
      question: "Which port?",
      answer: "8080",
      agent: "fake",
      sessionId: "ses_op_1",
      hasSession: true,
    });
  });

  it("preserves a live answer that arrives during operator requeue between read and update", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-operator-requeue-race", question: "Which env?" },
    );

    await s.coordinator.putSession(worker, assignmentId, {
      ...lease,
      agent: "fake",
      sessionId: "ses_op_race",
      files: [],
    });
    s.advance(120_000);
    await s.coordinator.expireLeases();

    let injected = false;
    s.client.middlewareStack.add(
      (next, context) => async (args) => {
        if (
          !injected &&
          (context.commandName === "UpdateCommand" ||
            context.commandName === "UpdateItemCommand") &&
          JSON.stringify(args.input).includes("reassigned by an operator")
        ) {
          injected = true;
          expect(await s.coordinator.answer(taskId, "staging", "kay")).toBe(
            "live",
          );
        }

        return next(args);
      },
      { step: "initialize", name: "inject-answer-during-requeue" },
    );

    await s.coordinator.requeue(assignmentId);
    expect(injected).toBe(true);

    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);
    expect(requeued.resume).toEqual({
      question: "Which env?",
      answer: "staging",
      agent: "fake",
      sessionId: "ses_op_race",
      hasSession: true,
      sessionFrom: assignmentId,
    });
  });

  it("ignores secondary workspace repo baseSha when primary partial is absent", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-secondary-only", question: "Which color?" },
    );

    s.advance(120_000);
    await s.coordinator.expireLeases();
    expect(await s.coordinator.answer(taskId, "blue", "kay")).toBe("live");

    await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
      workspacePartials: [{ ...samplePartial("a"), repository: "acme/lib" }],
    });

    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.resume).toEqual({
      question: "Which color?",
      answer: "blue",
      hasSession: false,
    });
  });

  it("carries an answer on a live waiting_for_input handback into resume", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-live-handback", question: "Which?" },
    );

    expect(await s.coordinator.answer(taskId, "green", "kay")).toBe("live");

    const handback = await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
    });

    expect(handback).toEqual({ decision: "requeued", state: "queued" });
    const requeued = await getAssignmentStrict(s.coordinator, assignmentId);

    expect(requeued.resume).toEqual({
      question: "Which?",
      answer: "green",
      hasSession: false,
    });
  });

  it("carries an answer that arrives mid-reconcile by retrying once", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      s.coordinator,
      { deliveryId: "d-race-handback", question: "Which?" },
    );
    const partial = samplePartial();

    injectAnswerOnFirstPut(s.artifacts, s.coordinator, taskId);

    const retried = await s.coordinator.reconcile(worker, assignmentId, {
      attemptId: lease.attemptId,
      handback: "shutdown",
      partial,
    });

    expect(retried).toEqual({ decision: "requeued", state: "queued" });
    expect(
      (await getAssignmentStrict(s.coordinator, assignmentId)).resume,
    ).toEqual({
      question: "Which?",
      answer: "late blue",
      diffBase: "b".repeat(40),
      hasSession: false,
    });
  });
});

const createPullFixWaitTask = async (
  coordinator: Coordinator,
  deliveryId: string,
  fixAssignmentId: string,
) => {
  const { taskId, assignmentId } = await coordinator.createTask({
    source: {
      kind: "github",
      deliveryId,
      context: {
        owner: "acme",
        repo: "app",
        pullNumber: 7,
        followUp: 1,
      },
    },
    title: "Fix PR",
    instructions: "Fix it.",
    repository: "acme/app",
  });

  await coordinator.putPullRequest({
    repository: "acme/app",
    number: 7,
    taskId,
    openedAt: "2026-10-26T12:00:00.000Z",
    fix: {
      sha: "abc",
      state: "working",
      runs: 1,
      reruns: 0,
      pushed: [],
      assignmentId: fixAssignmentId === "SELF" ? assignmentId : fixAssignmentId,
    },
  });
  await coordinator.requestCancel(assignmentId);
  await coordinator.setTaskWaiting(taskId, {
    assignmentId,
    question: "Which?",
    hasSession: false,
  });

  return taskId;
};

describe("logApproval duplicate protection and syncPullFixIfNeeded guard", () => {
  it("logs approval_given once even when concurrent answers hit duplicate addAssignment", async () => {
    const s = await setupLiveWaits();
    const { taskId, assignmentId } = await s.coordinator.createTask({
      source: { kind: "operator", deliveryId: "d-dup-approval" },
      title: "Plan it",
      instructions: `Do it.\n\n${PLAN_MARKER}\nPlan.`,
      repository: "acme/app",
    });

    await s.coordinator.requestCancel(assignmentId);
    await s.coordinator.setTaskWaiting(taskId, {
      assignmentId,
      question: "Approve?",
      hasSession: false,
    });

    const outcomes = await Promise.all([
      s.coordinator.answer(taskId, "approved", "kay"),
      s.coordinator.answer(taskId, "approved", "kay"),
    ]);

    expect(outcomes.filter((o) => o === "resumed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
    expect(
      s.recordedEvents.filter((e) => e.type === "approval_given"),
    ).toHaveLength(1);
  });

  it("does not overwrite pr.fix.assignmentId when it no longer matches waitingId", async () => {
    const s = await setupLiveWaits();
    const taskId = await createPullFixWaitTask(
      s.coordinator,
      "d-pr-fix-mismatch",
      "asg_other",
    );

    expect(await s.coordinator.answer(taskId, "that one", "kay")).toBe(
      "resumed",
    );
    const pr = await s.coordinator.getPullRequest("acme/app", 7);

    expect(pr?.fix?.assignmentId).toBe("asg_other");
  });

  it("syncs pr.fix.assignmentId when fix.assignmentId matches waitingId", async () => {
    const s = await setupLiveWaits();
    const taskId = await createPullFixWaitTask(
      s.coordinator,
      "d-pr-fix-match",
      "SELF",
    );

    expect(await s.coordinator.answer(taskId, "second", "kay")).toBe("resumed");

    const task = await s.coordinator.getTask(taskId);
    const pr = await s.coordinator.getPullRequest("acme/app", 7);

    expect(pr?.fix?.assignmentId).toBe(task?.assignmentIds.at(-1));
  });

  it("restores legacy sessionRef-only rows via sessionOf fallback on handback and requeue", async () => {
    for (const mode of ["handback", "requeue"] as const) {
      const { client, coordinator, advance } = await setupLiveWaits();
      const tableName = (coordinator as unknown as { tableName: string })
        .tableName;
      const { taskId, assignmentId, worker, lease } = await startWaitingRun(
        coordinator,
        { deliveryId: `d-legacy-${mode}`, question: "Which?" },
      );

      await coordinator.putSession(worker, assignmentId, {
        ...lease,
        agent: "claude",
        sessionId: `ses-${mode}`,
        files: [
          {
            path: "s.jsonl",
            gzipBase64: Buffer.from("{}").toString("base64"),
          },
        ],
      });

      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: key.assignment(assignmentId),
          UpdateExpression: "REMOVE sessionAgent, sessionId",
        }),
      );

      advance(61_000);
      await coordinator.expireLeases();
      expect(await coordinator.answer(taskId, "that one", "kay")).toBe("live");

      if (mode === "handback") {
        const res = await coordinator.reconcile(worker, assignmentId, {
          ...lease,
          handback: "shutdown",
        });
        expect(res).toEqual({ decision: "requeued", state: "queued" });
      } else {
        await coordinator.requeue(assignmentId);
      }

      const nextWorker = await enrollLiveWorker(coordinator);
      const nextClaim = await coordinator.claim(nextWorker, {
        capabilities: [],
        profiles: [],
        repositories: [],
        anyRepository: true,
      });

      expect(nextClaim.assignment?.resume).toMatchObject({
        question: "Which?",
        answer: "that one",
        agent: "claude",
        sessionId: `ses-${mode}`,
        hasSession: true,
      });
    }
  });

  it("retries reconcileHandback once when an answer arrives between read and commit", async () => {
    const { client, coordinator, advance } = await setupLiveWaits();
    const { taskId, assignmentId, worker, lease } = await startWaitingRun(
      coordinator,
      { deliveryId: "d-handback-race", question: "Confirm?" },
    );

    advance(61_000);
    await coordinator.expireLeases();

    let injected = false;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        if (
          !injected &&
          (context.commandName === "TransactWriteCommand" ||
            context.commandName === "TransactWriteItemsCommand") &&
          JSON.stringify(args.input).includes("attribute_not_exists(answer)")
        ) {
          injected = true;
          await coordinator.answer(taskId, "yes, proceed", "kay");
        }

        return next(args);
      },
      { step: "initialize", name: "inject-handback-answer" },
    );

    const res = await coordinator.reconcile(worker, assignmentId, {
      ...lease,
      handback: "shutdown",
    });
    expect(injected).toBe(true);
    expect(res).toEqual({ decision: "requeued", state: "queued" });

    const nextWorker = await enrollLiveWorker(coordinator);
    const nextClaim = await coordinator.claim(nextWorker, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: true,
    });
    expect(nextClaim.assignment?.resume).toMatchObject({
      question: "Confirm?",
      answer: "yes, proceed",
    });
  });
});
