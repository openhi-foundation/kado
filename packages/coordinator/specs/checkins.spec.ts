import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardSettings, OrgSettings, PoolSettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  checkinInstructions,
  mergedPullsOf,
  AssistantGitHub,
  checkinSlot,
  conversationOf,
  SlackDeliveryTarget,
  SlackReplies,
  startCheckins,
  checkinTools,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  isWorkingTime,
  unansweredNudges,
  LOCAL_AWS_CONFIG,
  Refused,
  startDynamoDbLocal,
  workingDaysSince,
  type AssistantContext,
  type BoardItem,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubBoards,
  type RepositoryAccess,
  type SlackApi,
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
  const posted: Array<{ path: string; body: unknown }> = [];
  // Where a PR stands against its base.
  const pull = { state: "clean", behind: 0 };
  const app = {
    installationFor: async () => 1,
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const issue = /\/repos\/acme\/(\w+)\/issues\/(\d+)$/.exec(path);
      if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
        return {
          mergeable_state: pull.state,
          base: { ref: "main" },
          head: { sha: "h" },
        };
      }
      if (method === "GET" && path.includes("/compare/")) {
        return { behind_by: pull.behind };
      }
      if (method === "GET" && issue) {
        return { node_id: `I_${issue[1]}_${issue[2]}`, state: "open" };
      }
      if (method === "POST") {
        posted.push({ path, body });
        return {};
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as GitHubApp;
  const roles: Record<string, string> = { kay: "write", sam: "read" };
  const github = new AssistantGitHub(
    app,
    coordinator,
    {} as GitHubBoards,
    {
      permission: async (_o: string, _r: string, login: string) =>
        roles[login] ?? "none",
    } as unknown as RepositoryAccess,
  );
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
      if (slack.fail) throw new Error("no_dm");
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
  const use = async (name: string, input: Record<string, unknown>) => {
    try {
      return await tools.find((t) => t.spec.name === name)!.run(input, context);
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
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
    use,
    useIn: async (
      ctx: Partial<AssistantContext>,
      name: string,
      input: Record<string, unknown>,
    ) => {
      try {
        return await tools
          .find((t) => t.spec.name === name)!
          .run(input, { ...context, ...ctx });
      } catch (error) {
        if (error instanceof Refused) return { refused: error.message };
        throw error;
      }
    },
    tick: (ms: number) => (clock += ms),
    set: (iso: string) => (clock = Date.parse(iso)),
  };
};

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
    await s.coordinator.noteCheckinAction("acme/app#3", "nudge", "@kay hi");
    await s.coordinator.noteCheckinAction("acme/app#3", "nudge", "@kay hi");
    expect(
      await s.use("urgent_dm", urgent("acme/app#3", "nudged_twice_no_reply")),
    ).toMatchObject({ dm: "kay" });
    // The DM is an ask; kay's reply in it answers every nudge so far.
    await s.coordinator.noteCheckinReply("T1", "UKAI", {
      channel: "D1",
      direct: true,
    });
    const done = await s.coordinator.getCheckinItem("acme/app#3");
    expect(unansweredNudges(done.actions)).toBe(0);
    expect(done.actions[0].action).toBe("reply");
    // So two more nudges would be needed before the next urgent DM.
    const t = await setup();
    await t.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await t.coordinator.noteCheckinAction("acme/app#3", "nudge");
    await t.coordinator.noteCheckinAction("acme/app#3", "nudge");
    await t.coordinator.addCheckinAsks("T1", "UKAI", ["acme/app#3"]);
    await t.coordinator.putUrgentDm("T1", "UKAI", { channel: "D1" });
    await t.coordinator.noteCheckinReply("T1", "UKAI", {
      channel: "D1",
      direct: true,
    });
    expect(
      await t.use("urgent_dm", urgent("acme/app#3", "nudged_twice_no_reply")),
    ).toMatchObject({ refused: expect.stringContaining("nudged twice") });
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
      expect(await s.coordinator.takeCheckinNudge("asg_checkin", 5)).toBe(true);
    }
    expect(await s.use("nudge", nudge())).toMatchObject({
      refused: expect.stringContaining("that's 5 nudges this time"),
    });
    const t = await setup();
    await t.coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      nudges: false,
    } as never);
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
    await s.coordinator.noteCheckinAction("acme/app#3", "nudge", "@kay hi");
    const card = (issue: string, contentId: string): BoardItem => ({
      itemId: `it_${issue}`,
      contentId,
      issue,
      title: issue,
      kind: "Issue",
      state: "OPEN",
      repository: "acme/app",
      columns: { Status: "Drinking" },
      labels: [],
      assignees: [],
      updatedAt: "2026-10-27T00:00:00Z",
      archived: false,
    });
    s.github.items = async () => [
      card("acme/app#3", "I_app_3"),
      card("acme/app#4", "I_app_4"),
    ];
    const overview = (await s.use("board_overview", {
      board: "acme/1",
      column: "drinking",
    })) as { cards: Array<{ issue: string; kado: Record<string, unknown> }> };
    expect(overview.cards[0]).toMatchObject({
      issue: "acme/app#3",
      kado: { run: { state: "queued", finished: false } },
    });
    expect(overview.cards[0].kado.lastNudgeAt).toBeDefined();
    expect(overview.cards[1].kado).toEqual({});
    expect(overview.cards[0]).not.toHaveProperty("contentId");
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
      {
        itemId: "it_3",
        contentId: "I_app_3",
        issue: "acme/app#3",
        title: "acme/app#3",
        kind: "Issue",
        state: "OPEN",
        repository: "acme/app",
        columns: { Status: "Drinking" },
        labels: [],
        assignees: [],
        updatedAt: "2026-10-27T00:00:00Z",
        archived: false,
      } as BoardItem,
    ];
    const read = async () =>
      (
        (await s.use("board_overview", { board: "acme/1" })) as {
          cards: Array<{ kado: Record<string, any> }>;
          lead?: { note: string };
        }
      ).cards[0].kado;
    expect(await read()).not.toHaveProperty("urgent");
    await s.coordinator.noteUrgent(task.taskId, {
      kind: "gave_up",
      assignmentId: task.assignmentId,
      reason: "bun: command not found",
      at: "2026-10-27T00:00:00.000Z",
    });
    expect((await read()).urgent).toEqual({
      kind: "gave_up",
      reason: "bun: command not found",
      since: "2026-10-27T00:00:00.000Z",
    });
    await s.coordinator.noteUrgent(task.taskId, undefined);
    expect(await read()).not.toHaveProperty("urgent");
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

