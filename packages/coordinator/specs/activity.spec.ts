import { describe, expect, it } from "bun:test";
import { AssistantGitHub, type GitHubApp } from "../src";
import { prDescription } from "../src/github/runs";

const activityOf = async (body: string | null) => {
  const app = {
    installationFor: async () => 1,
    request: async (_id: number, _method: string, path: string) => {
      if (path.endsWith("/issues/7")) {
        return {
          title: "Move the pin",
          body,
          state: "open",
          updated_at: "2026-11-23T00:00:00Z",
        };
      }
      return [];
    },
  } as unknown as GitHubApp;
  const github = new AssistantGitHub(
    app,
    {} as never,
    {} as never,
    {} as never,
  );
  return github.activity("acme/app#7");
};

describe("item_activity", () => {
  it("returns the description", async () => {
    expect((await activityOf("For #1.\n\nDetails.")).body).toBe(
      "For #1.\n\nDetails.",
    );
  });

  it("caps a long description and marks the cut", async () => {
    const { body } = await activityOf("x".repeat(30_000));
    expect(body.startsWith("x".repeat(20_000))).toBe(true);
    expect(body.length).toBeLessThan(20_100);
    expect(body).toContain("cut at 20000");
  });
});

describe("the follow-up prompt", () => {
  it("leaves the assistant's tools out, since runs don't have them", () => {
    const text = prDescription("Old.");
    expect(text).not.toContain("update_issue");
    expect(text).not.toContain("item_activity");
    expect(text).toContain("PR description:");
  });
});

const threadOf = async (
  comments: Array<{ login: string; body: string; at?: string }>,
) => {
  const app = {
    botLogin: "kado[bot]",
    installationFor: async () => 1,
    request: async (_id: number, _method: string, path: string) => {
      if (path.endsWith("/issues/7")) {
        return { title: "t", body: "", state: "open", updated_at: "x" };
      }
      if (path.includes("/comments")) {
        return comments.map((c, i) => ({
          user: { login: c.login },
          body: c.body,
          created_at: c.at ?? `2026-11-23T00:00:${String(i).padStart(2, "0")}Z`,
        }));
      }
      return [];
    },
  } as unknown as GitHubApp;
  const github = new AssistantGitHub(
    app,
    {} as never,
    {} as never,
    {} as never,
  );
  return (await github.activity("acme/app#7")).recent;
};

describe("item_activity comments", () => {
  it("returns a 3,000-character Kado report whole", async () => {
    const body = `<!-- kado:qa -->\n${"r".repeat(3_000)}`;
    const [c] = await threadOf([{ login: "kado[bot]", body }]);
    expect(c.text).toBe(body);
  });

  it("keeps a long Kado comment up to 20,000", async () => {
    const [c] = await threadOf([
      { login: "kado[bot]", body: "k".repeat(15_000) },
    ]);
    expect(c.text.length).toBe(15_000);
  });

  it("cuts a long comment from a person at 4,000 with the marker", async () => {
    const [c] = await threadOf([{ login: "alice", body: "p".repeat(9_000) }]);
    expect(c.text.startsWith("p".repeat(4_000))).toBe(true);
    expect(c.text).toContain("[comment cut at 4000 characters]");
    expect(c.text.length).toBeLessThan(4_100);
  });

  it("stays under the total and keeps the newest whole", async () => {
    const thread = Array.from({ length: 15 }, (_, i) => ({
      login: "kado[bot]",
      body: `${i}`.padEnd(10_000, "z"),
    }));
    const recent = await threadOf(thread);
    const total = recent.reduce((sum, e) => sum + e.text.length, 0);
    expect(total).toBeLessThan(62_000);
    expect(recent.at(-1)!.text).toBe(thread[14].body);
    expect(recent[0].text.length).toBeLessThan(1_000);
  });
});
