import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardSettings, OrgSettings, PoolSettings } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  checkinInstructions,
  mergedPullsOf,
  AssistantGitHub,
  conversationOf,
  SlackDeliveryTarget,
  SlackReplies,
  checkinTools,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  Refused,
  startDynamoDbLocal,
  GitHubApp,
  GitHubBoards,
  RepositoryAccess,
  SlackApi,
} from "../src";
import { unansweredNudges } from "../src/checkins/changes";
import {
  checkinSlot,
  isWorkingTime,
  workingDaysSince,
} from "../src/checkins/hours";
import { startCheckins } from "../src/checkins/schedule";

import type {
  AssistantContext,
  BoardItem,
  DynamoDbLocal,
  Permission,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const ny = OrgSettings.parse({});
const at = (iso: string) => new Date(iso);

describe("working hours", () => {
  it("default to weekdays 9 to 5 in New York", () => {
    // 2026-10-28 is a Wednesday; New York is UTC-4 then.
    expect(isWorkingTime(ny, at("2026-10-28T12:59:00Z"))).toBe(false);
    expect(isWorkingTime(ny, at("2026-10-28T13:00:00Z"))).toBe(true);
    expect(isWorkingTime(ny, at("2026-10-28T20:59:00Z"))).toBe(true);
    expect(isWorkingTime(ny, at("2026-10-28T21:00:00Z"))).toBe(false);
    // Saturday.
    expect(isWorkingTime(ny, at("2026-10-31T15:00:00Z"))).toBe(false);
  });

  it("follow the organization's own time zone and days", () => {
    const la = OrgSettings.parse({
      timeZone: "America/Los_Angeles",
      days: ["mon", "tue", "wed", "thu", "fri", "sat"],
      start: "08:00",
      end: "12:00",
    });
    expect(isWorkingTime(la, at("2026-10-28T15:30:00Z"))).toBe(true);
    expect(isWorkingTime(la, at("2026-10-28T19:30:00Z"))).toBe(false);
    expect(isWorkingTime(la, at("2026-10-31T16:00:00Z"))).toBe(true);
    expect(() => OrgSettings.parse({ timeZone: "Mars/Olympus" })).toThrow();
    expect(() => OrgSettings.parse({ start: "17:00", end: "09:00" })).toThrow();
  });

  it("split the day into check-in slots, and none outside it", () => {
    expect(checkinSlot(ny, at("2026-10-28T13:00:00Z"))).toBe("2026-10-28#0");
    expect(checkinSlot(ny, at("2026-10-28T14:59:00Z"))).toBe("2026-10-28#0");
    expect(checkinSlot(ny, at("2026-10-28T15:00:00Z"))).toBe("2026-10-28#1");
    expect(checkinSlot(ny, at("2026-10-28T20:30:00Z"))).toBe("2026-10-28#3");
    expect(checkinSlot(ny, at("2026-10-28T22:00:00Z"))).toBeUndefined();
  });

  it("count working days, skipping the weekend", () => {
    const thursday = at("2026-10-29T15:00:00Z");
    expect(workingDaysSince(ny, thursday, at("2026-10-29T20:00:00Z"))).toBe(0);
    expect(workingDaysSince(ny, thursday, at("2026-10-30T14:00:00Z"))).toBe(1);
    // Friday, then the weekend, then Monday: two working days.
    expect(workingDaysSince(ny, thursday, at("2026-11-02T14:00:00Z"))).toBe(2);
  });
});

const servers: Array<Disposable> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server[Symbol.dispose]();
  }
});

const checkinGitHub = (coordinator: Coordinator) => {
  const posted: Array<{ path: string; body: unknown }> = [];
  const pull = { state: "clean", behind: 0 };
  const read = (path: string) => {
    if (/\/pulls\/\d+$/.test(path)) {
      return Response.json({
        mergeable_state: pull.state,
        base: { ref: "main" },
        head: { sha: "h" },
      });
    }
    if (path.includes("/compare/")) {
      return Response.json({ behind_by: pull.behind });
    }
    const issue = /\/repos\/acme\/(\w+)\/issues\/(\d+)$/.exec(path);
    if (issue) {
      return Response.json({
        node_id: `I_${issue[1]}_${issue[2]}`,
        state: "open",
      });
    }
    throw new Error(`unexpected GET ${path}`);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST") {
        posted.push({ path, body: await request.json() });
        return Response.json({});
      }
      if (request.method === "GET") {
        return read(path);
      }
      throw new Error(`unexpected ${request.method} ${path}`);
    },
  });
  servers.push(server);
  const app = new GitHubApp({
    appId: "1",
    privateKey: "unused",
    webhookSecret: "unused",
    accountLogin: "kado",
    appSlug: "kado",
    apiUrl: server.url.origin,
  });
  app.installationFor = async () => 1;
  app.installationToken = async () => "fixture";
  const roles: Record<string, Permission> = { kay: "write", sam: "read" };
  const access = new RepositoryAccess(app);
  access.permission = async (_owner, _repo, login) => roles[login] ?? "none";
  const github = new AssistantGitHub(
    app,
    coordinator,
    new GitHubBoards(app, coordinator),
    access,
  );
  return { github, pull, posted };
};

