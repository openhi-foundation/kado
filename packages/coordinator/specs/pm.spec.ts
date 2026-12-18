import { describe, expect, it } from "bun:test";
import { ReplenishPolicy } from "@kado/protocol";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";
import {
  asObject,
  AssistantGitHub,
  Coordinator,
  createDocumentClient,
  FileArtifactStore,
  GitHubApp,
  GitHubBoards,
  LOCAL_AWS_CONFIG,
  orgOfOne,
  RepositoryAccess,
} from "../src";
import { checkinTools } from "../src/assistant/checkin-tools";
import { checkinInstructions, systemPrompt } from "../src/assistant/prompt";
import type { AssistantContext } from "../src/assistant/assistant";
import { CoordinatorError } from "../src/errors";
import {
  closeWithEvidence,
  draftLimitRequest,
  limitItem,
  limitStatus,
  monthElapsed,
  priorityRank,
  readyToRelease,
  selectReplenishmentCandidates,
} from "../src/checkins/pm";
import type { ReplenishCandidateInput } from "../src/checkins/pm";

const card = (
  over: Partial<
    Parameters<typeof readyToRelease>[0] &
      Parameters<typeof closeWithEvidence>[0]
  > = {},
) => ({
  column: "Fridge",
  waitsOn: [],
  open: true,
  mergedPulls: [],
  evidence: [],
  ...over,
});

describe("PM grooming", () => {
  it("matches landed refs case-insensitively", () => {
    const c = card({ waitsOn: ["Acme/App#7"] });
    expect(readyToRelease(c, "Fridge", new Set(["Acme/App#7"]))).toBe(true);
  });

  it("releases a Fridge card once everything it waits on landed", () => {
    const c = card({ waitsOn: ["acme/app#7", "acme/app#8"] });
    expect(readyToRelease(c, "Fridge", new Set(["acme/app#7"]))).toBe(false);
    expect(
      readyToRelease(c, "Fridge", new Set(["acme/app#7", "acme/app#8"])),
    ).toBe(true);
    expect(
      readyToRelease(
        { ...c, column: "Doing" },
        "Fridge",
        new Set(["acme/app#7", "acme/app#8"]),
      ),
    ).toBe(false);
  });

  it("closes with evidence when the process allows it", () => {
    const done = card({
      mergedPulls: ["acme/app#9"],
      evidence: ["https://deploy/1"],
    });
    expect(closeWithEvidence(done)).toEqual({
      close: true,
      evidence: ["https://deploy/1"],
    });
    expect(closeWithEvidence({ ...done, evidence: [] }).close).toBe(false);
    expect(closeWithEvidence({ ...done, mergedPulls: [] }).close).toBe(false);
  });

  it("asks once instead when people move cards to Done", () => {
    const done = card({ mergedPulls: ["acme/app#9"], evidence: ["x"] });
    expect(closeWithEvidence(done, "people")).toMatchObject({
      close: false,
      ask: true,
    });
  });
});

const spend = (used: number) => ({
  name: "spend",
  used,
  limit: 100,
  unit: "$",
});

describe("limit warnings", () => {
  // Day 15 of 30: half the month has passed.
  const mid = new Date("2026-11-15T12:00:00Z");

  it("doesn't go urgent on a few dollars at the start of the month", () => {
    const first = new Date("2026-11-01T06:00:00Z");
    expect(limitStatus(spend(8), first).level).toBe("warn");
    expect(limitStatus(spend(5), first).level).toBe("ok");
  });

  it("stays quiet below 70% of the month's pace", () => {
    expect(limitStatus(spend(30), mid).level).toBe("ok");
    expect(limitItem(limitStatus(spend(30), mid), mid)).toBeUndefined();
  });

  it("warns at 70% with a projection and a suggested cap", () => {
    const status = limitStatus(spend(36), mid);
    expect(status.level).toBe("warn");
    const item = limitItem(status, mid)!;
    expect(item.urgent).toBe(false);
    expect(item.text).toContain("$74.48");
    expect(item.text).toContain(`$${status.suggested}`);
    expect(status.suggested).toBeGreaterThan(100);
  });

  it("is urgent at 90% and asks for a decision", () => {
    const status = limitStatus(spend(46), mid);
    expect(status.level).toBe("urgent");
    const item = limitItem(status, mid)!;
    expect(item.urgent).toBe(true);
    expect(item.text).toContain("Decision needed");
  });

  it("drafts the exact increase and why, and changes nothing", () => {
    const status = limitStatus(spend(46), mid);
    const text = draftLimitRequest(status, mid, "us-east-1 Bedrock tokens");
    expect(text).toContain("Request: raise spend");
    expect(text).toContain(`to $${status.suggested}`);
    expect(text).toContain("Why:");
    expect(text).toContain("approve or submit");
  });
});

