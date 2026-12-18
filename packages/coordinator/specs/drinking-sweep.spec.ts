import { describe, expect, it } from "bun:test";
import {
  DrinkingSweep,
  type Coordinator,
  type GitHubApp,
  type GitHubBoards,
} from "../src";

const WORKING = "🍺 Drinking";

const sweepWith = (
  cards: Array<{
    id: string;
    state: string;
    waiting?: boolean;
    pr?: number;
    column?: string;
  }>,
  labels: Array<string> = ["blocked"],
) => {
  const moved: Array<[string, string]> = [];
  const requests: Array<string> = [];
  const noted: Array<string> = [];
  const coordinator = {
    listBoards: async () => [
      {
        board: "acme/1",
        settings: {
          columns: {
            working: WORKING,
            blocked: "🧊Icebox",
            testing: "🧪 Testing",
          },
        },
      },
    ],
    listBoardItems: async () =>
      cards.map((c) => ({
        contentId: `I_${c.id}`,
        board: "acme/1",
        column: c.column ?? WORKING,
      })),
    listTasks: async () =>
      cards.map((c) => ({
        taskId: `tsk_${c.id}`,
        assignmentIds: [`asg_${c.id}`],
        ...(c.waiting
          ? { waiting: { assignmentId: `asg_${c.id}`, question: "?" } }
          : {}),
        ...(c.pr ? { pullRequestNumber: c.pr } : {}),
      })),
    getAssignment: async (id: string) => {
      const c = cards.find((x) => `asg_${x.id}` === id)!;
      return {
        assignmentId: id,
        state: c.state,
        source: {
          context: {
            installationId: 1,
            owner: "acme",
            repo: "app",
            issueNumber: Number(c.id),
            issueNodeId: `I_${c.id}`,
            defaultBranch: "main",
          },
        },
      };
    },
    getTask: async () => ({}),
    noteBlocked: async (t: string) => {
      noted.push(t);
    },
  } as unknown as Coordinator;
  const boards = {
    blockedLabel: async () => "blocked",
    move: async (id: string, state: string) => {
      moved.push([id, state]);
      return [];
    },
  } as unknown as GitHubBoards;
  const app = {
    request: async (_i: number, method: string, path: string) => {
      requests.push(`${method} ${path}`);
      if (method === "GET" && !labels.includes(path.split("/").pop()!)) {
        throw new Error("404");
      }
      return {};
    },
  } as unknown as GitHubApp;
  const sweep = new DrinkingSweep(coordinator, boards, app, () => undefined);
  return { sweep, moved, requests, noted };
};

describe("DrinkingSweep", () => {
  it("blocks a paused card with the label and moves it out of Drinking", async () => {
    const { sweep, moved, requests, noted } = sweepWith([
      { id: "1", state: "waiting_for_input", waiting: true },
    ]);
    expect(await sweep.run()).toEqual({ blocked: 1, testing: 0 });
    expect(moved).toEqual([["I_1", "blocked"]]);
    expect(requests).toContain("POST /repos/acme/app/issues/1/labels");
    expect(noted).toEqual(["tsk_1"]);
  });

  it("moves the card but creates no label the repo lacks", async () => {
    const { sweep, moved, requests } = sweepWith(
      [{ id: "1", state: "failed" }],
      [],
    );
    await sweep.run();
    expect(moved).toEqual([["I_1", "blocked"]]);
    expect(requests.some((r) => r.startsWith("POST"))).toBe(false);
  });

  it("moves a finished card with no changes to testing", async () => {
    const { sweep, moved } = sweepWith([{ id: "2", state: "succeeded" }]);
    expect(await sweep.run()).toEqual({ blocked: 0, testing: 1 });
    expect(moved).toEqual([["I_2", "testing"]]);
  });

  it("leaves cards with a running or queued worker, a PR, or another column", async () => {
    const { sweep, moved } = sweepWith([
      { id: "3", state: "running" },
      { id: "4", state: "queued", waiting: true },
      { id: "5", state: "succeeded", pr: 9 },
      { id: "6", state: "failed", column: "Done" },
    ]);
    expect(await sweep.run()).toEqual({ blocked: 0, testing: 0 });
    expect(moved).toEqual([]);
  });
});