const setup = async () => {
  const tableName = `kado-checkins-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  // Wednesday 2026-10-28, 11:00 in New York.
  let clock = Date.parse("2026-10-28T15:00:00.000Z");
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    // Records the nudge at the same time the tools see.
    now: () => new Date(clock),
  });
  const { github, pull, posted } = checkinGitHub(coordinator);
  await coordinator.putBoard("acme/1", BoardSettings.parse({}), {
    projectId: "P",
    fieldId: "F",
    options: {},
  });
  await coordinator.putBoardItem("I_app_3", "acme/1", "item3");
  await coordinator.putBoardItem("I_app_5", "acme/1", "item5");
  const dms: Array<{ user: string; text: string }> = [];
  const slack = { fail: false };
  const tools = checkinTools({
    github,
    coordinator,
    now: () => new Date(clock),
    direct: async (_team, user, text) => {
      if (slack.fail) {
        throw new Error("no_dm");
      }
      dms.push({ user, text });
      return "D1";
    },
  });
  const context: AssistantContext = {
    team: "T1",
    channel: "C1",
    threadTs: "checkin",
    user: "kado",
    userName: "Kado",
    owners: ["acme"],
    assignmentId: "asg_checkin",
    checkin: "acme/1",
    post: async () => undefined,
  };
  const useIn = async (
    ctx: Partial<AssistantContext>,
    name: string,
    input: Record<string, unknown>,
  ) => {
    try {
      return await tools
        .find((t) => t.spec.name === name)!
        .run(input, { ...context, ...ctx });
    } catch (error) {
      if (error instanceof Refused) {
        return { refused: error.message };
      }
      throw error;
    }
  };
  return {
    pull,
    slack,
    coordinator,
    github,
    posted,
    dms,
    useIn,
    use: (name: string, input: Record<string, unknown>) =>
      useIn({}, name, input),
    tick: (ms: number) => (clock += ms),
    set: (iso: string) => (clock = Date.parse(iso)),
  };
};

const card = (
  issue: string,
  overrides: Partial<BoardItem> = {},
): BoardItem => ({
  itemId: `it_${issue}`,
  issue,
  title: issue,
  kind: "Issue",
  state: "OPEN",
  repository: "acme/app",
  columns: { Status: "Review" },
  labels: [],
  assignees: [],
  updatedAt: "2026-10-27T00:00:00Z",
  archived: false,
  ...overrides,
});

const nudge = (item = "acme/app#3") => ({
  item,
  people: ["kay"],
  message: "could you take a look when you get a minute?",
});

const urgent = (item = "acme/app#3", reason = "blocks_release") => ({
  person: "kay",
  items: [
    {
      item,
      reason,
      ask: "The release is blocked on this review. Can you take it today?",
      pick: "review it first",
      url: `https://github.com/acme/app/pull/${item.split("#")[1]}`,
    },
  ],
});

describe("urgent DMs", () => {
  it("can be retried in the same run when Slack failed", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    s.slack.fail = true;
    await expect(s.use("urgent_dm", urgent())).rejects.toThrow("no_dm");
    s.slack.fail = false;
    expect(await s.use("urgent_dm", urgent())).toMatchObject({ dm: "kay" });
    expect(s.dms).toHaveLength(1);
    expect(await s.use("urgent_dm", urgent())).toMatchObject({
      refused: expect.stringContaining("has had a DM"),
    });
  });

  it("go to a person in their working hours, short, with the pick and link", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    expect(await s.use("urgent_dm", urgent())).toEqual({
      dm: "kay",
      items: ["acme/app#3"],
    });
    expect(s.dms).toEqual([
      {
        user: "UKAI",
        text: "The release is blocked on this review. Can you take it today? I'd review it first. <https://github.com/acme/app/pull/3|acme/app#3>",
      },
    ]);
    // Saturday: nothing goes out.
    const t = await setup();
    await t.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    t.set("2026-10-31T15:00:00.000Z");
    expect(await t.use("urgent_dm", urgent())).toMatchObject({
      refused: expect.stringContaining("outside kay's working hours"),
    });
    expect(t.dms).toHaveLength(0);
    // Their own zone decides: 15:00Z is 08:00 in Los Angeles, 00:00 in Tokyo.
    expect(
      await t.use("urgent_dm", { ...urgent(), timeZone: "Asia/Tokyo" }),
    ).toMatchObject({ refused: expect.stringContaining("working hours") });
    t.set("2026-10-28T15:00:00.000Z");
    expect(
      await t.use("urgent_dm", {
        ...urgent(),
        timeZone: "America/Los_Angeles",
      }),
    ).toMatchObject({ refused: expect.stringContaining("working hours") });
    expect(t.dms).toHaveLength(0);
  });

  it("send one DM per person per check-in, with all their urgent items", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const both = urgent();
    both.items.push({ ...urgent("acme/app#5", "blocks_prod").items[0] });
    expect(await s.use("urgent_dm", both)).toMatchObject({
      items: ["acme/app#3", "acme/app#5"],
    });
    expect(s.dms).toHaveLength(1);
    expect(s.dms[0].text.split("\n")).toHaveLength(2);
    expect(await s.use("urgent_dm", urgent("acme/app#5"))).toMatchObject({
      refused: expect.stringContaining("one DM carries all"),
    });
    expect(s.dms).toHaveLength(1);
  });

  it("refuse what isn't urgent, and people Slack doesn't know", async () => {
    const s = await setup();
    expect(await s.use("urgent_dm", urgent())).toMatchObject({
      refused: "kay isn't linked to anyone in Slack",
    });
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    expect(
      await s.use("urgent_dm", urgent("acme/app#3", "just_because")),
    ).toMatchObject({ refused: expect.stringContaining("isn't urgent") });
    expect(
      await s.use("urgent_dm", urgent("acme/app#3", "nudged_twice_no_reply")),
    ).toMatchObject({ refused: expect.stringContaining("nudged twice") });
    expect(s.dms).toHaveLength(0);
  });

  it("count a reply, in the channel or a DM, as an answer to nudges", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await s.coordinator.checkins.noteAction("acme/app#3", "nudge", "@kay hi");
    await s.coordinator.checkins.noteAction("acme/app#3", "nudge", "@kay hi");
    expect(
      await s.use("urgent_dm", urgent("acme/app#3", "nudged_twice_no_reply")),
    ).toMatchObject({ dm: "kay" });
    // The DM is an ask; kay's reply in it answers every nudge so far.
    await s.coordinator.checkins.noteReply("T1", "UKAI", {
      channel: "D1",
      direct: true,
    });
    const done = await s.coordinator.checkins.getItem("acme/app#3");
    expect(unansweredNudges(done.actions)).toBe(0);
    expect(done.actions[0].action).toBe("reply");
    // So two more nudges would be needed before the next urgent DM.
    const t = await setup();
    await t.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await t.coordinator.checkins.noteAction("acme/app#3", "nudge");
    await t.coordinator.checkins.noteAction("acme/app#3", "nudge");
    await t.coordinator.checkins.addAsks("T1", "UKAI", ["acme/app#3"]);
    await t.coordinator.checkins.putUrgentDm("T1", "UKAI", { channel: "D1" });
    await t.coordinator.checkins.noteReply("T1", "UKAI", {
      channel: "D1",
      direct: true,
    });
    expect(
      await t.use("urgent_dm", urgent("acme/app#3", "nudged_twice_no_reply")),
    ).toMatchObject({ refused: expect.stringContaining("nudged twice") });
  });
});

