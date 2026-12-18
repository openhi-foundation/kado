import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  CoordinatorError,
  FileArtifactStore,
  GitHubDeliveryTarget,
  GitHubError,
  postReview,
  pullFiles,
  REVIEW,
  reviewOf,
  reviewTask,
  verifyPullHeadForReview,
  type Coordinator,
  type GitHubApp,
} from "../src";

describe("reviews", () => {
  it("are asked for in plain words", () => {
    expect(REVIEW.test(" review this please")).toBe(true);
    expect(REVIEW.test("can you review?")).toBe(true);
    expect(REVIEW.test("please review")).toBe(true);
    expect(REVIEW.test("review this PR")).toBe(true);
    expect(REVIEW.test("fix the review comments")).toBe(false);
    expect(REVIEW.test("review comments from Alice need fixing")).toBe(false);
  });

  it("become a task with the PR's head checked out and its diff to read", async () => {
    const task = await reviewTask({
      get: async <T>(path: string) =>
        (path.includes("/files?per_page=100&page=1")
          ? [
              {
                filename: "src/a.ts",
                status: "modified",
                patch: "@@ -1 +1 @@\n-a\n+b",
              },
            ]
          : {
              title: "Fix it",
              body: "Does the thing.",
              html_url: "https://github.com/acme/app/pull/5",
              head: { sha: "c".repeat(40), ref: "fix/it" },
              base: { ref: "main" },
            }) as T,
      installationId: 1,
      owner: "acme",
      repo: "app",
      number: 5,
      requestedBy: "kay",
      deliveryId: "d1",
    });
    expect(task).toMatchObject({
      kind: "review",
      repository: "acme/app",
      baseRef: "c".repeat(40),
      source: { context: { pullNumber: 5, review: 1, requestedBy: "kay" } },
    });
    expect(task.instructions).toContain("--- src/a.ts (modified)");
    expect(task.attachments).toBeUndefined();
    expect(task.instructions).toContain("@kay asked for the review.");
  });

  it("read every page of a large PR's files", async () => {
    const asked: Array<string> = [];
    const file = (n: number) => ({
      filename: `f${n}.ts`,
      status: "added",
      patch: "+x",
    });
    const task = await reviewTask({
      get: async <T>(path: string) => {
        asked.push(path);
        if (path.includes("/files?")) {
          const page = Number(path.split("page=").pop());
          const count = page === 1 ? 100 : page === 2 ? 30 : 0;
          return Array.from({ length: count }, (_, i) =>
            file((page - 1) * 100 + i),
          ) as T;
        }
        return {
          title: "Big",
          html_url: "https://github.com/acme/app/pull/6",
          head: { sha: "d".repeat(40), ref: "big" },
          base: { ref: "main" },
        } as T;
      },
      installationId: 1,
      owner: "acme",
      repo: "app",
      number: 6,
      requestedBy: "kay",
      deliveryId: "d2",
    });
    expect(asked.filter((p) => p.includes("/files?"))).toHaveLength(2);
    expect(task.instructions).toContain("--- f129.ts (added)");
  });

  it("read the agent's JSON review, or take its whole message", () => {
    const message = [
      "Looked it over.",
      "```json",
      JSON.stringify({
        summary: "Mostly good; one bug.",
        event: "APPROVE",
        comments: [
          { path: "src/a.ts", line: 3, body: "Off by one." },
          { path: "src/a.ts", line: 0, body: "dropped: no line" },
        ],
      }),
      "```",
    ].join("\n");
    expect(reviewOf(message)).toEqual({
      structured: true,
      summary: "Mostly good; one bug.",
      comments: [{ path: "src/a.ts", line: 3, body: "Off by one." }],
    });
    expect(reviewOf("LGTM")).toEqual({
      structured: false,
      summary: "LGTM",
      comments: [],
    });
  });

  it("are always posted as a comment, and move unplaceable lines into the summary", async () => {
    const posted: Array<Record<string, unknown>> = [];
    let refuse = true;
    const request = async (_m: string, _p: string, body?: unknown) => {
      posted.push(body as Record<string, unknown>);
      if (refuse && (body as { comments?: unknown }).comments) {
        refuse = false;
        throw new Error("422 line must be part of the diff");
      }
      return { html_url: "https://github.com/acme/app/pull/5#review" };
    };
    const url = await postReview(request, 5, "abc", {
      summary: "One bug.",
      comments: [{ path: "src/a.ts", line: 3, body: "Off by one." }],
    });
    expect(url).toBe("https://github.com/acme/app/pull/5#review");
    expect(posted.map((p) => p.event)).toEqual(["COMMENT", "COMMENT"]);
    expect(posted[1]).toMatchObject({
      body: "One bug.\n\n- `src/a.ts` line 3: Off by one.",
    });
    expect(posted[1].comments).toBeUndefined();
  });

  it("still land as a comment when GitHub refuses the review", async () => {
    const posted: Array<{ path: string; body: unknown }> = [];
    const app = {
      servesRepository: () => true,
      request: async (
        _i: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        if (method === "GET" && path.endsWith("/pulls/5")) {
          return { state: "open", head: { sha: "abc" } };
        }
        if (path.endsWith("/reviews")) {
          throw new Error("422 commit_id is stale");
        }
        if (method === "POST") posted.push({ path, body });
        return {};
      },
    } as unknown as GitHubApp;
    const assignment = {
      assignmentId: "asg_r",
      state: "succeeded",
      currentAttemptId: "att_r",
      source: { context: { review: 1, pullNumber: 5, headSha: "abc" } },
    };
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => assignment,
        getAttempt: async () => ({
          result: {
            kind: "no_changes",
            summary:
              '```json\n{"summary":"One bug.","comments":[{"path":"a.ts","line":3,"body":"Off by one."}]}\n```',
          },
        }),
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    await target.deliver({
      outboxId: "o",
      taskId: "t",
      assignmentId: "asg_r",
      state: "succeeded",
      source: {
        kind: "github",
        context: {
          installationId: 1,
          owner: "acme",
          repo: "app",
          defaultBranch: "main",
          review: 1,
          pullNumber: 5,
        },
      },
    } as never);
    expect(posted).toEqual([
      {
        path: "/repos/acme/app/issues/5/comments",
        body: { body: "One bug.\n\n- `a.ts` line 3: Off by one." },
      },
    ]);
  });

  it("aborts postReview and delivery when headSha moved or PR closed concurrently", async () => {
    const movedCalls: Array<{ method: string; path: string }> = [];
    await expect(
      verifyPullHeadForReview(
        async () => ({ state: "open", head: { sha: "newer" } }),
        5,
        "abc",
      ),
    ).rejects.toThrow(CoordinatorError);

    await expect(
      postReview(
        async (method, path) => {
          movedCalls.push({ method, path });
          return { state: "closed", head: { sha: "abc" } };
        },
        5,
        "abc",
        { summary: "Looks good", comments: [] },
        { verify: true },
      ),
    ).rejects.toThrow(CoordinatorError);
    expect(movedCalls.some((c) => c.method === "POST")).toBe(false);

    const deliveryPosts: Array<{ path: string }> = [];
    const app = {
      servesRepository: () => true,
      request: async (_i: number, method: string, path: string) => {
        if (method === "GET" && path.endsWith("/pulls/5")) {
          return { state: "open", head: { sha: "moved_sha" } };
        }
        deliveryPosts.push({ path });
        return {};
      },
    } as unknown as GitHubApp;
    const target = new GitHubDeliveryTarget(
      app,
      {
        getAssignment: async () => ({
          assignmentId: "asg_r",
          state: "succeeded",
          currentAttemptId: "att_r",
          source: { context: { review: 1, pullNumber: 5, headSha: "abc" } },
        }),
        getAttempt: async () => ({
          result: { kind: "no_changes", summary: "Stale review." },
        }),
        claimEvent: async () => true,
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    await expect(
      target.deliver({
        outboxId: "o",
        taskId: "t",
        assignmentId: "asg_r",
        state: "succeeded",
        source: {
          kind: "github",
          context: {
            installationId: 1,
            owner: "acme",
            repo: "app",
            defaultBranch: "main",
            review: 1,
            pullNumber: 5,
          },
        },
      } as never),
    ).rejects.toThrow(CoordinatorError);
    expect(deliveryPosts).toEqual([]);
  });

  it("fails closed on malformed payloads, non-open reviewTask PRs, and 403 errors", async () => {
    await expect(
      pullFiles(async () => ({ bad: true }) as never, 5),
    ).rejects.toThrow(z.ZodError);
    await expect(
      pullFiles(async () => {
        throw new GitHubError(403, "Forbidden");
      }, 5),
    ).rejects.toThrow(GitHubError);
    await expect(
      reviewTask({
        get: async <T>() =>
          ({
            title: "Closed",
            html_url: "https://github.com/acme/app/pull/5",
            state: "closed",
            head: { sha: "c".repeat(40), ref: "fix/it" },
            base: { ref: "main" },
          }) as T,
        installationId: 1,
        owner: "acme",
        repo: "app",
        number: 5,
        requestedBy: "kay",
        deliveryId: "d3",
      }),
    ).rejects.toThrow(CoordinatorError);
    await expect(
      postReview(
        async () => {
          throw new GitHubError(403, "Forbidden");
        },
        5,
        "abc",
        {
          summary: "Note",
          comments: [{ path: "a.ts", line: 1, body: "bug" }],
        },
      ),
    ).rejects.toThrow(GitHubError);
  });
});
