import { describe, expect, it } from "bun:test";
import {
  GitHubError,
  requestReviewers,
  type GitHubApp,
  type OrgMemory,
  type PullRequestRecord,
} from "../src";

/** GitHub as one PR sees it: who's been asked, who reviewed, who can write. */
const github = (state: {
  requested?: Array<string>;
  reviews?: number;
  botReviews?: number;
  refuse?: boolean;
}) => {
  const asked: Array<unknown> = [];
  const writers = new Set(["sam", "ana", "lee"]);
  const app = {
    botLogin: "kado[bot]",
    accountLogin: "kado",
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      if (method === "POST" && path.endsWith("/requested_reviewers")) {
        if (state.refuse) throw new GitHubError(422, "not a collaborator");
        asked.push(body);
        return {};
      }
      if (path.endsWith("/pulls/5")) {
        return {
          user: { login: "kado[bot]" },
          requested_reviewers: (state.requested ?? []).map((login) => ({
            login,
          })),
        };
      }
      if (path.includes("/reviews")) {
        return [
          ...Array.from({ length: state.reviews ?? 0 }, () => ({
            user: { login: "ana", type: "User" },
          })),
          ...Array.from({ length: state.botReviews ?? 0 }, () => ({
            user: { login: "cursor[bot]", type: "Bot" },
          })),
        ];
      }
      if (path.endsWith("/teams?per_page=100")) {
        return [
          { slug: "platform", permission: "push" },
          { slug: "readers", permission: "pull" },
        ];
      }
      const login = /collaborators\/([^/]+)\/permission/.exec(path)?.[1];
      if (login) {
        if (!writers.has(login)) throw new GitHubError(404, "Not Found");
        return { permission: "write" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as GitHubApp;
  return { app, asked };
};

const record = (
  reviewers?: PullRequestRecord["reviewers"],
): PullRequestRecord => ({
  repository: "acme/app",
  number: 5,
  taskId: "tsk_1",
  installationId: 1,
  ...(reviewers ? { reviewers } : {}),
});

const memory = {
  list: async () => [
    {
      kind: "person",
      role: "reviewer",
      status: "active",
      subject: "lee",
      repository: "app",
      count: 7,
      lastSeenAt: "2026-10-29T00:00:00Z",
    },
    {
      kind: "person",
      role: "reviewer",
      status: "active",
      subject: "ana",
      repository: "app",
      count: 2,
      lastSeenAt: "2026-10-30T00:00:00Z",
    },
  ],
} as unknown as OrgMemory;

describe("asking for reviews", () => {
  it("asks the agent's picks who can approve, and says why", async () => {
    const { app, asked } = github({});
    const result = await requestReviewers({
      app,
      memory,
      installationId: 1,
      record: record([
        { login: "kado", why: "never" },
        { login: "stranger", why: "no access" },
        { login: "sam", why: "wrote the retry logic" },
        { login: "acme/platform", why: "owns the client" },
      ]),
    });
    expect(asked).toEqual([
      { reviewers: ["sam"], team_reviewers: ["platform"] },
    ]);
    expect(result).toEqual({
      logins: ["sam", "acme/platform"],
      line: "Asked @sam (wrote the retry logic) and @acme/platform (owns the client) to review.",
    });
  });

  it("leaves out teams that can't write to the repository", async () => {
    const { app, asked } = github({});
    const result = await requestReviewers({
      app,
      installationId: 1,
      record: record([
        { login: "acme/readers", why: "read only" },
        { login: "acme/ghosts", why: "no access" },
        { login: "sam", why: "knows it" },
      ]),
    });
    expect(asked).toEqual([{ reviewers: ["sam"] }]);
    expect(result.logins).toEqual(["sam"]);
  });

  it("falls back to the repository's usual reviewer", async () => {
    const { app, asked } = github({});
    const result = await requestReviewers({
      app,
      memory,
      installationId: 1,
      record: record([{ login: "stranger", why: "no access" }]),
    });
    expect(asked).toEqual([{ reviewers: ["lee"] }]);
    expect(result.line).toBe(
      "Asked @lee (they review app most often) to review.",
    );
  });

  it("leaves a PR alone that already has a reviewer or a review", async () => {
    for (const state of [{ requested: ["ana"] }, { reviews: 1 }]) {
      const { app, asked } = github(state);
      expect(
        await requestReviewers({
          app,
          memory,
          installationId: 1,
          record: record([{ login: "sam", why: "knows it" }]),
        }),
      ).toEqual({ logins: [] });
      expect(asked).toEqual([]);
    }
  });

  it("still asks a person when only bots have reviewed", async () => {
    const { app, asked } = github({ botReviews: 2 });
    await requestReviewers({
      app,
      installationId: 1,
      record: record([{ login: "sam", why: "knows it" }]),
    });
    expect(asked).toEqual([{ reviewers: ["sam"] }]);
  });

  it("goes on without reviewers when GitHub refuses the request", async () => {
    const { app } = github({ refuse: true });
    const logged: Array<unknown> = [];
    expect(
      await requestReviewers({
        app,
        installationId: 1,
        record: record([{ login: "sam", why: "knows it" }]),
        log: (entry) => logged.push(entry),
      }),
    ).toEqual({ logins: [] });
    expect(logged).toHaveLength(1);
  });
});