const retryTask = (s: Awaited<ReturnType<typeof setup>>, n = 3) =>
  s.coordinator.createTask({
    source: {
      kind: "github",
      deliveryId: `retry:acme/app#${n}@1`,
      context: {
        conversation: `github:I_app_${n}`,
        issueNodeId: `I_app_${n}`,
      },
    },
    title: "Fix it",
    instructions: "x",
    repository: "acme/app",
  });

describe("items with a retry running", () => {
  it("aren't sent as a DM, and are again once the retry fails", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const task = await retryTask(s);
    expect(await s.use("urgent_dm", urgent())).toMatchObject({
      refused: expect.stringContaining("retry running"),
    });
    expect(s.dms).toHaveLength(0);
    await s.coordinator.requestCancel(task.assignmentId);
    expect(await s.use("urgent_dm", urgent())).toMatchObject({ dm: "kay" });
  });

  it("are left out of a DM that has other items", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await retryTask(s);
    const both = urgent();
    both.items.push(urgent("acme/app#5").items[0]);
    expect(await s.use("urgent_dm", both)).toEqual({
      dm: "kay",
      items: ["acme/app#5"],
      leftOut: ["acme/app#3"],
    });
  });

  it("show as retrying with nobody waited on in checkin_changes", async () => {
    const s = await setup();
    await retryTask(s);
    s.github.items = async () => [
      card("acme/app#3", {
        itemId: "it_3",
        contentId: "I_app_3",
        columns: { Status: "Review" },
      }),
    ];
    const result = await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "retrying", waitingOn: ["karen"] }],
    });
    expect(result).toHaveProperty("new", [
      expect.objectContaining({
        item: "acme/app#3",
        waitingOn: [],
        retrying: true,
      }),
    ]);
    expect(result).toHaveProperty("waitingOn", []);
  });
});

describe("items surfaced by checkin_changes", () => {
  it("aren't sent again by urgent_dm in the same run", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const result = await s.use("checkin_changes", {
      board: "acme/1",
      items: [
        { item: "acme/app#3", state: "needs review", waitingOn: ["kay"] },
      ],
    });
    expect(result).toHaveProperty("new", [
      expect.objectContaining({ item: "acme/app#3" }),
    ]);
    expect(await s.use("urgent_dm", urgent())).toMatchObject({
      refused: expect.stringContaining("already in this check-in"),
    });
    const both = urgent();
    both.items.push(urgent("acme/app#5").items[0]);
    expect(await s.use("urgent_dm", both)).toEqual({
      dm: "kay",
      items: ["acme/app#5"],
      leftOut: ["acme/app#3"],
    });
    expect(s.dms).toHaveLength(1);
  });
});

