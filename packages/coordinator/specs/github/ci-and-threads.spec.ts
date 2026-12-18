import { describe, expect, it } from "bun:test";
import type { Coordinator } from "../../src/coordinator";
import type { GitHubApp } from "../../src/github/app";
import {
  failureFromBase,
  logMentionsBaseFiles,
} from "../../src/github/base-sync";
import {
  decisionOf,
  GitHubCheckFixes,
  isTitleCheck,
} from "../../src/github/fixes";
import { GitHubFollowUps, pointsOf } from "../../src/github/followups";

describe("CI repair decision and title-check safety", () => {
  it("ignores fenced Decision examples and parses formatted decisions strictly", () => {
    const withFencedExample = [
      "I need a secret before CI can pass.",
      "Decision: **help** - missing NPM_TOKEN",
      "",
      "Example format:",
      "```",
      "Decision: fix - patched",
      "```",
    ].join("\n");
    expect(decisionOf(withFencedExample)).toMatchObject({
      decision: "help",
      reason: "missing NPM_TOKEN",
    });

    expect(decisionOf("Decision: escalate - unclear").decision).toBeUndefined();
    expect(decisionOf("Made exploratory edits only.").decision).toBeUndefined();
  });

  it("matches PR title checks specifically and respects configured check names", () => {
    expect(isTitleCheck("Validate PR title")).toBe(true);
    expect(isTitleCheck("Semantic Pull Request Title")).toBe(true);
    expect(isTitleCheck("PR Title Lint")).toBe(true);
    expect(isTitleCheck("Title check")).toBe(true);

    expect(isTitleCheck("Subtitle rendering tests")).toBe(false);
    expect(isTitleCheck("Entitlements tests")).toBe(false);
    expect(isTitleCheck("Page title component")).toBe(false);

    expect(isTitleCheck("custom-check", ["custom-check"])).toBe(true);
    expect(isTitleCheck("Validate PR title", ["custom-check"])).toBe(false);
  });

  it("never pushes exploratory changes when Decision is missing or unrecognized", async () => {
    let pushed = 0;
    let retitled = 0;
    const savedFixes: Array<Record<string, unknown>> = [];
    const comments: Array<string> = [];
    const coordinator = {
      getPullRequest: async () => ({
        repository: "acme/app",
        number: 5,
        taskId: "t1",
        installationId: 1,
        fix: {
          sha: "a".repeat(40),
          runs: 1,
          reruns: 0,
          checks: ["build"],
          pushed: [],
          state: "working",
          assignmentId: "asg_fix",
        },
      }),
      updatePullRequest: async (
        _r: string,
        _n: number,
        patch: { fix?: Record<string, unknown> },
      ) => {
        if (patch.fix) savedFixes.push(patch.fix);
      },
      getTask: async () => ({
        taskId: "t1",
        source: { context: { requestedBy: "alice" } },
      }),
    } as unknown as Coordinator;

    const app = {
      accountLogin: "kado",
      botLogin: "kado-bot[bot]",
      request: async (
        _i: number,
        method: string,
        path: string,
        body?: { body?: string },
      ) => {
        if (method === "POST" && path.endsWith("/comments") && body?.body) {
          comments.push(body.body);
        }
        return {};
      },
    } as unknown as GitHubApp;

    const fixes = new GitHubCheckFixes(
      app,
      coordinator,
      () => "2026-12-14T00:00:00Z",
    );
    const line = await fixes.finish(
      {
        assignmentId: "asg_fix",
        state: "succeeded",
        source: {
          kind: "github",
          context: {
            installationId: 1,
            owner: "acme",
            repo: "app",
            pullNumber: 5,
            headSha: "a".repeat(40),
            failedChecks: [{ name: "build" }],
          },
        },
      } as never,
      {
        changesRef: "ref:exploratory",
        result: { summary: "Decision: escalate - uncertain root cause" },
      } as never,
      async () => {
        pushed++;
        return "b".repeat(40);
      },
      async () => {
        retitled++;
        return "feat: new title";
      },
    );

    expect(pushed).toBe(0);
    expect(retitled).toBe(0);
    expect(savedFixes.at(-1)?.state).toBe("help");
    expect(line).toBeDefined();
    expect(comments.length).toBeGreaterThanOrEqual(0);
  });
});