describe("limit edge cases", () => {
  const at = new Date("2026-11-15T12:00:00Z");
  it("never suggests a limit at or below the current one", () => {
    // Exactly 70% of the month's pace.
    const status = limitStatus(
      {
        name: "spend",
        used: 100 * 0.7 * monthElapsed(at),
        limit: 100,
        unit: "$",
      },
      at,
    );
    expect(status.level).toBe("warn");
    expect(status.suggested).toBeGreaterThan(100);
  });

  it("says nothing for a limit of 0 with nothing used, and asks for more when used", () => {
    expect(
      limitStatus({ name: "spend", used: 0, limit: 0, unit: "$" }, at).level,
    ).toBe("ok");
    const used = limitStatus(
      { name: "spend", used: 5, limit: 0, unit: "$" },
      at,
    );
    expect(used.level).toBe("urgent");
    expect(limitItem(used, at)!.text).not.toContain("raise it to $0");
  });
});

const context: AssistantContext = {
  team: "T",
  channel: "C",
  threadTs: "1",
  user: "U",
  userName: "u",
  owners: ["acme"],
  post: async () => undefined,
};

const asker = (login?: string): AssistantContext => ({ ...context, login });
const pmFixture = () => {
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: "http://127.0.0.1:1",
    }),
    tableName: "pm-tools",
    artifacts: new FileArtifactStore("pm-tools"),
  });
  const app = new GitHubApp({
    appId: "1",
    appSlug: "pm",
    accountLogin: "kado",
    privateKey: "unused",
    webhookSecret: "unused",
  });
  const github = new AssistantGitHub(
    app,
    coordinator,
    new GitHubBoards(app, coordinator),
    new RepositoryAccess(app),
  );
  return { github, coordinator };
};

const report = (verdict: string, type = "Bot") => [
  {
    user: { type },
    body: `<!-- kado:qa -->\n**QA report** (1 pass)\n\n**Verdict: ${verdict}.**`,
    html_url: "https://github.com/acme/app/pull/9#c1",
  },
];

