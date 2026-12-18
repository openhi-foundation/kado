import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  asObject,
  asksToMerge,
  checkinTools,
  dependenciesOf,
  mergeReadiness,
  Refused,
  createDocumentClient,
  LOCAL_AWS_CONFIG,
  FileArtifactStore,
  AssistantGitHub,
  GitHubApp,
  GitHubBoards,
  RepositoryAccess,
  Coordinator,
} from "../src";
import type { AssistantContext } from "../src";

interface Fake {
  draft?: boolean;
  state?: string;
  merged?: boolean;
  mergeable_state?: string;
  body?: string;
  decision?: string | null;
  reviews?: Array<{ user: { login: string }; state: string }>;
  threads?: number;
  checks?: Array<{ name: string; status: string; conclusion: string | null }>;
  behind?: number;
  attempt?: number;
}

const pullDetails = (key: string, num: string, p: Fake) => {
  return {
    state: p.state ?? "open",
    merged: p.merged,
    draft: p.draft,
    node_id: `PR_${key}_${num}`,
    body: p.body,
    html_url: `https://github.com/${key}/pull/${num}`,
    mergeable_state: p.mergeable_state ?? "clean",
    user: { login: "kado" },
    base: { ref: "main" },
    head: { sha: `sha${num}` },
    requested_reviewers: [],
  };
};

const workflowFailures = (q?: Fake) => {
  return {
    workflow_runs: (q?.checks ?? [])
      .filter((c) => c.conclusion === "failure")
      .map((c, i) => ({
        id: i + 1,
        name: c.name,
        conclusion: c.conclusion,
        run_attempt: q?.attempt ?? 1,
      })),
  };
};

const world = (pulls: Record<string, Fake>, kados: string[] = []) => {
  const calls: Array<string> = [];
  const coordinator = Object.assign(
    new Coordinator({
      client: createDocumentClient({
        ...LOCAL_AWS_CONFIG,
        endpoint: "http://127.0.0.1:1",
      }),
      tableName: "readiness",
      artifacts: new FileArtifactStore("readiness"),
    }),
    {
      getPullRequest: async (repository: string, number: number) =>
        kados.includes(`${repository}#${number}`)
          ? { repository, number }
          : undefined,
      checkins: {
        noteAction: async () => undefined,
      },
    },
  );
  const app = new GitHubApp({
    appId: "1",
    appSlug: "readiness",
    accountLogin: "kado",
    privateKey: "unused",
    webhookSecret: "unused",
  });
  const readPull = (key: string, path: string) => {
    const [, , num, resource] = path.split("?")[0].split("/");
    const p = pulls[`${key}#${num}`];
    if (resource === "reviews") {
      return p?.reviews ?? [];
    }
    if (p) {
      return pullDetails(key, num, p);
    }
    throw new Error(`unexpected GET /repos/${key}${path}`);
  };
  const pullForSha = (key: string, path: string, pattern: RegExp) =>
    pulls[`${key}#${pattern.exec(path)?.[1]}`];
  const behindBy = (key: string, path: string) =>
    pullForSha(key, path, /\.\.\.sha(\d+)/)?.behind ?? 0;
  const readChecks = (key: string, path: string) => {
    const sha = /\/commits\/sha(\d+)\/check-runs/.exec(path);
    if (sha) {
      return { check_runs: pulls[`${key}#${sha[1]}`]?.checks ?? [] };
    }
    if (path.startsWith("/actions/runs")) {
      return workflowFailures(pullForSha(key, path, /head_sha=sha(\d+)/));
    }
    throw new Error(`unexpected GET /repos/${key}${path}`);
  };
  const github = Object.assign(
    new AssistantGitHub(
      app,
      coordinator,
      new GitHubBoards(app, coordinator),
      new RepositoryAccess(app),
    ),
    {
      visibleOwner: () => undefined,
      requireRole: async () => undefined,
      ownerGraphql: async (
        owner: string,
        q: string,
        v: Record<string, unknown>,
      ) => {
        if (q.includes("markPullRequestReadyForReview")) {
          calls.push(`ready ${String(v.id)}`);
          const marked = Object.entries(pulls).find(
            ([ref]) => `PR_${ref.replace("#", "_")}` === v.id,
          );
          if (marked) {
            marked[1].draft = false;
          }
          return {};
        }
        const p = pulls[`${owner}/${String(v.repo)}#${String(v.number)}`];
        return {
          repository: {
            pullRequest: {
              reviewDecision: p.decision ?? null,
              reviewThreads: {
                nodes: Array.from({ length: p.threads ?? 0 }, () => ({
                  isResolved: false,
                })),
              },
            },
          },
        };
      },
      issueRequest: async (
        ...[owner, repo, method, path]: Parameters<
          AssistantGitHub["issueRequest"]
        >
      ) => {
        const full = `/repos/${owner}/${repo}${path}`;
        const key = `${owner}/${repo}`;
        if (method !== "GET") {
          calls.push(`${method} ${full}`);
          return {};
        }
        if (/^\/pulls\/\d+(?:\/reviews.*)?$/.test(path)) {
          return readPull(key, path);
        }
        if (path.includes("/compare/")) {
          return {
            behind_by: behindBy(key, path),
          };
        }
        return readChecks(key, path);
      },
    },
  );
  return { github, coordinator, calls };
};