describe("check-in tools", () => {
  it("nudge on followed boards, in working hours, once every two working days", async () => {
    const s = await setup();
    expect(await s.use("nudge", nudge("acme/app#9"))).toEqual({
      refused: "acme/app#9 isn't on a board Kado follows",
    });
    expect(await s.use("nudge", nudge())).toMatchObject({
      nudged: "acme/app#3",
      said: "@kay could you take a look when you get a minute?",
    });
    expect(s.posted.at(-1)?.path).toBe("/repos/acme/app/issues/3/comments");
    // Thursday: too soon.
    s.tick(24 * 3_600_000);
    expect(await s.use("nudge", nudge())).toMatchObject({
      refused: expect.stringContaining("give it 2 working days"),
    });
    // Saturday: not working.
    s.set("2026-10-31T15:00:00.000Z");
    expect(await s.use("nudge", nudge())).toMatchObject({
      refused: expect.stringContaining("outside acme's working hours"),
    });
    // Monday: two working days on.
    s.set("2026-11-02T15:00:00.000Z");
    expect(await s.use("nudge", nudge())).toMatchObject({
      nudged: "acme/app#3",
    });
  });

  it("send only a few nudges per check-in, and none where a repo turned them off", async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) {
      expect(await s.coordinator.checkins.takeNudge("asg_checkin", 5)).toBe(
        true,
      );
    }
    expect(await s.use("nudge", nudge())).toMatchObject({
      refused: expect.stringContaining("that's 5 nudges this time"),
    });
    const t = await setup();
    await t.coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      nudges: false,
    });
    expect(await t.use("nudge", nudge())).toEqual({
      refused: "acme/app has nudges turned off",
    });
  });

  it("ask only people who can approve to review Kado's own PRs", async () => {
    const s = await setup();
    const ask = (reviewers: Array<string>) =>
      s.use("request_review", { pull: "acme/app#5", reviewers });
    expect(await ask(["kay"])).toEqual({
      refused: "acme/app#5 isn't one of Kado's PRs",
    });
    const task = await s.coordinator.createTask({
      source: { kind: "operator", deliveryId: "t" },
      title: "x",
      instructions: "x",
      repository: "acme/app",
    });
    await s.coordinator.putPullRequest({
      repository: "acme/app",
      number: 5,
      taskId: task.taskId,
    });
    // Not while it's behind its base or conflicts with it.
    s.pull.behind = 2;
    expect(await ask(["kay"])).toEqual({
      refused:
        "acme/app#5 is behind its base branch; Kado merges the base in before review",
    });
    s.pull.state = "dirty";
    expect(await ask(["kay"])).toEqual({
      refused:
        "acme/app#5 conflicts with its base branch; Kado resolves that before review",
    });
    s.pull.state = "clean";
    s.pull.behind = 0;
    expect(await ask(["sam"])).toEqual({
      refused: "sam needs write access to acme/app for that",
    });
    expect(await ask(["@kay"])).toEqual({
      requested: ["kay"],
      on: "acme/app#5",
    });
    expect(s.posted.at(-1)).toEqual({
      path: "/repos/acme/app/pulls/5/requested_reviewers",
      body: { reviewers: ["kay"] },
    });
  });

  it("show each card with where Kado stands on it", async () => {
    const s = await setup();
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g",
        context: { conversation: "github:I_app_3", issueNodeId: "I_app_3" },
      },
      title: "Fix it",
      instructions: "x",
      repository: "acme/app",
    });
    await s.coordinator.checkins.noteAction("acme/app#3", "nudge", "@kay hi");
    s.github.items = async () => [
      card("acme/app#3", {
        contentId: "I_app_3",
        columns: { Status: "Drinking" },
      }),
      card("acme/app#4", {
        contentId: "I_app_4",
        columns: { Status: "Drinking" },
      }),
    ];
    const overview = await s.use("board_overview", {
      board: "acme/1",
      column: "drinking",
    });
    expect(overview).toHaveProperty(
      "cards.0",
      expect.objectContaining({
        issue: "acme/app#3",
        kado: expect.objectContaining({
          run: expect.objectContaining({ state: "queued", finished: false }),
        }),
      }),
    );
    expect(overview).toHaveProperty(
      "cards.0.kado.lastNudgeAt",
      expect.any(String),
    );
    expect(overview).toHaveProperty("cards.1.kado", {});
    expect(overview).not.toHaveProperty("cards.0.contentId");
    expect(task.taskId).toBeDefined();
  });

  it("show a worker that gave up, and a stop the Lead couldn't resolve, as urgent", async () => {
    const s = await setup();
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g",
        context: { conversation: "github:I_app_3", issueNodeId: "I_app_3" },
      },
      title: "Fix it",
      instructions: "x",
      repository: "acme/app",
    });
    s.github.items = async () => [
      card("acme/app#3", {
        itemId: "it_3",
        contentId: "I_app_3",
        columns: { Status: "Drinking" },
      }),
    ];
    const read = async () => {
      const overview = await s.use("board_overview", { board: "acme/1" });
      expect(overview).toHaveProperty("cards.0.kado", expect.any(Object));
      return overview;
    };
    expect(await read()).not.toHaveProperty("cards.0.kado.urgent");
    await s.coordinator.noteUrgent(task.taskId, {
      kind: "gave_up",
      assignmentId: task.assignmentId,
      reason: "bun: command not found",
      at: "2026-10-27T00:00:00.000Z",
    });
    expect(await read()).toHaveProperty("cards.0.kado.urgent", {
      kind: "gave_up",
      reason: "bun: command not found",
      since: "2026-10-27T00:00:00.000Z",
    });
    await s.coordinator.noteUrgent(task.taskId, undefined);
    expect(await read()).not.toHaveProperty("cards.0.kado.urgent");
  });

  it("restart Kado's own stalled work, but not running work, and only twice", async () => {
    const s = await setup();
    const retry = () =>
      s.use("retry_work", { item: "acme/app#3", why: "the run vanished" });
    expect(await retry()).toEqual({
      refused: "Kado has no work on acme/app#3",
    });
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g",
        context: { conversation: "github:I_app_3", issueNodeId: "I_app_3" },
      },
      title: "Fix it",
      instructions: "x",
      repository: "acme/app",
    });
    expect(await retry()).toEqual({ refused: "acme/app#3 is already running" });
    await s.coordinator.requestCancel(task.assignmentId);
    // Canceled before it was claimed: nothing is running now.
    expect(await retry()).toEqual({ retried: "acme/app#3" });
    const latest = (await s.coordinator.getTask(task.taskId))!.assignmentIds;
    expect(latest).toHaveLength(2);
  });

  it("restart an issue's work on its open PR, never as a second PR", async () => {
    const s = await setup();
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g",
        context: { conversation: "github:I_app_3", issueNodeId: "I_app_3" },
      },
      title: "Fix it",
      instructions: "x",
      repository: "acme/app",
    });
    await s.coordinator.requestCancel(task.assignmentId);
    await s.coordinator.putPullRequest({
      repository: "acme/app",
      number: 9,
      taskId: task.taskId,
      installationId: 1,
    });
    const retry = () =>
      s.use("retry_work", { item: "acme/app#3", why: "feedback is waiting" });
    expect(await retry()).toEqual({
      refused:
        "acme/app#9 has no feedback waiting; nudge its reviewers instead",
    });
    await s.coordinator.changeFollowUp("acme/app", 9, () => ({
      pending: [
        {
          id: "comment:1",
          kind: "comment",
          author: "alice",
          body: "Use the real title.",
          at: "2026-10-28T16:00:00.000Z",
        },
      ],
      runs: 1,
      dueAt: "2999-01-01T00:00:00.000Z",
    }));
    expect(await retry()).toEqual({
      retried: "acme/app#9",
      next: "Its feedback starts within a minute.",
    });
    // Due now, and the issue wasn't started over.
    const pr = await s.coordinator.getPullRequest("acme/app", 9);
    expect(pr!.followUp!.dueAt! < "2999").toBe(true);
    expect(
      (await s.coordinator.getTask(task.taskId))!.assignmentIds,
    ).toHaveLength(1);
  });
});

