import { describe, expect, it } from "bun:test";
import {
  blockedSummary,
  postedRecently,
  promptDetail,
  promptSentBy,
  retryInProgress,
  withoutRepeats,
  compareCheckin,
  fitCheckin,
  dmText,
  groupByPerson,
  unansweredNudges,
  type CheckinReport,
  type ReportedItem,
} from "../src/checkins/changes";

const card = (
  item: string,
  state = "green",
  waitingOn: Array<string> = [],
): ReportedItem => ({ item, state, waitingOn });

const report = (day: string, items: Array<ReportedItem>): CheckinReport => ({
  board: "acme/1",
  day,
  items,
  at: "now",
});

describe("check-in changes", () => {
  it("gives the full picture first thing in the day", () => {
    const items = [card("acme/app#1")];
    expect(compareCheckin(undefined, items, "2026-10-28").first).toBe(true);
    const yesterday = report("2026-10-27", items);
    const changes = compareCheckin(yesterday, items, "2026-10-28");
    expect(changes.first).toBe(true);
    expect(changes.silent).toBe(false);
  });

  it("sorts cards into new, moved, unchanged and resolved", () => {
    const before = report("2026-10-28", [
      card("acme/app#1", "green", ["karen"]),
      card("acme/app#2", "green"),
      card("acme/app#3", "green"),
    ]);
    const changes = compareCheckin(
      before,
      [
        card("acme/app#1", "green", ["karen"]),
        card("acme/app#2", "red"),
        card("acme/app#4", "open"),
      ],
      "2026-10-28",
    );
    expect(changes.first).toBe(false);
    expect(changes.unchanged.map((i) => i.item)).toEqual(["acme/app#1"]);
    expect(changes.moved.map((m) => [m.before.state, m.after.state])).toEqual([
      ["green", "red"],
    ]);
    expect(changes.new.map((i) => i.item)).toEqual(["acme/app#4"]);
    expect(changes.resolved.map((i) => i.item)).toEqual(["acme/app#3"]);
    expect(changes.silent).toBe(false);
  });

  it("counts a change of who it waits on as a move", () => {
    const before = report("d", [card("a/b#1", "green", ["kay"])]);
    const changes = compareCheckin(
      before,
      [card("a/b#1", "green", ["Sam"])],
      "d",
    );
    expect(changes.moved).toHaveLength(1);
  });

  it("is silent when nothing changed after the first check-in of the day", () => {
    const items = [card("a/b#1"), card("a/b#2", "red", ["kay"])];
    const first = compareCheckin(undefined, items, "d");
    expect(first.silent).toBe(false);
    const second = compareCheckin(report("d", items), items, "d");
    expect(second.silent).toBe(true);
    expect(second.unchanged).toHaveLength(2);
  });
});

describe("grouping by person", () => {
  it("lists three PRs waiting on one person once", () => {
    const groups = groupByPerson([
      card("a/b#1", "green", ["karen"]),
      card("a/b#2", "green", ["Karen"]),
      card("a/b#3", "green", ["karen", "sam"]),
      card("a/b#4"),
    ]);
    expect(groups).toEqual([
      { person: "karen", items: ["a/b#1", "a/b#2", "a/b#3"] },
      { person: "sam", items: ["a/b#3"] },
    ]);
  });
});

describe("check-in length", () => {
  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => `• a/b#${i + 1} needs testing`);

  it("posts a 3-line check-in whole", () => {
    expect(fitCheckin("One.\nTwo.\nThree.")).toEqual({
      post: "One.\nTwo.\nThree.",
    });
  });

  it("posts a summary and the whole 7-item list in one thread reply", () => {
    const list = items(7).join("\n");
    const { post, thread } = fitCheckin(`@Alex\n${list}`);
    expect(post).toBe("@Alex 7 cards to test. Details in the thread.");
    expect(thread).toBe(`@Alex\n${list}`);
  });

  it("names the kinds and counts in a built summary", () => {
    const text = [
      "@Alex",
      ...items(4),
      "• a/b#9 decision needed: bump or ignore?",
    ].join("\n");
    expect(fitCheckin(text).post).toBe(
      "@Alex 4 cards to test and 1 decision. Details in the thread.",
    );
  });

  it("splits at the --- marker", () => {
    expect(fitCheckin("@Alex 4 cards to test.\n---\nDetails.\nMore.")).toEqual({
      post: "@Alex 4 cards to test.",
      thread: "Details.\nMore.",
    });
  });

  it("builds a summary when the text before --- is empty", () => {
    const list = items(7).join("\n");
    const { post, thread } = fitCheckin(`---\n@Alex\n${list}`);
    expect(post).toBe("@Alex 7 cards to test. Details in the thread.");
    expect(thread).toBe(`@Alex\n${list}`);
  });

  it("never splits a list across the post and the reply", () => {
    const text = `@Karen\n${items(4).join("\n")}\n@Sam\n• a/b#9 decision`;
    const { post, thread } = fitCheckin(text);
    expect(thread).toBe(text);
    for (const line of text.split("\n").filter((l) => l.startsWith("•"))) {
      expect(post).not.toContain(line);
    }
  });
});