const green = [{ name: "build", status: "completed", conclusion: "success" }];
const approved = [{ user: { login: "karen" }, state: "APPROVED" }];
const context: AssistantContext = {
  team: "T",
  channel: "C",
  threadTs: "t",
  user: "kado",
  userName: "Kado",
  owners: ["tailspin", "mercuryco"],
  checkin: "mercuryco/1",
  post: async () => undefined,
};

describe("merge readiness", () => {
  it("is ready when nothing is in the way", async () => {
    const { github } = world({
      "acme/app#1": { checks: green, decision: "APPROVED", reviews: approved },
    });
    const r = await mergeReadiness(github, "acme/app#1", ["acme"]);
    expect(r.ready).toBe(true);
    expect(r.blockers).toEqual([]);
  });

  it("reports each blocker", async () => {
    const { github } = world({
      "acme/app#1": {
        draft: true,
        mergeable_state: "blocked",
        decision: "CHANGES_REQUESTED",
        reviews: [{ user: { login: "sam" }, state: "CHANGES_REQUESTED" }],
        threads: 2,
        behind: 3,
        checks: [
          { name: "lint", status: "completed", conclusion: "failure" },
          { name: "test", status: "in_progress", conclusion: null },
        ],
      },
    });
    const r = await mergeReadiness(github, "acme/app#1", ["acme"]);
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.kind).toSorted()).toEqual([
      "behind",
      "changes_requested",
      "checks_failing",
      "checks_running",
      "draft",
      "unresolved_threads",
    ]);
  });

  it("reports missing reviews and conflicts", async () => {
    const { github } = world({
      "acme/app#1": {
        mergeable_state: "dirty",
        decision: "REVIEW_REQUIRED",
        checks: green,
      },
    });
    const r = await mergeReadiness(github, "acme/app#1", ["acme"]);
    expect(r.blockers.map((b) => b.kind).toSorted()).toEqual([
      "conflicting",
      "review_missing",
    ]);
  });

  it("follows a dependency into another repository", async () => {
    const { github } = world({
      "mercuryco/mercury#36": {
        body: "Depends on tailspin/gadgets#38",
        checks: green,
      },
      "tailspin/gadgets#38": {
        draft: true,
        checks: green,
        reviews: approved,
      },
    });
    const r = await mergeReadiness(github, "mercuryco/mercury#36", [
      "tailspin",
      "mercuryco",
    ]);
    expect(r.ready).toBe(false);
    expect(r.blockers[0]).toMatchObject({
      kind: "dependency",
      pull: "tailspin/gadgets#38",
      link: "https://github.com/tailspin/gadgets/pull/38",
    });
    expect(r.blockers[0].detail).toContain("it's a draft");
  });

  it("is ready once its dependency merged", async () => {
    const { github } = world({
      "a/x#1": { body: "blocked by a/y#2", checks: green },
      "a/y#2": { merged: true, state: "closed" },
    });
    expect((await mergeReadiness(github, "a/x#1", ["a"])).ready).toBe(true);
  });

  it("finds dependencies in a description", () => {
    expect(
      dependenciesOf(
        "Depends on #4 and requires https://github.com/o/r/pull/5",
        "a/b",
      ).toSorted(),
    ).toEqual(["a/b#4", "o/r#5"]);
  });

  it("counts a sibling only when told to merge it first", () => {
    const b820 =
      "Part of one change across mercuryco/mercury#36.\n\nIt ships in `log-only` mode first, then enforcing.";
    const b2709 =
      "Part of one change across tailspin/gadgets#38.\n\nMerge the Gadgets PR first.";
    expect(dependenciesOf(b820, "tailspin/gadgets")).toEqual([]);
    expect(dependenciesOf(b2709, "mercuryco/mercury")).toEqual([
      "tailspin/gadgets#38",
    ]);
    expect(
      dependenciesOf(
        "Part of one change across a/b#1.\nMerge a/b#1 first.",
        "c/d",
      ),
    ).toEqual(["a/b#1"]);
  });

  it("recognises asks to merge", () => {
    expect(asksToMerge("Can you merge #3?")).toBe(true);
    expect(asksToMerge("#38 is ready to merge")).toBe(true);
    expect(asksToMerge("needs a review from Karen")).toBe(false);
  });
});

const run = (
  w: ReturnType<typeof world>,
  name: string,
  input: Record<string, unknown>,
) =>
  checkinTools({ github: w.github, coordinator: w.coordinator })
    .find((t) => t.spec.name === name)!
    .run(input, context);