const board = async (s: Awaited<ReturnType<typeof setup>>) => {
  await s.coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
  await s.coordinator.putBoard(
    "acme/1",
    BoardSettings.parse({ checkin: { team: "T1", channel: "C1" } }),
    { projectId: "P", fieldId: "F", options: {} },
  );
};

describe("scheduled check-ins", () => {
  it("start once per slot, in working hours, on the organization's own machines", async () => {
    const s = await setup();
    const wednesday11 = new Date("2026-10-28T15:00:00.000Z");
    // Followed, but nowhere to post.
    expect(
      await startCheckins(s.coordinator, wednesday11, () => undefined),
    ).toBe(0);
    await board(s);
    // No machines: no AI.
    expect(
      await startCheckins(s.coordinator, wednesday11, () => undefined),
    ).toBe(0);
    await s.coordinator.pools.put(
      "p",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await s.coordinator.pools.assignOwner("acme", "p");
    expect(
      await startCheckins(s.coordinator, wednesday11, () => undefined),
    ).toBe(1);
    expect(
      await startCheckins(
        s.coordinator,
        new Date("2026-10-28T16:30:00.000Z"),
        () => undefined,
      ),
    ).toBe(0);
    // Saturday, then the next slot on Wednesday.
    expect(
      await startCheckins(
        s.coordinator,
        new Date("2026-10-31T15:00:00.000Z"),
        () => undefined,
      ),
    ).toBe(0);
    expect(
      await startCheckins(
        s.coordinator,
        new Date("2026-10-28T17:00:00.000Z"),
        () => undefined,
      ),
    ).toBe(1);
    const [first] = await s.coordinator.listAssignments();
    expect(first).toMatchObject({
      kind: "converse",
      repository: "acme/_conversation",
      source: {
        kind: "slack",
        context: { team: "T1", channel: "C1", checkin: "acme/1" },
      },
    });
    expect(first.instructions).toContain(
      "This is a scheduled check-in on the board acme/1.",
    );
    expect(first.instructions).toContain(
      "mon, tue, wed, thu, fri, 09:00 to 17:00",
    );
  });

  it("ask people to test merged work on boards with a testing column, never to close it", async () => {
    const s = await setup();
    await s.coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    const context = {
      team: "T1",
      channel: "C1",
      threadTs: "checkin",
      user: "",
      userName: "Kado",
      owners: ["acme"],
      checkin: "acme/1",
    };
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({ columns: { review: "Review" } }),
      { projectId: "P", fieldId: "F", options: {} },
    );
    const plain = await checkinInstructions(s.coordinator)(context, "acme/1");
    expect(plain).toContain("Nudge the assignee on the issue to close it");
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({
        columns: { review: "Review", testing: "Testing" },
      }),
      { projectId: "P", fieldId: "F", options: {} },
    );
    const uat = await checkinInstructions(s.coordinator)(context, "acme/1");
    expect(uat).toContain("testing: Testing");
    expect(uat).toContain(
      "5. Cards in Testing merged and are waiting for people to test them (UAT)",
    );
    expect(uat).toContain("that it's ready for them to test");
    expect(uat).toContain("Never nudge anyone to close it.");
    expect(uat).not.toContain("Nudge the assignee on the issue to close it");
    expect(uat).toContain("Tidy cards people filed by hand");
    expect(uat).toContain("comment on it saying what you changed");
    expect(uat).toContain(
      "Never close or re-scope a person's card without asking",
    );
  });

  it("tell the agent to ask first, group by urgency and stay short", async () => {
    const s = await setup();
    await board(s);
    const context = {
      team: "T1",
      channel: "C1",
      threadTs: "checkin",
      user: "",
      userName: "Kado",
      owners: ["acme"],
      checkin: "acme/1",
    };
    const text = await checkinInstructions(s.coordinator)(context, "acme/1");
    expect(text).toContain("checkin_changes");
    expect(text).toContain("Write the summary first");
    expect(text).toContain("Bump it or ignore it? I'd bump it");
    expect(text).toContain("*Urgent (N)*");
    expect(text).toContain("A good check-in:");
  });

  it("post a summary at the top of a thread, or nothing when there's nothing to say", async () => {
    const s = await setup();
    await board(s);
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const method = new URL(request.url).pathname.slice(1);
        const args = Object.fromEntries(
          new URLSearchParams(await request.text()),
        );
        calls.push({ method, args });
        return Response.json({ ok: true, ts: `9.${calls.length}` });
      },
    });
    const api = new SlackApi(server.url.origin);
    const store = {
      get: async () => ({
        team: "T1",
        botToken: "x",
        botUserId: "B",
        installedAt: "now",
      }),
      put: async () => undefined,
    };
    const target = new SlackDeliveryTarget(
      s.coordinator,
      new SlackReplies(s.coordinator, store, api),
    );
    const { getAssignment, getAttempt } = s.coordinator;
    const finish = async (summary: string, slot: string) => {
      const { taskId, assignmentId } = await s.coordinator.createTask({
        kind: "converse",
        source: {
          kind: "slack",
          deliveryId: `checkin:${slot}`,
          context: {
            team: "T1",
            channel: "C1",
            threadTs: "checkin",
            slackUser: "kado",
            owner: "acme",
            repo: "_conversation",
            checkin: "acme/1",
          },
        },
        title: "Check-in",
        instructions: "x",
        repository: "acme/_conversation",
      });
      const currentAttemptId = `att_${slot}`;
      let claimedAt: string | undefined;
      s.coordinator.getAssignment = async (id) => {
        const assignment = await getAssignment.call(s.coordinator, id);
        expect(id).toBe(assignmentId);
        if (!assignment) {
          throw new Error(`Missing assignment ${id}`);
        }
        claimedAt = assignment.createdAt;
        return { ...assignment, state: "succeeded", currentAttemptId };
      };
      s.coordinator.getAttempt = async (id, attemptId) => {
        expect(id).toBe(assignmentId);
        expect(attemptId).toBe(currentAttemptId);
        if (!claimedAt) {
          throw new Error(
            `Attempt ${attemptId} requested before assignment ${id}`,
          );
        }
        return {
          assignmentId,
          attemptId,
          workerId: "worker",
          generation: 1,
          claimedAt,
          result: { kind: "no_changes", summary },
        };
      };
      try {
        await target.deliver({
          outboxId: "o",
          taskId,
          assignmentId,
          state: "succeeded",
          source: { kind: "slack", deliveryId: slot },
          createdAt: "now",
        });
      } finally {
        s.coordinator.getAssignment = getAssignment;
        s.coordinator.getAttempt = getAttempt;
      }
      return taskId;
    };
    expect(target).toBeDefined();
    await finish("Nothing to report.", "a");
    expect(calls).toEqual([]);

    await finish("• Nudged @kay on **acme/app#5** for a review.", "b");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "chat.postMessage",
      args: {
        channel: "C1",
        text: "• Nudged @kay on *<https://github.com/acme/app/issues/5|app#5>* for a review.",
      },
    });
    expect(calls[0].args).not.toHaveProperty("thread_ts");
    // A long check-in posts a summary, with the full list in one thread reply.
    await finish(
      Array.from({ length: 7 }, (_, i) => `Line ${i + 1}`).join("\n"),
      "c",
    );
    expect(calls).toHaveLength(3);
    expect(calls[1].args.text).toBe("7 items. Details in the thread.");
    expect(calls[2].args).toMatchObject({
      thread_ts: "9.2",
      text: Array.from({ length: 7 }, (_, i) => `Line ${i + 1}`).join("\n"),
    });
    // Replies in its thread carry on as a conversation.
    expect(
      await s.coordinator.getChat(
        conversationOf({ team: "T1", channel: "C1", threadTs: "9.1" }),
      ),
    ).toBeDefined();
  });
});