describe("scheduled check-ins", () => {
  const board = async (s: Awaited<ReturnType<typeof setup>>) => {
    await s.coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({ checkin: { team: "T1", channel: "C1" } }),
      { projectId: "P", fieldId: "F", options: {} },
    );
  };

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
    await s.coordinator.putPool("p", PoolSettings.parse({ mode: "on-demand" }));
    await s.coordinator.assignOwner("acme", "p");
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

  it("tell the agent to ask first, group by person and stay short", async () => {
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
    expect(text).toContain("mentioning each once");
    expect(text).toContain("A good check-in:");
  });

  it("post a summary at the top of a thread, or nothing when there's nothing to say", async () => {
    const s = await setup();
    await board(s);
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const api = {
      call: async (
        method: string,
        _t: unknown,
        args: Record<string, unknown>,
      ) => {
        calls.push({ method, args });
        return { ts: `9.${calls.length}` };
      },
    } as unknown as SlackApi;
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
      const done = Object.create(s.coordinator) as Coordinator;
      done.getAssignment = async (id: string) => ({
        ...(await s.coordinator.getAssignment(id))!,
        state: "succeeded",
        currentAttemptId: "att_1",
      });
      done.getAttempt = async () =>
        ({ result: { kind: "no_changes", summary } }) as never;
      await new SlackDeliveryTarget(
        done,
        new SlackReplies(s.coordinator, store, api),
      ).deliver({
        outboxId: "o",
        taskId,
        assignmentId,
        state: "succeeded",
        source: { kind: "slack", deliveryId: slot },
        createdAt: "now",
      } as never);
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
        text: "• Nudged @kay on *<https://github.com/acme/app/issues/5|acme/app#5>* for a review.",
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
    expect(await s.coordinator.getCheckinReport("acme/1")).toBeUndefined();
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
    expect(await s.coordinator.getUrgentDm("T1", "UKAI")).toEqual({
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
    expect(await s.coordinator.getUrgentDm("T1", "UKAI")).toEqual({
      channel: "D1",
      taskId: mine,
    });
  });

  it("counts only replies in the check-in thread or the DM", async () => {
    const s = await setup();
    await s.coordinator.putSlackMention("T1", "kay", "UKAI", "U0");
    await s.coordinator.addCheckinAsks("T1", "UKAI", ["acme/app#3"]);
    await s.coordinator.putCheckinThread("T1", "C1", "111.1");
    await s.coordinator.noteCheckinReply("T1", "UKAI", {
      channel: "C1",
      threadTs: "999.9",
      direct: false,
    });
    expect((await s.coordinator.getCheckinItem("acme/app#3")).actions).toEqual(
      [],
    );
    await s.coordinator.noteCheckinReply("T1", "UKAI", {
      channel: "C1",
      threadTs: "111.1",
      direct: false,
    });
    expect(
      (await s.coordinator.getCheckinItem("acme/app#3")).actions[0]?.action,
    ).toBe("reply");
  });
});

describe("the board's report", () => {
  it("counts the same facts in other words as unchanged", async () => {
    const s = await setup();
    const card = (issue: string): BoardItem => ({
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
    });
    s.github.items = async () => [card("acme/app#3")];
    const report = (state: string) =>
      s.use("checkin_changes", {
        board: "acme/1",
        items: [{ item: "acme/app#3", state, waitingOn: ["karen"] }],
      }) as Promise<{ silent: boolean; moved: Array<unknown> }>;
    await report("waiting on review");
    await s.coordinator.commitCheckinReports("asg_checkin");
    const again = await report("needs Karen's review");
    expect(again.moved).toHaveLength(0);
    expect(again.silent).toBe(true);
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
    expect(await s.coordinator.getCheckinReport("acme/1")).toBeUndefined();
    await s.coordinator.commitCheckinReports("asg_checkin");
    expect(
      (await s.coordinator.getCheckinReport("acme/1"))?.items,
    ).toHaveLength(1);
  });
});
