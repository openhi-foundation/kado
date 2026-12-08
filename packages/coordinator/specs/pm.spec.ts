import { describe, expect, it } from "bun:test";
import { checkinTools } from "../src/assistant/checkin-tools";
import { checkinInstructions, systemPrompt } from "../src/assistant/prompt";
import type { AssistantContext } from "../src/assistant/assistant";
import {
  closeWithEvidence,
  draftLimitRequest,
  limitItem,
  limitStatus,
  monthElapsed,
  readyToRelease,
} from "../src/checkins/pm";

const card = (
  over: Partial<{
    column: string;
    waitsOn: Array<string>;
    open: boolean;
    mergedPulls: Array<string>;
    evidence: Array<string>;
  }> = {},
) => ({
  column: "Fridge",
  waitsOn: [] as Array<string>,
  open: true,
  mergedPulls: [] as Array<string>,
  evidence: [] as Array<string>,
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

describe("limit warnings", () => {
  const spend = (used: number) => ({
    name: "spend",
    used,
    limit: 100,
    unit: "$",
  });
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

describe("PM check-in tools", () => {
  const checkin = {
    checkin: "c",
    owners: ["acme"],
  } as unknown as AssistantContext;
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

  const github: any = {
    visibleOwner: () => undefined,
    requireOrgOwner: async (_o: string, login: string) => {
      if (login !== "owner") throw new Error("not an owner");
    },
    issue: async () => ({ node_id: "N", state: "open" }),
    project: async () => ({}),
    boardQuery: async () => ({}),
    setColumn: async (
      _q: unknown,
      _p: unknown,
      _i: string,
      _f: string,
      to: string,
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
      _o: string,
      _r: string,
      method: string,
      path: string,
      body?: any,
    ) => {
      if (method !== "GET") {
        calls.push(`${method} ${path} ${body?.state ?? ""}`.trim());
        return {};
      }
      if (path.startsWith("/issues/1/dependencies/blocked_by")) {
        return blockers;
      }
      if (path.startsWith("/issues/9/comments")) return qaComments;
      if (path === "/pulls/9") return { merged, merge_commit_sha: "abc" };
      if (path.startsWith("/deployments?")) {
        return [{ id: 1, sha: "def", environment }];
      }
      if (path.startsWith("/deployments/1/statuses")) {
        return [
          { state: evidenceState, environment_url: "https://prod.example" },
        ];
      }
      if (path.startsWith("/compare/")) return { status: "ahead" };
      return {};
    },
  };
  const coordinator: any = {
    boardItems: async () => [{ board: "acme/1" }],
    listBoards: async () => [
      {
        board: "acme/1",
        settings: { field: "Status", columns: { testing: "Testing" } },
      },
    ],
    getCheckinItem: async () => ({
      item: "x",
      actions: actions.map((action) => ({ action })),
    }),
    noteCheckinAction: async (_i: string, action: string) => {
      actions.push(action);
    },
    kadoOrgFor: async () => ({ admins: ["root"] }),
    kadoOrgs: {
      isAdmin: (scope: { admins: Array<string> }, login?: string) =>
        !!login && scope.admins.includes(login),
    },
    orgSpend: async () => ({ org: "acme", costUsd: 46, capUsd: 100 }),
    spendGap: async () => undefined,
  };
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
    const person = {
      owners: ["acme"],
      login: "sam",
    } as unknown as AssistantContext;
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
    const report = (verdict: string, type = "Bot") => [
      {
        user: { type },
        body: `<!-- kado:qa -->\n**Verdict: ${verdict}.**`,
        html_url: "https://github.com/acme/app/pull/9#c1",
      },
    ];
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
    const out = (await run("limits", {})) as any;
    expect(out.orgs[0]).toMatchObject({ level: "urgent", capUsd: 100 });
    expect(out.orgs[0].checkinItem.urgent).toBe(true);
    expect(out.orgs[0].draftRequest).toContain("approve or submit");
    expect(calls).toEqual([]);
  });

  it("shows spend outside a check-in only to the organization's admins", async () => {
    const asker = (login?: string) =>
      ({ owners: ["acme"], login }) as unknown as AssistantContext;
    await expect(run("limits", {}, asker("member"))).rejects.toThrow("admins");
    await expect(run("limits", {}, asker())).rejects.toThrow("admins");
    for (const admin of ["root", "owner"]) {
      const out = (await run("limits", {}, asker(admin))) as any;
      expect(out.orgs[0]).toMatchObject({ capUsd: 100 });
    }
  });
});

describe("PM prompts", () => {
  const coordinator: any = new Proxy(
    {},
    {
      get: (_t, name) =>
        name === "then"
          ? undefined
          : async () =>
              String(name).startsWith("list") || String(name).includes("Notes")
                ? []
                : name === "getOrgSettings"
                  ? {
                      days: ["Mon"],
                      start: "09:00",
                      end: "17:00",
                      timeZone: "UTC",
                    }
                  : undefined,
    },
  );
  const context = {
    team: "T",
    channel: "C",
    threadTs: "1",
    user: "U",
    userName: "u",
    owners: ["acme"],
    post: async () => undefined,
  } as unknown as AssistantContext;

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
});