describe("PM check-in tools", () => {
  const checkin: AssistantContext = { ...context, checkin: "c" };
  const calls: Array<string> = [];
  const actions: Array<string> = [];
  let evidenceState = "success";
  let column = "Fridge";
  let merged = true;
  let environment = "production";
  let qaComments: Array<unknown> = [];
  const landedBlocker = {
    number: 7,
    state: "closed",
    state_reason: "completed",
    repository_url: "https://api.github.com/repos/acme/app",
  };
  let blockers: Array<unknown> = [landedBlocker];

  const deploymentResponse = (path: string) => {
    if (path.startsWith("/deployments?")) {
      return [{ id: 1, sha: "def", environment }];
    }
    if (path.startsWith("/deployments/1/statuses")) {
      return [
        { state: evidenceState, environment_url: "https://prod.example" },
      ];
    }
    if (path.startsWith("/compare/")) {
      return { status: "ahead" };
    }
    return {};
  };
  const readIssue = (path: string) => {
    if (path.startsWith("/issues/1/dependencies/blocked_by")) {
      return blockers;
    }
    if (path.startsWith("/issues/9/comments")) {
      return qaComments;
    }
    if (path === "/pulls/9") {
      return { merged, merge_commit_sha: "abc" };
    }
    return deploymentResponse(path);
  };
  const { github, coordinator } = pmFixture();
  Object.assign(github, {
    visibleOwner: () => undefined,
    requireOrgOwner: async (_o: string, login: string) => {
      if (login !== "owner") {
        throw new Error("not an owner");
      }
    },
    issue: async () => ({ node_id: "N", state: "open" }),
    project: async () => ({}),
    boardQuery: async () => ({}),
    setColumn: async (
      ...[, , , , to]: Parameters<AssistantGitHub["setColumn"]>
    ) => {
      calls.push(`move ${to}`);
    },
    items: async () => [
      {
        itemId: "I",
        issue: "acme/app#1",
        columns: { Status: column },
        mergedPulls: [{ pull: "acme/app#9", mergedAt: "t" }],
      },
    ],
    issueRequest: async (
      ...[, , method, path, body]: Parameters<AssistantGitHub["issueRequest"]>
    ) => {
      if (method !== "GET") {
        calls.push(
          `${method} ${path} ${z.string().optional().parse(asObject(body).state) ?? ""}`.trim(),
        );
        return {};
      }
      return readIssue(path);
    },
  });
  Object.assign(coordinator, {
    boardItems: async () => [{ board: "acme/1" }],
    listBoards: async () => [
      {
        board: "acme/1",
        settings: { field: "Status", columns: { testing: "Testing" } },
      },
    ],
    checkins: {
      getItem: async () => ({
        item: "x",
        actions: actions.map((action) => ({ action })),
      }),
      noteAction: async (_i: string, action: string) => {
        actions.push(action);
      },
    },
    kadoOrgFor: async () => ({
      ...orgOfOne("acme"),
      seeded: true,
      admins: ["root"],
    }),
    orgSpend: async () => ({ org: "acme", costUsd: 46, capUsd: 100 }),
    spendGap: async () => undefined,
  });
  const tool = (name: string) =>
    checkinTools({
      github,
      coordinator,
      now: () => new Date("2026-11-15T12:00:00Z"),
    }).find((t) => t.spec.name === name)!;
  const run = (name: string, input: Record<string, unknown>, c = checkin) =>
    tool(name).run(input, c);

  const release = { board: "acme/1", item: "acme/app#1", to: "Ready" };

  it("releases a Fridge card once what blocks it landed, and logs it", async () => {
    calls.length = 0;
    expect(await run("pm_release", release)).toMatchObject({
      released: "acme/app#1",
      landed: ["acme/app#7"],
    });
    expect(calls).toEqual(["move Ready"]);
    expect(actions).toContain("release");
  });

  it("holds a card whose blocker hasn't landed, and one with no links", async () => {
    calls.length = 0;
    blockers = [
      landedBlocker,
      { ...landedBlocker, number: 8, state: "open", state_reason: null },
    ];
    await expect(run("pm_release", release)).rejects.toThrow(
      "still waits on acme/app#8",
    );
    blockers = [];
    await expect(run("pm_release", release)).rejects.toThrow("no blocked-by");
    blockers = [landedBlocker];
    expect(calls).toEqual([]);
  });

  it("releases only from the Fridge, and never to Done or the testing column", async () => {
    calls.length = 0;
    await expect(run("pm_release", { ...release, to: "Done" })).rejects.toThrow(
      "never goes to",
    );
    await expect(
      run("pm_release", { ...release, to: "testing" }),
    ).rejects.toThrow("never goes to");
    column = "In Review";
    await expect(run("pm_release", release)).rejects.toThrow("isn't in the");
    column = "Fridge";
    expect(calls).toEqual([]);
  });

  it("is for check-ins only", async () => {
    const person = asker("sam");
    await expect(run("pm_release", release, person)).rejects.toThrow(
      "check-in",
    );
    await expect(
      run(
        "pm_close_done",
        { board: "acme/1", item: "acme/app#1", pull: "acme/app#9" },
        person,
      ),
    ).rejects.toThrow("check-in");
  });

  const done = { board: "acme/1", item: "acme/app#1", pull: "acme/app#9" };

  it("closes with evidence it checked itself, and links it", async () => {
    calls.length = 0;
    column = "Review";
    const out = await run("pm_close_done", done);
    expect(out).toMatchObject({ closed: "acme/app#1" });
    expect(calls).toEqual([
      "PATCH /issues/1 closed",
      "POST /issues/1/comments",
    ]);
    expect(actions).toContain("close");
  });

  it("counts only production deploys, and takes a passing QA report instead", async () => {
    calls.length = 0;
    column = "Review";
    environment = "staging";
    await expect(run("pm_close_done", done)).rejects.toThrow(
      "no passed deploy",
    );
    qaComments = report("Pass", "User");
    await expect(run("pm_close_done", done)).rejects.toThrow(
      "no passed deploy",
    );
    qaComments = report("Product failure in 1 of 2 steps");
    await expect(run("pm_close_done", done)).rejects.toThrow(
      "no passed deploy",
    );
    qaComments = report("Pass");
    expect(await run("pm_close_done", done)).toMatchObject({
      closed: "acme/app#1",
      evidence: ["QA passed: https://github.com/acme/app/pull/9#c1"],
    });
    environment = "production";
    qaComments = [];
  });

  it("won't close without a passed deploy, an unmerged PR or a card waiting for UAT", async () => {
    calls.length = 0;
    column = "Review";
    evidenceState = "failure";
    await expect(run("pm_close_done", done)).rejects.toThrow(
      "no passed deploy",
    );
    evidenceState = "success";
    merged = false;
    await expect(run("pm_close_done", done)).rejects.toThrow("hasn't merged");
    merged = true;
    column = "Testing";
    await expect(run("pm_close_done", done)).rejects.toThrow("people to test");
    expect(calls).toEqual([]);
  });

  it("asks once when people move cards to Done, then never again", async () => {
    calls.length = 0;
    actions.length = 0;
    column = "Review";
    const first = await run("pm_close_done", { ...done, people_close: true });
    expect(first).toMatchObject({ asked: true });
    const again = await run("pm_close_done", { ...done, people_close: true });
    expect(again).toMatchObject({ asked: false });
    expect(calls).toEqual([]);
  });

  it("reads spend against the cap with wording and a draft, changing nothing", async () => {
    calls.length = 0;
    const out = asObject(await run("limits", {}));
    const [org] = z.array(z.record(z.string(), z.unknown())).parse(out.orgs);
    expect(org).toMatchObject({ level: "urgent", capUsd: 100 });
    expect(asObject(org.checkinItem).urgent).toBe(true);
    expect(z.string().parse(org.draftRequest)).toContain("approve or submit");
    expect(calls).toEqual([]);
  });

  it("shows spend outside a check-in only to the organization's admins", async () => {
    await expect(run("limits", {}, asker("member"))).rejects.toThrow("admins");
    await expect(run("limits", {}, asker())).rejects.toThrow("admins");
    for (const admin of ["root", "owner"]) {
      const out = asObject(await run("limits", {}, asker(admin)));
      const [org] = z.array(z.record(z.string(), z.unknown())).parse(out.orgs);
      expect(org).toMatchObject({ capUsd: 100 });
    }
  });
});