describe("issues whose PR merged", () => {
  it("are flagged while open, from merged closing PRs only", () => {
    const refs = {
      nodes: [
        {
          number: 9,
          merged: true,
          mergedAt: "2026-10-27T00:00:00Z",
          repository: { nameWithOwner: "acme/app" },
        },
        {
          number: 10,
          merged: false,
          repository: { nameWithOwner: "acme/app" },
        },
      ],
    };
    expect(
      mergedPullsOf({ state: "OPEN", closedByPullRequestsReferences: refs }),
    ).toEqual({
      mergedPulls: [{ pull: "acme/app#9", mergedAt: "2026-10-27T00:00:00Z" }],
    });
    expect(
      mergedPullsOf({ state: "CLOSED", closedByPullRequestsReferences: refs }),
    ).toEqual({});
    expect(mergedPullsOf({ state: "OPEN" })).toEqual({});
  });
});

describe("check-in only tools", () => {
  it("refuse urgent_dm and checkin_changes outside a check-in", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const chat = { checkin: undefined };
    expect(await s.useIn(chat, "urgent_dm", urgent())).toMatchObject({
      refused: expect.any(String),
    });
    expect(s.dms).toEqual([]);
    expect(
      await s.useIn(chat, "checkin_changes", { board: "acme/1", items: [] }),
    ).toMatchObject({ refused: expect.any(String) });
    expect(await s.coordinator.checkins.getReport("acme/1")).toBeUndefined();
  });

  it("refuses a DM whose link isn't the item", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const bad = urgent();
    bad.items[0].url = "https://github.com/acme/app/pull/99";
    expect(await s.use("urgent_dm", bad)).toMatchObject({
      refused: expect.stringContaining("link"),
    });
  });
});