describe("clear_blockers", () => {
  it("marks Kado's approved, green draft ready in the other repo, then names its merge", async () => {
    const pulls = {
      "mercuryco/mercury#36": {
        body: "Depends on tailspin/gadgets#38",
        checks: green,
      },
      "tailspin/gadgets#38": {
        draft: true,
        checks: green,
        reviews: approved,
      },
    };
    const w = world(pulls, ["tailspin/gadgets#38"]);
    const out = asObject(
      await run(w, "clear_blockers", {
        pull: "mercuryco/mercury#36",
      }),
    );
    expect(w.calls).toEqual(["ready PR_tailspin/gadgets_38"]);
    expect(out.done).toEqual(["marked tailspin/gadgets#38 ready for review"]);
    // Its own blockers are cleared; it's #38's merge that's left.
    expect(out.ready).toBe(false);
    const [blocker] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(out.blockers);
    expect(z.string().parse(blocker.detail)).toContain("it is ready to merge");
  });

  it("leaves a draft that nobody approved, and PRs that aren't Kado's", async () => {
    const w = world(
      {
        "a/x#1": { draft: true, checks: green },
        "a/y#2": { draft: true, checks: green, reviews: approved, behind: 1 },
      },
      ["a/x#1"],
    );
    await run(w, "clear_blockers", { pull: "a/x#1" });
    await run(w, "clear_blockers", { pull: "a/y#2" });
    expect(w.calls).toEqual([]);
  });

  it("updates a branch that's behind and reruns a first flaky failure once", async () => {
    const w = world(
      {
        "a/x#1": {
          behind: 2,
          checks: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      ["a/x#1"],
    );
    await run(w, "clear_blockers", { pull: "a/x#1" });
    expect(w.calls).toEqual([
      "PUT /repos/a/x/pulls/1/update-branch",
      "POST /repos/a/x/actions/runs/1/rerun-failed-jobs",
    ]);
    const again = world(
      {
        "a/x#1": {
          attempt: 2,
          checks: [
            { name: "test", status: "completed", conclusion: "failure" },
          ],
        },
      },
      ["a/x#1"],
    );
    await run(again, "clear_blockers", { pull: "a/x#1" });
    expect(again.calls).toEqual([]);
  });

  it("doesn't mark a draft ready when changes were requested", async () => {
    const w = world(
      {
        "a/x#1": {
          draft: true,
          checks: green,
          reviews: [
            { user: { login: "karen" }, state: "APPROVED" },
            { user: { login: "sam" }, state: "CHANGES_REQUESTED" },
          ],
        },
      },
      ["a/x#1"],
    );
    await run(w, "clear_blockers", { pull: "a/x#1" });
    expect(w.calls).toEqual([]);
  });
});

describe("checkin_changes", () => {
  it("refuses a ready-to-merge ask for a PR that isn't ready", async () => {
    const w = world({ "a/x#1": { draft: true, checks: green } });
    const tools = checkinTools({
      github: w.github,
      coordinator: w.coordinator,
    });
    const changes = tools.find((t) => t.spec.name === "checkin_changes")!;
    await expect(
      changes.run(
        {
          board: "mercuryco/1",
          items: [
            { item: "a/x#1", state: "ready to merge", waitingOn: ["alice"] },
          ],
        },
        context,
      ),
    ).rejects.toBeInstanceOf(Refused);
  });

  it("finds the sibling PR from #36's wording", async () => {
    const body =
      "Part of one change across tailspin/gadgets#38.\n\nMerge the Gadgets PR first.";
    expect(dependenciesOf(body, "mercuryco/mercury")).toEqual([
      "tailspin/gadgets#38",
    ]);
    const { github } = world({
      "mercuryco/mercury#36": { body, checks: green },
      "tailspin/gadgets#38": { draft: true, checks: green },
    });
    const r = await mergeReadiness(github, "mercuryco/mercury#36", [
      "mercuryco",
      "tailspin",
    ]);
    expect(r.ready).toBe(false);
    expect(r.blockers[0].pull).toBe("tailspin/gadgets#38");
  });

  it("refuses a merge ask in an urgent DM for a PR that isn't ready", async () => {
    const w = world({ "a/x#1": { draft: true, checks: green } });
    const tools = checkinTools({
      github: w.github,
      coordinator: w.coordinator,
      direct: async () => {
        throw new Error("unexpected DM");
      },
    });
    const dm = tools.find((t) => t.spec.name === "urgent_dm")!;
    await expect(
      dm.run(
        {
          person: "alice",
          items: [
            {
              item: "a/x#1",
              reason: "blocks_release",
              ask: "Can x be merged to develop?",
              pick: "merge it",
              url: "https://github.com/a/x/pull/1",
            },
          ],
        },
        context,
      ),
    ).rejects.toBeInstanceOf(Refused);
  });
});