describe("PM prompts", () => {
  const { coordinator } = pmFixture();
  Object.assign(coordinator, {
    listBoards: async () => [],
    listRepositories: async () => [],
    taskForConversation: async () => undefined,
    kadoOrgFor: async () => undefined,
    getOrgSettings: async () => ({
      days: ["Mon"],
      start: "09:00",
      end: "17:00",
      timeZone: "UTC",
    }),
  });
  coordinator.checkins.getChannelNotes = async () => [];

  it("lets a person ask to clean up: one-line reasons, borderline listed", async () => {
    const prompt = await systemPrompt(coordinator)(context);
    expect(prompt).toContain("Closing on request");
    expect(prompt).toContain(
      "stale, duplicates, superseded, or done but never moved",
    );
    expect(prompt).toContain("one-line reason");
    expect(prompt).toContain("List the borderline ones separately");
    expect(prompt).toContain("Never do this unasked");
  });

  it("carries only what needs a person, with a decision and a recommendation", async () => {
    const prompt = await checkinInstructions(coordinator)(context, "acme/1");
    expect(prompt).toContain("Leave out anything the Lead resolved");
    expect(prompt).toContain("the one decision needed and your recommendation");
    expect(prompt).toContain("at 70% of the month's pace");
    expect(prompt).toContain("at 90% it's an urgent item");
  });

  it("asks for Urgent and Quick decisions groups, one-line bullets, short links and no tool names", async () => {
    const prompt = await checkinInstructions(coordinator)(context, "acme/1");
    expect(prompt).toContain("`*Urgent (N)*`, then `*Quick decisions (N)*`");
    expect(prompt).toContain(
      "`• <link> — <short blocker> → <question + short recommendation>`",
    );
    expect(prompt).toContain("never `owner/repo#12`");
    expect(prompt).toContain("Never name Kado's tools");
    expect(prompt).toContain('no "still running" lines');
  });
});