describe("the DM and its replies", () => {
  it("is saved as a chat, so a reply is answered with its context", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await s.use("urgent_dm", urgent());
    const chat = await s.coordinator.getChat("slack:T1:D1:dm");
    expect(JSON.stringify(chat?.messages)).toContain("release is blocked");
    expect(await s.coordinator.checkins.getUrgentDm("T1", "UKAI")).toEqual({
      channel: "D1",
    });
  });

  it("adds to a DM chat the person already has with Kado", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const dm = conversationOf({ team: "T1", channel: "D1", threadTs: "dm" });
    await s.coordinator.putChat(
      dm,
      [
        { role: "user", content: [{ text: "what's blocked?" }] },
        { role: "assistant", content: [{ text: "Only acme/app#9." }] },
      ],
      "UKAI",
    );
    await s.use("urgent_dm", urgent());
    const text = JSON.stringify((await s.coordinator.getChat(dm))?.messages);
    expect(text).toContain("what's blocked?");
    expect(text).toContain("Only acme/app#9.");
    expect(text).toContain("release is blocked");
  });

  it("keeps the run's taskId only while it waits on that person", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const made = async (slackUser: string, repo = "app") =>
      (
        await s.coordinator.createTask({
          kind: "converse",
          source: {
            kind: "slack",
            deliveryId: `d${Math.random()}`,
            context: { team: "T1", slackUser, owner: "acme", repo },
          },
          title: "t",
          instructions: "x",
          repository: `acme/${repo}`,
        })
      ).taskId;
    const waiting = {
      assignmentId: "a",
      question: "which?",
      hasSession: false,
    };
    expect(
      await s.use("urgent_dm", { ...urgent(), taskId: "tsk_nope" }),
    ).toMatchObject({ refused: expect.stringContaining("no run") });
    const idle = await made("UKAI");
    expect(
      await s.use("urgent_dm", { ...urgent(), taskId: idle }),
    ).toMatchObject({ refused: expect.stringContaining("isn't waiting") });
    const sams = await made("USAM");
    await s.coordinator.setTaskWaiting(sams, waiting);
    await s.coordinator.putSlackMention("T1", "sam", "USAM", "U0");
    const other = await made("UOTHER");
    await s.coordinator.setTaskWaiting(other, waiting);
    expect(
      await s.use("urgent_dm", { ...urgent(), person: "sam", taskId: other }),
    ).toMatchObject({ refused: expect.stringContaining("needs write") });
    const mine = await made("UKAI");
    await s.coordinator.setTaskWaiting(mine, waiting);
    expect(
      await s.use("urgent_dm", { ...urgent(), taskId: mine }),
    ).toMatchObject({ dm: "kay" });
    expect(await s.coordinator.checkins.getUrgentDm("T1", "UKAI")).toEqual({
      channel: "D1",
      taskId: mine,
    });
  });

  it("counts only replies in the check-in thread or the DM", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await s.coordinator.checkins.addAsks("T1", "UKAI", ["acme/app#3"]);
    await s.coordinator.checkins.putThread("T1", "C1", "111.1");
    await s.coordinator.checkins.noteReply("T1", "UKAI", {
      channel: "C1",
      threadTs: "999.9",
      direct: false,
    });
    expect(
      (await s.coordinator.checkins.getItem("acme/app#3")).actions,
    ).toEqual([]);
    await s.coordinator.checkins.noteReply("T1", "UKAI", {
      channel: "C1",
      threadTs: "111.1",
      direct: false,
    });
    expect(
      (await s.coordinator.checkins.getItem("acme/app#3")).actions[0]?.action,
    ).toBe("reply");
  });
});