describe("urgent items", () => {
  it("count nudges since the last reply", () => {
    const actions = (...a: Array<string>) => a.map((action) => ({ action }));
    expect(unansweredNudges(actions("nudge", "nudge"))).toBe(2);
    expect(unansweredNudges(actions("nudge", "reply", "nudge", "nudge"))).toBe(
      1,
    );
    expect(unansweredNudges(actions("reply", "nudge", "nudge"))).toBe(0);
  });

  it("write a DM as what's needed, the pick and the link", () => {
    expect(
      dmText([
        {
          item: "a/b#1",
          reason: "blocks_prod",
          ask: "Prod is blocked on this. OK to merge?",
          pick: "Merge it first.",
          url: "https://x/1",
          title: "Fix prod",
        },
      ]),
    ).toBe(
      "Prod is blocked on this. OK to merge? I'd merge it first. <https://x/1|a/b#1 Fix prod>",
    );
  });
});

describe("blocked summary", () => {
  const now = new Date("2026-12-11T09:00:00Z");
  const cards = [
    { item: "acme/app#2", since: "2026-12-09T09:00:00Z" },
    { item: "acme/app#1", since: "2026-12-08T09:00:00Z" },
    { item: "acme/app#3", since: "2026-12-11T01:00:00Z" },
  ];

  it("lists cards blocked over 24h, one line each, oldest first", () => {
    expect(blockedSummary(cards, now, true)).toEqual([
      "<https://github.com/acme/app/issues/1|app#1> reply",
      "<https://github.com/acme/app/issues/2|app#2> reply",
    ]);
  });

  it("gives nothing in later check-ins of the day", () => {
    expect(blockedSummary(cards, now, false)).toEqual([]);
  });
});

describe("repeat suppression", () => {
  const now = new Date("2026-12-11T15:09:00Z");
  const running = {
    updatedAt: "2026-12-11T15:00:00Z",
    finished: false,
    retry: true,
  };
  const previous = { at: "2026-12-11T14:00:00Z", assignmentId: "asg_prev" };
  const prompt = (at: string, by = "asg_other") => ({
    action: "prompt",
    at,
    detail: promptDetail(by, "ask"),
  });

  it("reads back the check-in run a prompt's detail names", () => {
    expect(promptSentBy(promptDetail("asg_1", "ask"), "asg_1")).toBe(true);
    expect(promptSentBy(promptDetail("asg_1", "ask"), "asg_2")).toBe(false);
  });

  it("doesn't repeat an item posted as a standalone prompt since the last check-in", () => {
    expect(
      postedRecently([prompt("2026-12-11T15:06:00Z")], now, previous),
    ).toBe(true);
    const skip = new Set(["a/b#1"]);
    expect(
      withoutRepeats([{ item: "A/b#1" }, { item: "a/b#2" }], skip),
    ).toEqual([{ item: "a/b#2" }]);
  });

  it("uses the last report as the window start, whatever the cadence", () => {
    const longAgo = { at: "2026-12-10T09:00:00Z" };
    expect(postedRecently([prompt("2026-12-10T12:00:00Z")], now, longAgo)).toBe(
      true,
    );
    expect(
      postedRecently([prompt("2026-12-11T13:00:00Z")], now, previous),
    ).toBe(false);
  });

  it("doesn't count DMs, nudges or the last check-in's own prompts", () => {
    expect(
      postedRecently(
        [
          { action: "dm", at: "2026-12-11T15:06:00Z" },
          { action: "nudge", at: "2026-12-11T15:06:00Z" },
          prompt("2026-12-11T14:05:00Z", "asg_prev"),
        ],
        now,
        previous,
      ),
    ).toBe(false);
  });

  it("asks nothing of an active in-progress retry", () => {
    expect(retryInProgress(running, now)).toBe(true);
  });

  it("ignores an old retry when the current run isn't one", () => {
    expect(retryInProgress({ ...running, retry: false }, now)).toBe(false);
  });

  it("still escalates a retry that failed or stalled", () => {
    expect(retryInProgress({ ...running, finished: true }, now)).toBe(false);
    expect(
      retryInProgress({ ...running, updatedAt: "2026-12-11T10:00:00Z" }, now),
    ).toBe(false);
    expect(retryInProgress("none", now)).toBe(false);
  });
});