const backlogCard = (
  number: number,
  over: Partial<ReplenishCandidateInput> = {},
): ReplenishCandidateInput => ({
  contentId: `I_${number}`,
  itemId: `PVTI_${number}`,
  ref: `acme/app#${number}`,
  number,
  title: `Task ${number}`,
  body: "Detailed scope and acceptance criteria.",
  state: "OPEN",
  column: "Backlog",
  labels: [],
  assignees: [],
  ...over,
});

describe("backlog replenishment selection", () => {
  const policy = ReplenishPolicy.parse({
    targetReadyCount: 4,
    from: ["Backlog", "Icebox"],
    mode: "auto",
  });

  it("returns [] when policy is unset, ready is full, WIP is full, or over budget", () => {
    const candidates = [backlogCard(1), backlogCard(2)];
    expect(
      selectReplenishmentCandidates({
        policy: undefined,
        readyCount: 0,
        idleWipSlots: 4,
        overBudget: false,
        candidates,
      }),
    ).toEqual([]);
    expect(
      selectReplenishmentCandidates({
        policy,
        readyCount: 4,
        idleWipSlots: 4,
        overBudget: false,
        candidates,
      }),
    ).toEqual([]);
    expect(
      selectReplenishmentCandidates({
        policy,
        readyCount: 5,
        idleWipSlots: 4,
        overBudget: false,
        candidates,
      }),
    ).toEqual([]);
    expect(
      selectReplenishmentCandidates({
        policy,
        readyCount: 1,
        idleWipSlots: 0,
        overBudget: false,
        candidates,
      }),
    ).toEqual([]);
    expect(
      selectReplenishmentCandidates({
        policy,
        readyCount: 1,
        idleWipSlots: -2,
        overBudget: false,
        candidates,
      }),
    ).toEqual([]);
    expect(
      selectReplenishmentCandidates({
        policy,
        readyCount: 1,
        idleWipSlots: 4,
        overBudget: true,
        candidates,
      }),
    ).toEqual([]);
  });

  it("excludes blocked, dependency-waiting, human-assigned, unscoped, closed, and non-from cards", () => {
    const selected = selectReplenishmentCandidates({
      policy,
      readyCount: 0,
      idleWipSlots: 10,
      overBudget: false,
      kadoLogins: ["kado", "kado-bot[bot]"],
      blockedLabels: ["on-hold"],
      candidates: [
        backlogCard(1, { openWaitsOn: ["acme/app#99"] }),
        backlogCard(2, { labels: ["blocked"] }),
        backlogCard(3, { labels: ["kado:needs-help"] }),
        backlogCard(4, { labels: ["on-hold"] }),
        backlogCard(5, { assignees: ["dana"] }),
        backlogCard(6, { assignees: ["kado", "dana"] }),
        backlogCard(7, { body: "   " }),
        backlogCard(8, { body: undefined }),
        backlogCard(9, { state: "CLOSED" }),
        backlogCard(10, { column: "Doing" }),
        backlogCard(11, { assignees: ["kado"] }),
        backlogCard(12, { column: "Icebox" }),
      ],
    });
    expect(selected.map((c) => c.number)).toEqual([11, 12]);
  });

  it("orders deterministically by priority label, then from-column order, then lowest issue number", () => {
    expect(priorityRank(["bug", "priority:high"])).toBe(1);
    expect(priorityRank(["P0"])).toBe(0);
    expect(priorityRank(["docs"])).toBe(Number.POSITIVE_INFINITY);

    const selected = selectReplenishmentCandidates({
      policy: { ...policy, targetReadyCount: 6 },
      readyCount: 0,
      idleWipSlots: 10,
      overBudget: false,
      candidates: [
        backlogCard(20, { column: "Backlog" }),
        backlogCard(5, { column: "Icebox" }),
        backlogCard(15, { labels: ["priority:medium"] }),
        backlogCard(12, { labels: ["p1"], column: "Icebox" }),
        backlogCard(14, { labels: ["priority:high"], column: "Backlog" }),
        backlogCard(30, { labels: ["p0"] }),
      ],
    });
    expect(selected.map((c) => c.number)).toEqual([30, 14, 12, 15, 20, 5]);
  });

  it("deduplicates repeated cards across from columns and returns [] for whitespace-only from", () => {
    expect(
      selectReplenishmentCandidates({
        policy: { ...policy, from: ["   "] },
        readyCount: 0,
        idleWipSlots: 4,
        overBudget: false,
        candidates: [backlogCard(1)],
      }),
    ).toEqual([]);

    const selected = selectReplenishmentCandidates({
      policy,
      readyCount: 0,
      idleWipSlots: 4,
      overBudget: false,
      candidates: [
        backlogCard(10, { column: "Icebox", labels: [] }),
        backlogCard(10, { column: "Backlog", labels: ["p1"] }),
        backlogCard(11, { itemId: "PVTI_10", column: "Backlog" }),
      ],
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      number: 10,
      fromColumn: "Backlog",
      priority: 1,
    });
  });

  it("caps at min(targetReadyCount - readyCount, idleWipSlots, maxPerSweep)", () => {
    const capped = ReplenishPolicy.parse({
      targetReadyCount: 6,
      from: ["Backlog"],
      mode: "propose",
      maxPerSweep: 2,
    });
    const cards = [1, 2, 3, 4, 5].map((n) => backlogCard(n));

    expect(
      selectReplenishmentCandidates({
        policy: capped,
        readyCount: 1,
        idleWipSlots: 4,
        overBudget: false,
        candidates: cards,
      }).map((c) => c.number),
    ).toEqual([1, 2]);

    expect(
      selectReplenishmentCandidates({
        policy: { ...capped, maxPerSweep: 5 },
        readyCount: 4,
        idleWipSlots: 4,
        overBudget: false,
        candidates: cards,
      }).map((c) => c.number),
    ).toEqual([1, 2]);

    expect(
      selectReplenishmentCandidates({
        policy: { ...capped, maxPerSweep: 5 },
        readyCount: 1,
        idleWipSlots: 1,
        overBudget: false,
        candidates: cards,
      }).map((c) => c.number),
    ).toEqual([1]);
  });
});