describe("the board's report", () => {
  it("counts the same facts in other words as unchanged", async () => {
    const s = await setup();
    s.github.items = async () => [card("acme/app#3")];
    const report = (state: string) =>
      s.use("checkin_changes", {
        board: "acme/1",
        items: [{ item: "acme/app#3", state, waitingOn: ["karen"] }],
      });
    await report("waiting on review");
    await s.coordinator.checkins.commitReports("asg_checkin");
    const again = await report("needs Karen's review");
    expect(again).toHaveProperty("moved.length", 0);
    expect(again).toHaveProperty("silent", true);
  });

  it("leaves out an item already posted as a standalone prompt, everywhere", async () => {
    const s = await setup();
    s.github.items = async () => [card("acme/app#3"), card("acme/app#5")];
    await s.coordinator.checkins.noteAction(
      "acme/app#3",
      "prompt",
      "asg_earlier: Can you decide?",
    );
    const result = await s.use("checkin_changes", {
      board: "acme/1",
      items: [
        { item: "acme/app#3", state: "needs decision", waitingOn: ["karen"] },
        { item: "acme/app#5", state: "needs review", waitingOn: ["karen"] },
      ],
    });
    const everywhere = JSON.stringify(result);
    expect(everywhere).not.toContain("acme/app#3");
    expect(result).toHaveProperty("new", [
      expect.objectContaining({ item: "acme/app#5" }),
    ]);
    expect(result).toHaveProperty("waitingOn", [
      { person: "karen", items: ["acme/app#5"] },
    ]);
  });

  it("doesn't drop an item the last check-in's own DM went to", async () => {
    const s = await setup();
    s.github.items = async () => [];
    await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "green", waitingOn: ["karen"] }],
    });
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await s.use("urgent_dm", urgent());
    await s.coordinator.checkins.commitReports("asg_checkin");
    s.tick(60 * 60 * 1000);
    const next = await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "red", waitingOn: ["karen"] }],
    });
    expect(next).toHaveProperty("moved.length", 1);
  });

  it("is silent when every change was already prompted", async () => {
    const s = await setup();
    s.github.items = async () => [];
    await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "green", waitingOn: ["karen"] }],
    });
    await s.coordinator.checkins.commitReports("asg_checkin");
    s.tick(60 * 60 * 1000);
    await s.coordinator.checkins.noteAction(
      "acme/app#3",
      "prompt",
      "asg_earlier: Can you decide?",
    );
    const next = await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "red", waitingOn: ["karen"] }],
    });
    expect(next).toHaveProperty("moved.length", 0);
    expect(next).toHaveProperty("silent", true);
  });

  it("keeps what it surfaced in the table, for any instance", async () => {
    const s = await setup();
    await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "red", waitingOn: ["kay"] }],
    });
    expect(await s.coordinator.checkins.getSurfaced("asg_checkin")).toEqual([
      "acme/app#3",
    ]);
  });

  it("urgent_dm refuses another owner's item before reading it", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    const result = await s.use("urgent_dm", urgent("other/app#3"));
    expect(result).toHaveProperty("refused", expect.any(String));
    expect(s.dms).toHaveLength(0);
  });

  it("lists only blocked cards still open on the board", async () => {
    const s = await setup();
    const open = card("acme/app#3", {
      itemId: "it_open",
      title: "open",
      columns: { Status: "Icebox" },
    });
    s.github.items = async () => [open];
    for (const issueNumber of [3, 4]) {
      const { taskId } = await s.coordinator.createTask({
        source: {
          kind: "github",
          deliveryId: `blocked-${issueNumber}`,
          context: { owner: "acme", repo: "app", issueNumber },
        },
        title: `Blocked #${issueNumber}`,
        instructions: "x",
        repository: "acme/app",
      });
      await s.coordinator.noteBlocked(taskId, "2020-01-01T00:00:00Z");
    }
    const result = await s.use("checkin_changes", {
      board: "acme/1",
      items: [],
    });
    expect(result).toHaveProperty("blocked.length", 1);
    expect(result).toHaveProperty(
      "blocked.0",
      expect.stringContaining("app#3"),
    );
  });

  it("answers board_overview outside a check-in", async () => {
    const s = await setup();
    s.github.items = async () => [];
    expect(
      await s.useIn({ checkin: undefined, login: "kay" }, "board_overview", {
        board: "acme/1",
      }),
    ).toMatchObject({ total: 0, cards: [] });
  });

  it("is kept once the check-in posts, not when the tool runs", async () => {
    const s = await setup();
    await s.use("checkin_changes", {
      board: "acme/1",
      items: [{ item: "acme/app#3", state: "green" }],
    });
    expect(await s.coordinator.checkins.getReport("acme/1")).toBeUndefined();
    await s.coordinator.checkins.commitReports("asg_checkin");
    expect(
      (await s.coordinator.checkins.getReport("acme/1"))?.items,
    ).toHaveLength(1);
  });

  it("commits pending reports across multiple DynamoDB query pages", async () => {
    const s = await setup();
    const pad = "x".repeat(50_000);
    await Promise.all(
      Array.from({ length: 24 }, (_, idx) =>
        s.coordinator.checkins.putPendingReport("asg_paginated", {
          board: `acme/${idx + 1}`,
          day: "2026-10-28",
          items: [{ item: `acme/app#${idx + 1}`, state: pad, waitingOn: [] }],
          at: "2026-10-28T15:00:00.000Z",
        }),
      ),
    );
    await s.coordinator.checkins.commitReports("asg_paginated");
    const committed = await Promise.all([
      s.coordinator.checkins.getReport("acme/1"),
      s.coordinator.checkins.getReport("acme/24"),
    ]);
    expect(committed[0]?.items[0]?.item).toBe("acme/app#1");
    expect(committed[1]?.items[0]?.item).toBe("acme/app#24");
  });
});

describe("check-in OCC concurrency", () => {
  it("preserves every concurrent checkins.noteAction update under frozen clock", async () => {
    const s = await setup();
    await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        s.coordinator.checkins.noteAction(
          "acme/app#3",
          "nudge",
          `detail-${idx}`,
        ),
      ),
    );
    const stored = await s.coordinator.checkins.getItem("acme/app#3");
    expect(stored.actions).toHaveLength(5);
  });

  it("preserves every concurrent checkins.addChannelNote update under frozen clock", async () => {
    const s = await setup();
    await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        s.coordinator.checkins.addChannelNote({
          team: "T1",
          channel: "C1",
          text: `note-${idx}`,
          by: "kay",
        }),
      ),
    );
    const notes = await s.coordinator.checkins.getChannelNotes("T1", "C1");
    expect(notes).toHaveLength(5);
  });
});
