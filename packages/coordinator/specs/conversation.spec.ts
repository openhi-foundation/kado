import { describe, expect, it } from "bun:test";
import {
  fetchConversation,
  followUpInstructions,
  renderConversation,
  type ConversationEntry,
  type Feedback,
} from "../src";

const entry = (
  n: number,
  over: Partial<ConversationEntry> = {},
): ConversationEntry => ({
  id: `comment:${n}`,
  kind: "comment",
  author: "alice",
  at: `2026-10-${String(10 + (n % 18)).padStart(2, "0")}T10:00:00Z`,
  body: `Comment ${n}`,
  ...over,
});

const base = {
  original: "Fix it.",
  repository: "acme/app",
  number: 5,
  sha: "b".repeat(40),
};

describe("conversation in a run's prompt", () => {
  it("gives a follow-up the earlier comment its new one depends on", () => {
    const text = followUpInstructions({
      ...base,
      feedback: [
        {
          id: "comment:2",
          kind: "comment",
          author: "alice",
          body: "Put it back where I said.",
          at: "now",
        },
      ],
      conversation: [
        entry(1, {
          body: "Move the page to /docs/start. See ![before](https://x/before.png)",
        }),
        entry(2, { body: "Put it back where I said." }),
      ],
      commits: ["abc1234 feat: move page"],
      base: "main",
    });
    expect(text).toContain("## The whole conversation");
    expect(text.indexOf("Move the page to /docs/start")).toBeLessThan(
      text.indexOf("#### @alice, 2026-10-12T10:00:00Z, comment — NEW"),
    );
    expect(text).toContain("NEW since your last run: Point 1");
    expect(text).toContain('Attachments in this comment: image "before"');
    expect(text).toContain("abc1234 feat: move page");
    expect(text).toContain("Commits on this branch past `main`");
  });

  it("ranks an open review from a person over an automated reviewer's points", () => {
    const feedback: Array<Feedback> = [
      {
        id: "review_comment:9",
        kind: "review_comment",
        author: "bugbot",
        bot: true,
        body: "Rename this back.",
        path: "a.ts",
        at: "now",
      },
    ];
    const text = followUpInstructions({
      ...base,
      feedback,
      conversation: [
        entry(1, {
          id: "review:1",
          kind: "review",
          author: "kay",
          state: "CHANGES_REQUESTED",
          body: "Keep the new URL.",
        }),
        entry(9, {
          id: "review_comment:9",
          kind: "review_comment",
          author: "bugbot",
          bot: true,
          body: "Rename this back.",
        }),
      ],
    });
    expect(text).toContain(
      "@kay, 2026-10-11T10:00:00Z, review: changes requested",
    );
    expect(text).toContain("the person's review outranks the automated one");
    expect(text).toContain("### Point 1: @bugbot (automated reviewer)");
    expect(text).toContain("Point <n>: fixed");
  });

  it("keeps the newest in full and summarizes the oldest on a long thread", () => {
    const entries = Array.from({ length: 400 }, (_, i) =>
      entry(i, {
        at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        body: `Message ${i} ${"x".repeat(900)}`,
      }),
    );
    const text = renderConversation(entries, new Map(), 20_000);
    expect(text).toContain("Message 399 ");
    expect(text).toContain("older comments from 2026-01-01T00:00:00.000Z");
    expect(text).toContain("Message 360 ");
    // Oldest are a gist, not the whole 900 characters.
    expect(text).not.toContain(`Message 0 ${"x".repeat(900)}`);
    expect(text).toContain(`Message 399 ${"x".repeat(900)}`);
    expect(text).toContain("not shown");
    expect(text.length).toBeLessThan(20_000 + 8_000);
  });

  it("reads comments, reviews and threads, open or resolved", async () => {
    const app = {
      request: async (_i: number, _m: string, path: string) => {
        if (path.includes("/issues/5/comments")) {
          return [
            {
              id: 1,
              user: { login: "alice" },
              body: "Hi",
              created_at: "2026-01-01T00:00:00Z",
            },
          ];
        }
        if (path.includes("/pulls/5/reviews")) {
          return [
            {
              id: 2,
              user: { login: "kay" },
              body: "No.",
              state: "CHANGES_REQUESTED",
              submitted_at: "2026-01-02T00:00:00Z",
            },
          ];
        }
        return [
          {
            id: 3,
            user: { login: "bugbot", type: "Bot" },
            body: "Nit",
            created_at: "2026-01-03T00:00:00Z",
            path: "a.ts",
            line: 4,
          },
          {
            id: 4,
            user: { login: "kay" },
            body: "Agreed",
            created_at: "2026-01-04T00:00:00Z",
            path: "a.ts",
            line: 4,
            in_reply_to_id: 3,
          },
        ];
      },
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  isResolved: true,
                  comments: { nodes: [{ databaseId: 3 }, { databaseId: 4 }] },
                },
              ],
            },
          },
        },
      }),
    };
    const found = await fetchConversation(app as never, 1, "acme/app", 5);
    expect(found.map((e) => e.id)).toEqual([
      "comment:1",
      "review:2",
      "review_comment:3",
      "review_comment:4",
    ]);
    expect(found[2]).toMatchObject({ bot: true, resolved: true });
    expect(found[3]).toMatchObject({ reply: true, resolved: true });
  });
});