const setupReplenishTool = (over: {
  replenish?: ReturnType<typeof ReplenishPolicy.parse>;
  overBudget?: boolean;
  budgetError?: Error;
  room?: { used: number; limit: number };
  extraItems?: Array<Record<string, unknown>>;
  extraIssues?: Record<number, Record<string, JsonValue>>;
  blockedByResponse?: (issueNumber: number) => JsonValue;
}) => {
  const calls: Array<string> = [];
  const actions: Array<{ item: string; action: string; detail?: string }> = [];
  const blockedBy =
    over.blockedByResponse ??
    ((num: number) => (num === 4 ? [{ number: 99, state: "open" }] : []));
  const issues = new Map(
    Object.entries({
      1: {
        number: 1,
        title: "Ready item",
        body: "Already ready",
        state: "open",
        labels: [],
        assignees: [],
      },
      2: {
        number: 2,
        title: "Unprioritized backlog",
        body: "Build feature 2",
        state: "open",
        labels: [],
        assignees: [],
      },
      3: {
        number: 3,
        title: "High priority backlog",
        body: "Build feature 3",
        state: "open",
        labels: [{ name: "p0" }],
        assignees: [],
      },
      4: {
        number: 4,
        title: "Blocked backlog",
        body: "Build feature 4",
        state: "open",
        labels: [],
        assignees: [],
      },
      5: {
        number: 5,
        title: "Human assigned",
        body: "Build feature 5",
        state: "open",
        labels: [],
        assignees: [{ login: "dana" }],
      },
      6: {
        number: 6,
        title: "Unscoped",
        body: "   ",
        state: "open",
        labels: [],
        assignees: [],
      },
      ...over.extraIssues,
    }),
  );
  const { github, coordinator } = pmFixture();
  Object.assign(github, {
    visibleOwner: () => undefined,

    setColumn: async () => {
      calls.push("setColumn");
    },
    items: async () => [
      {
        itemId: "PVTI_1",
        contentId: "I_1",
        issue: "acme/app#1",
        title: "Ready item",
        kind: "Issue",
        state: "OPEN",
        columns: { Status: "Ready" },
        labels: [],
        assignees: [],
        updatedAt: "2026-11-15T00:00:00Z",
        archived: false,
      },
      ...[2, 3, 4, 5, 6].map((n) => ({
        itemId: `PVTI_${n}`,
        contentId: `I_${n}`,
        issue: `acme/app#${n}`,
        title: `Issue ${n}`,
        kind: "Issue",
        state: "OPEN",
        columns: { Status: "Backlog" },
        labels: [],
        assignees: [],
        updatedAt: "2026-11-15T00:00:00Z",
        archived: false,
      })),
      ...(over.extraItems ?? []),
    ],
    issueRequest: async (
      ...[, , method, path]: Parameters<AssistantGitHub["issueRequest"]>
    ) => {
      if (method !== "GET") {
        calls.push(`${method} ${path}`);
        return {};
      }
      const blockedMatch = /^\/issues\/(\d+)\/dependencies\/blocked_by/.exec(
        path,
      );
      if (blockedMatch) {
        return blockedBy(Number(blockedMatch[1]));
      }
      const issueMatch = /^\/issues\/(\d+)$/.exec(path);
      if (issueMatch) {
        return issues.get(issueMatch[1]) ?? {};
      }
      return {};
    },
  });
  Object.assign(coordinator, {
    listBoards: async () => [
      {
        board: "acme/1",
        settings: {
          field: "Status",
          columns: {},
          ready: ["Ready"],
          ...(over.replenish && { replenish: over.replenish }),
        },
      },
    ],
    budgetReached: async () => {
      if (over.budgetError) {
        throw over.budgetError;
      }
      return over.overBudget ? { capped: true } : undefined;
    },
    pools: {
      drinking: async () => over.room,
    },
    taskForConversation: async () => undefined,
    checkins: {
      getItem: async (item: string) => ({
        item,
        actions: actions.filter((a) => a.item === item),
      }),
      noteAction: async (item: string, action: string, detail?: string) => {
        actions.unshift({ item, action, detail });
      },
    },
  });
  const tool = checkinTools({ github, coordinator }).find(
    (t) => t.spec.name === "pm_replenish",
  )!;
  return { tool, calls, actions };
};