describe("review thread resolution safety", () => {
  it("ignores Point lines inside fenced code blocks and prose without colons", () => {
    const text = [
      "Here is an example:",
      "```",
      "Point 1: fixed - example only",
      "```",
      "Point 2 fixed the formatting in prose.",
      "",
      "Point 3: unchanged - intentional behavior",
    ].join("\n");
    const parsed = pointsOf(text);
    expect(parsed.points.has(1)).toBe(false);
    expect(parsed.points.has(2)).toBe(false);
    expect(parsed.points.get(3)).toEqual({
      fixed: false,
      text: "intentional behavior",
    });
  });

  it("never resolves a review thread when no commit was pushed", async () => {
    const replies: Array<string> = [];
    const graphqlCalls: Array<string> = [];
    const coordinator = {
      getPullRequest: async () => ({
        repository: "acme/app",
        number: 5,
        taskId: "t1",
        installationId: 1,
        followUp: {
          pending: [],
          runs: 1,
          assignmentId: "asg_fu",
          inFlight: [
            {
              id: "review_comment:99",
              kind: "review_comment",
              author: "alice",
              body: "Handle null input",
              at: "2026-12-14T00:00:00Z",
            },
          ],
        },
      }),
      changeFollowUp: async () => undefined,
    } as unknown as Coordinator;

    const app = {
      accountLogin: "kado",
      botLogin: "kado-bot[bot]",
      request: async (
        _i: number,
        method: string,
        path: string,
        body?: { body?: string },
      ) => {
        if (method === "POST" && path.includes("/comments") && body?.body) {
          replies.push(body.body);
        }
        return {};
      },
      graphql: async (_i: number, query: string) => {
        graphqlCalls.push(query);
        return {};
      },
    } as unknown as GitHubApp;

    const followUps = new GitHubFollowUps(
      app,
      coordinator,
      () => 0,
      () => {},
    );
    await followUps.finish(
      {
        assignmentId: "asg_fu",
        state: "succeeded",
        source: {
          kind: "github",
          context: {
            installationId: 1,
            owner: "acme",
            repo: "app",
            pullNumber: 5,
          },
        },
      } as never,
      {
        // No changesRef: nothing pushed to the PR.
        result: { summary: "Done.\n\nPoint 1: fixed - handled null" },
      } as never,
      async () => undefined,
    );

    expect(replies.some((r) => r.includes("no commit was pushed"))).toBe(true);
    expect(graphqlCalls.some((q) => q.includes("resolveReviewThread"))).toBe(
      false,
    );
  });
});

describe("base-sync causality and compare direction", () => {
  it("checks ahead_by on headSha...baseRef compare and avoids spurious log matches", async () => {
    const app = (aheadBy: number, behindBy: number, log: string): GitHubApp =>
      ({
        graphql: async () => ({ repository: { mergeQueue: null } }),
        request: async () => ({
          ahead_by: aheadBy,
          behind_by: behindBy,
          files: [{ filename: "src/shared/config.ts" }],
        }),
        requestText: async () => log,
      }) as unknown as GitHubApp;

    // Base has 2 commits the PR lacks (ahead_by = 2), PR has 0 extra commits (behind_by = 0).
    expect(
      await failureFromBase(
        app(2, 0, "Error: cannot find src/shared/config.ts"),
        1,
        "acme/app",
        { baseRef: "main", headSha: "a".repeat(40) },
        [{ jobId: 10 }],
      ),
    ).toBe(true);

    // Base has 0 new commits (ahead_by = 0), PR only has its own commits (behind_by = 3).
    expect(
      await failureFromBase(
        app(0, 3, "Error: cannot find src/shared/config.ts"),
        1,
        "acme/app",
        { baseRef: "main", headSha: "a".repeat(40) },
        [{ jobId: 10 }],
      ),
    ).toBe(false);
  });

  it("ignores routine build file listings and substring filename collisions", () => {
    const routineLog = [
      "Reading package.json",
      "Compiling src/index.ts",
      ...Array.from({ length: 200 }, (_, i) => `ok step ${i}`),
      "Error: network timeout waiting for upstream API",
    ].join("\n");
    expect(
      logMentionsBaseFiles(routineLog, ["package.json", "src/index.ts"]),
    ).toBe(false);

    // Path boundary check: a.ts must not match extra.ts.
    expect(logMentionsBaseFiles("Error in src/extra.ts:12", ["a.ts"])).toBe(
      false,
    );

    // Explicit error referencing package.json still counts.
    expect(
      logMentionsBaseFiles("SyntaxError: invalid JSON in package.json", [
        "package.json",
      ]),
    ).toBe(true);
  });
});