describe("pm_replenish check-in tool", () => {
  const checkin: AssistantContext = { ...context, checkin: "acme/1" };

  it("refuses outside check-ins and returns disabled when replenish is unset", async () => {
    const { tool } = setupReplenishTool({});
    await expect(tool.run({ board: "acme/1" }, asker("dana"))).rejects.toThrow(
      "only a check-in",
    );
    expect(await tool.run({ board: "acme/1" }, checkin)).toEqual({
      board: "acme/1",
      enabled: false,
      candidates: [],
      cardChanges: [],
    });
  });

  it("proposes ordered batch promotion with add_assignees without mutating the board and deduplicates repeat calls", async () => {
    const { tool, calls, actions } = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 4,
        from: ["Backlog"],
        mode: "propose",
      }),
      room: { used: 1, limit: 3 },
    });
    const out = asObject(await tool.run({ board: "acme/1" }, checkin));
    expect(out.enabled).toBe(true);
    expect(out.mode).toBe("propose");
    expect(out.targetColumn).toBe("Ready");
    expect(out.readyCount).toBe(1);
    expect(out.idleWipSlots).toBe(2);
    expect(
      z
        .array(z.unknown())
        .parse(out.candidates)
        .map((c) => asObject(c).ref),
    ).toEqual(["acme/app#3", "acme/app#2"]);
    expect(out.cardChanges).toEqual([
      { issue: "acme/app#3", column: "Ready", add_assignees: ["kado"] },
      { issue: "acme/app#2", column: "Ready", add_assignees: ["kado"] },
    ]);
    expect(calls).toEqual([]);
    expect(actions).toHaveLength(1);
    expect(actions[0].action).toBe("replenish_propose");

    await tool.run({ board: "acme/1" }, checkin);
    expect(actions).toHaveLength(1);
  });

  it("counts only eligible Ready cards and stops on overBudget, ready full, or zero idle WIP", async () => {
    const ineligibleReady = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 2,
        from: ["Backlog"],
        mode: "propose",
      }),
      room: { used: 0, limit: 4 },
      extraItems: [
        {
          itemId: "PVTI_7",
          contentId: "I_7",
          issue: "acme/app#7",
          title: "Blocked ready",
          kind: "Issue",
          state: "OPEN",
          columns: { Status: "Ready" },
          labels: ["blocked"],
          assignees: [],
          updatedAt: "2026-11-15T00:00:00Z",
          archived: false,
        },
        {
          itemId: "PVTI_8",
          contentId: "I_8",
          issue: "acme/app#8",
          title: "Human ready",
          kind: "Issue",
          state: "OPEN",
          columns: { Status: "Ready" },
          labels: [],
          assignees: ["dana"],
          updatedAt: "2026-11-15T00:00:00Z",
          archived: false,
        },
      ],
      extraIssues: {
        7: {
          number: 7,
          title: "Blocked ready",
          body: "Scope",
          state: "open",
          labels: [{ name: "blocked" }],
          assignees: [],
        },
        8: {
          number: 8,
          title: "Human ready",
          body: "Scope",
          state: "open",
          labels: [],
          assignees: [{ login: "dana" }],
        },
      },
    });
    const out = asObject(
      await ineligibleReady.tool.run({ board: "acme/1" }, checkin),
    );
    expect(out.readyCount).toBe(1);
    expect(
      z
        .array(z.unknown())
        .parse(out.candidates)
        .map((c) => asObject(c).ref),
    ).toEqual(["acme/app#3"]);

    const overBudget = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 4,
        from: ["Backlog"],
        mode: "propose",
      }),
      overBudget: true,
      room: { used: 0, limit: 4 },
    });
    expect(
      await overBudget.tool.run({ board: "acme/1" }, checkin),
    ).toMatchObject({
      overBudget: true,
      candidates: [],
      cardChanges: [],
    });

    const fullReady = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 1,
        from: ["Backlog"],
        mode: "propose",
      }),
      room: { used: 0, limit: 4 },
    });
    expect(
      await fullReady.tool.run({ board: "acme/1" }, checkin),
    ).toMatchObject({
      readyCount: 1,
      candidates: [],
      cardChanges: [],
    });

    const zeroWip = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 4,
        from: ["Backlog"],
        mode: "propose",
      }),
      room: { used: 2, limit: 2 },
    });
    expect(await zeroWip.tool.run({ board: "acme/1" }, checkin)).toMatchObject({
      idleWipSlots: 0,
      candidates: [],
      cardChanges: [],
    });
  });

  it("fails closed on malformed non-array blocked_by payload and CoordinatorError", async () => {
    const malformed = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 3,
        from: ["Backlog"],
        mode: "propose",
      }),
      blockedByResponse: () => ({ unexpected: true }),
    });
    await expect(
      malformed.tool.run({ board: "acme/1" }, checkin),
    ).rejects.toThrow();

    const { tool } = setupReplenishTool({
      replenish: ReplenishPolicy.parse({
        targetReadyCount: 3,
        from: ["Backlog"],
        mode: "propose",
      }),
      budgetError: new CoordinatorError("bad_request", "budget store down"),
    });
    await expect(tool.run({ board: "acme/1" }, checkin)).rejects.toThrow(
      CoordinatorError,
    );
  });
});
