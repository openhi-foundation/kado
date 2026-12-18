import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outcome } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  CoordinatorError,
  FileArtifactStore,
  GitHubPublisher,
  publishContextOf,
  type AttemptRecord,
  type Coordinator,
  type GitHubApp,
} from "../src";
import { scanGitHub, setOutboundGate } from "../src/guard/outbound";
import type { FollowUpRecord, PullRequestRecord } from "../src";
import { GitHubError } from "../src/github/app";
import { titleFor } from "../src/github/publisher";
import { sourceConfig } from "../src/coordinator";

/** An attempt as a run leaves it, with what each check needs filled in. */
const attemptWith = (fields: Partial<AttemptRecord>): AttemptRecord => ({
  assignmentId: "asg_1",
  attemptId: "att_1",
  workerId: "wrk_1",
  generation: 1,
  claimedAt: "2026-01-01T00:00:00.000Z",
  ...fields,
});

const head = "a".repeat(40);
const base = "b".repeat(40);

/** Push a run's changes onto a PR, capturing the commit GitHub is asked for. */
const push = async (
  mergedFrom: Array<string> | undefined,
  mergeBase?: string,
) => {
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const changesRef = await artifacts.put(
    "changes/x.json",
    Buffer.from(
      JSON.stringify({
        message: "Merge main",
        baseSha: head,
        headSha: "c".repeat(40),
        branch: "kado/x",
        files: [{ path: "a.ts", mode: "100644", contentBase64: "eA==" }],
        ...(mergedFrom ? { mergedFrom } : {}),
      }),
    ),
  );
  const commits: Array<{ parents: Array<string> }> = [];
  const app = {
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      if (path.endsWith("/git/commits") && method === "POST") {
        commits.push(body as { parents: Array<string> });
        return { sha: "f".repeat(40) };
      }
      if (path.includes("/git/commits/")) return { tree: { sha: "t" } };
      if (path.endsWith("/git/blobs")) return { sha: "blob" };
      if (path.endsWith("/git/trees")) return { sha: "tree" };
      return {};
    },
  } as unknown as GitHubApp;
  const publisher = new GitHubPublisher(app, {} as Coordinator, artifacts);
  await publisher.pushOnto(
    {
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      branchTemplate: "{type}/{slug}-{id}",
      headRef: "kado/x",
      pullNumber: 5,
    },
    attemptWith({ changesRef }),
    mergeBase,
  );
  return commits[0].parents;
};

describe("pushing onto a PR", () => {
  it("makes a merge commit only when the run really merged the base in", async () => {
    expect(await push([base], base)).toEqual([head, base]);
    // Asked to merge, but the run didn't: an ordinary commit, never a
    // merge that would drop the base's changes.
    expect(await push(undefined, base)).toEqual([head]);
    expect(await push(["9".repeat(40)], base)).toEqual([head]);
    expect(await push([base])).toEqual([head]);
  });
});

/**
 * Push onto a PR whose branch moved to `moved` while the run worked: a merge
 * of the base whose files are `touched`. Returns the pushed head, if any.
 */
const pushAfterMove = async (
  touched: Array<string>,
  parents: Array<string>,
) => {
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const changesRef = await artifacts.put(
    "changes/x.json",
    Buffer.from(
      JSON.stringify({
        message: "style: format a.ts",
        baseSha: head,
        headSha: "c".repeat(40),
        branch: "kado/x",
        files: [{ path: "a.ts", mode: "100644", contentBase64: "eA==" }],
      }),
    ),
  );
  const moved = "d".repeat(40);
  const commits: Array<{ parents: Array<string> }> = [];
  const patches: Array<unknown> = [];
  const app = {
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: { parents: Array<string> },
    ) => {
      if (path.endsWith("/git/commits") && method === "POST") {
        commits.push(body!);
        return { sha: commits.length === 1 ? "e".repeat(40) : "f".repeat(40) };
      }
      if (method === "PATCH" && path.includes("/git/refs/heads/")) {
        patches.push(body);
        if (patches.length === 1) {
          throw new GitHubError(422, "not a fast forward");
        }
        return {};
      }
      if (path.includes("/git/ref/heads/")) return { object: { sha: moved } };
      if (path.endsWith(`/git/commits/${moved}`)) {
        return {
          message: "Merge branch 'main' into kado/x",
          parents: parents.map((sha) => ({ sha })),
          tree: { sha: "t" },
        };
      }
      if (path.includes("/compare/")) {
        return { files: touched.map((filename) => ({ filename })) };
      }
      if (path.includes("/git/commits/")) return { tree: { sha: "t" } };
      if (path.endsWith("/git/trees")) return { sha: "tree" };
      return {};
    },
  } as unknown as GitHubApp;
  const publisher = new GitHubPublisher(app, {} as Coordinator, artifacts);
  const pushed = await publisher.pushOnto(
    {
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      branchTemplate: "{type}/{slug}-{id}",
      headRef: "kado/x",
      pullNumber: 5,
    },
    attemptWith({ changesRef }),
  );
  return { pushed, parents: commits.map((c) => c.parents), moved };
};

describe("a PR that moved while its fix ran", () => {
  it("puts the fix on top of the base merged in meanwhile", async () => {
    const { pushed, parents, moved } = await pushAfterMove(
      ["deploy/README.md"],
      [head, base],
    );
    expect(pushed).toBe("f".repeat(40));
    expect(parents).toEqual([[head], [moved]]);
  });

  it("leaves the fix out when the merge touched its files, or someone else pushed", async () => {
    expect(
      (await pushAfterMove(["a.ts"], [head, base])).pushed,
    ).toBeUndefined();
    expect((await pushAfterMove([], ["9".repeat(40)])).pushed).toBeUndefined();
  });
});

/** Publish a finished run asked for on PR #21, whose branch is `develop`. */
const publishOnto = async (branchMoved: boolean, times = 1) => {
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const changesRef = await artifacts.put(
    "changes/x.json",
    Buffer.from(
      JSON.stringify({
        message: "Taller video",
        baseSha: head,
        headSha: "c".repeat(40),
        branch: "kado/x",
        files: [{ path: "a.ts", mode: "100644", contentBase64: "eA==" }],
      }),
    ),
  );
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const app = {
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      calls.push({ method, path, body });
      if (path.endsWith("/git/refs/heads/develop") && method === "PATCH") {
        if (branchMoved) {
          throw new GitHubError(422, "not a fast forward");
        }
        return {};
      }
      if (path.endsWith("/git/ref/heads/develop")) {
        return { object: { sha: "9".repeat(40) } };
      }
      if (path.endsWith("/git/commits") && method === "POST") {
        return { sha: "f".repeat(40) };
      }
      if (path.includes("/git/commits/")) {
        return { tree: { sha: "t" }, message: "someone else's" };
      }
      if (path.endsWith("/git/blobs")) return { sha: "blob" };
      if (path.endsWith("/git/trees")) return { sha: "tree" };
      if (path.endsWith("/pulls/21")) {
        return { number: 21, html_url: "https://github.com/acme/app/pull/21" };
      }
      if (path.includes("/pulls?")) return [];
      if (path.endsWith("/pulls") && method === "POST") {
        return { number: 23, html_url: "https://github.com/acme/app/pull/23" };
      }
      return {};
    },
  } as unknown as GitHubApp;
  const replies: Array<string> = [];
  let task: Record<string, unknown> = {};
  const claimed = new Set<string>();
  const coordinator = {
    claimEvent: async (source: string, id: string) =>
      !claimed.has(`${source}:${id}`) &&
      Boolean(claimed.add(`${source}:${id}`)),
    listPullRequests: async () => [],
    getTask: async () => task,
    setTaskReply: async (
      _t: string,
      _k: string,
      url: string,
      extra: Record<string, unknown>,
    ) => {
      replies.push(url);
      task = { pullRequestUrl: url, ...extra };
    },
    putPullRequest: async () => undefined,
  } as unknown as Coordinator;
  const publisher = new GitHubPublisher(app, coordinator, artifacts);
  const publish = () =>
    publisher.publish(
      {
        installationId: 1,
        owner: "acme",
        repo: "app",
        issueNumber: 22,
        defaultBranch: "develop",
        branchTemplate: "{type}/{slug}-{id}",
        checks: "none",
        onto: { pullNumber: 21, headRef: "develop" },
      },
      {
        taskId: "t1",
        title: "Taller video",
        state: "succeeded",
      } as unknown as Parameters<GitHubPublisher["publish"]>[1],
      attemptWith({
        changesRef,
        result: { kind: "changes", summary: "Doubled the frame's height." },
      }),
    );
  let pull = await publish();
  for (let i = 1; i < times; i++) pull = await publish();
  return { pull, calls, replies };
};

describe("a change asked for on an open PR", () => {
  it("is pushed onto that PR's branch and said there", async () => {
    const { pull, calls, replies } = await publishOnto(false);
    expect(pull).toMatchObject({ number: 21, pushed: "f".repeat(40) });
    expect(
      calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls")),
    ).toBe(false);
    const comment = calls.find((c) => c.path.endsWith("/issues/21/comments"));
    expect(comment?.body).toMatchObject({
      body: expect.stringMatching(/^Pushed fffffff onto this PR for #22\./),
    });
    expect(replies).toEqual(["https://github.com/acme/app/pull/21"]);
  });

  it("doesn't push again or open a PR when the delivery is repeated", async () => {
    const { pull, calls } = await publishOnto(false, 2);
    expect(pull).toMatchObject({ number: 21, pushed: "f".repeat(40) });
    expect(
      calls.filter((c) => c.method === "PATCH" && c.path.endsWith("/develop")),
    ).toHaveLength(1);
    expect(
      calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls")),
    ).toBe(false);
  });

  it("opens a PR into that branch when the branch won't take it", async () => {
    const { pull, calls } = await publishOnto(true);
    expect(pull).toMatchObject({ number: 23 });
    expect(pull.pushed).toBeUndefined();
    const opened = calls.find(
      (c) => c.method === "POST" && c.path.endsWith("/pulls"),
    )!.body as { base: string; body: string };
    expect(opened.base).toBe("develop");
    expect(opened.body).toContain("I couldn't push onto #21's branch");
    expect(opened.body).toStartWith("Closes #22.");
  });
});

describe("a run's corrected PR description", () => {
  const redescribe = async (
    summary: string,
    title?: string,
    currentBody = "",
    extra: Partial<Outcome> = {},
    partial = false,
  ) => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const app = {
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        if (method === "GET") return { body: currentBody };
        calls.push({ method, path, body });
        return {};
      },
    } as unknown as GitHubApp;
    const publisher = new GitHubPublisher(
      app,
      { updatePullRequest: async () => {} } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    const changed = await publisher.redescribe(
      {
        installationId: 1,
        owner: "tailspin",
        repo: "toys",
        issueNumber: 11,
        defaultBranch: "main",
        branchTemplate: "{type}/{slug}-{id}",
        checks: { draft: ["build"], ready: [] },
        pullNumber: 17,
        headRef: "feat/x",
        followUp: true,
        ...(partial ? { partial: true } : {}),
      },
      attemptWith({
        result: {
          kind: "changes",
          summary,
          ...(title ? { title } : {}),
          ...extra,
        },
      }),
    );
    return { changed, calls };
  };

  it("replaces the PR's description, and its title when the run gives one", async () => {
    const { changed, calls } = await redescribe(
      [
        "Added the subscription to both overlays.",
        "",
        "Point 1: fixed - added PUBSUB_CONNECTION_SUBSCRIPTION",
        "PR title: feat: move onto Gadgets at 5b39549b",
        "PR description: Moves the Gadgets pin to 5b39549b.",
        "",
        "- Adds the ClickUp, GitHub and Slack providers.",
      ].join("\n"),
    );
    expect(changed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].path).toEndWith("/pulls/17");
    const body = calls[0].body as { title: string; body: string };
    expect(body.title).toBe("feat: move onto Gadgets at 5b39549b");
    expect(body.body).toStartWith(
      "Closes #11.\n\nMoves the Gadgets pin to 5b39549b.\n\n- Adds the ClickUp, GitHub and Slack providers.",
    );
    expect(body.body).not.toContain("Point 1");
    expect(body.body).not.toContain("Added the subscription");
  });

  it("keeps one Closes line when it rewrites a description that completes the issue", async () => {
    const { calls } = await redescribe(
      "PR description: Moves the pin.",
      undefined,
      "Closes #11.\n\nOld text that is long enough to stay.",
    );
    const body = (calls[0].body as { body: string }).body;
    expect(body.match(/Closes #11/g)).toHaveLength(1);
  });

  it("doesn't duplicate a Closes line the description already has", async () => {
    const { calls } = await redescribe(
      "PR description: Moves the pin.\n\nCloses #11",
    );
    const body = (calls[0].body as { body: string }).body;
    expect(body.match(/Closes #11/g)).toHaveLength(1);
  });

  it("gives a partial slice of the issue no Closes line", async () => {
    const { calls } = await redescribe(
      "PR description: Moves the pin.",
      undefined,
      "",
      {},
      true,
    );
    const body = (calls[0].body as { body: string }).body;
    expect(body).toStartWith("For #11.");
    expect(body).not.toContain("Closes");
  });

  it("writes a long description the worker carried whole", async () => {
    const description = `${"Step one. ".repeat(600)}the end`;
    const { changed, calls } = await redescribe("Done.", undefined, "", {
      description,
    });
    expect(changed).toBe(true);
    expect((calls[0].body as { body: string }).body).toContain(description);
  });

  it("never writes a description that was too long, and says so", async () => {
    const { changed, calls } = await redescribe("Done.", undefined, "", {
      descriptionTooLong: true,
    });
    expect(changed).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].path).toEndWith("/issues/17/comments");
    expect((calls[0].body as { body: string }).body).toContain(
      "longer than GitHub allows",
    );
  });

  it("takes the title the worker moved out of the summary", async () => {
    const { calls } = await redescribe(
      "Fixed it.\n\nPR description: Moves the pin to 5b39549b.",
      "feat: move onto Gadgets at 5b39549b",
    );
    expect((calls[0].body as { title: string }).title).toBe(
      "feat: move onto Gadgets at 5b39549b",
    );
  });

  it("keeps the PR's title when the run's was cut short", async () => {
    const { calls } = await redescribe(
      "Fixed it.\n\nPR description: Moves the pin to 5b39549b.",
      "feat(sdk): @…",
    );
    expect(calls[0].body).not.toHaveProperty("title");
  });

  it("keeps a real description when the run wrote only a note about it, and comments the note", async () => {
    const current = [
      "Requested with acme/app#7.",
      "",
      "Failed runs keep a plain-language reason. ".repeat(20),
      "",
      "<details><summary>Provenance</summary>\n\n- Attempt: att_0\n\n</details>",
      "",
      "Part of one change across acme/app#8.",
    ].join("\n");
    const { changed, calls } = await redescribe(
      "Moved the field.\n\nPR description: the description should drop the separate field. I didn't write a replacement.",
      undefined,
      current,
    );
    expect(changed).toBe(false);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const comment = calls.find((c) => c.path.endsWith("/issues/17/comments"))!;
    expect((comment.body as { body: string }).body).toContain(
      "> the description should drop the separate field.",
    );
  });

  it("keeps the links to the change's other PRs when it replaces the description", async () => {
    const { calls } = await redescribe(
      "PR description: Moves the pin to 5b39549b.",
      undefined,
      "Short one.\n\nPart of one change across acme/app#8.",
    );
    const body = (
      calls.find((c) => c.method === "PATCH")!.body as {
        body: string;
      }
    ).body;
    expect(body).toContain("Moves the pin to 5b39549b.");
    expect(body).toEndWith("Part of one change across acme/app#8.");
  });

  it("leaves the PR alone when the run wrote no description", async () => {
    const { changed, calls } = await redescribe(
      "Fixed the overlays.\n\nPR title: feat: something else",
    );
    expect(changed).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("committing a change set", () => {
  it("sends text inline in a few chained trees, and a blob only for binary files", async () => {
    const artifacts = new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    );
    const text = (n: number) =>
      Buffer.from(`${"x".repeat(17_000)}${n}\n`).toString("base64");
    const files = [
      ...Array.from({ length: 312 }, (_, n) => ({
        path: `src/f${n}.ts`,
        mode: "100644",
        contentBase64: text(n),
      })),
      {
        path: "logo.png",
        mode: "100644",
        contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]).toString(
          "base64",
        ),
      },
      { path: "old.ts", deleted: true },
    ];
    const changesRef = await artifacts.put(
      "changes/big.json",
      Buffer.from(
        JSON.stringify({
          message: "Big change",
          baseSha: head,
          headSha: "c".repeat(40),
          branch: "kado/x",
          files,
        }),
      ),
    );
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    let trees = 0;
    const app = {
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        calls.push({ method, path, body });
        if (path.endsWith("/git/commits") && method === "POST") {
          return { sha: "f".repeat(40) };
        }
        if (path.includes("/git/commits/")) return { tree: { sha: "t0" } };
        if (path.endsWith("/git/blobs")) return { sha: "blob" };
        if (path.endsWith("/git/trees")) return { sha: `t${++trees}` };
        return {};
      },
    } as unknown as GitHubApp;
    const publisher = new GitHubPublisher(app, {} as Coordinator, artifacts);
    await publisher.pushOnto(
      {
        installationId: 1,
        owner: "acme",
        repo: "app",
        defaultBranch: "main",
        branchTemplate: "{type}/{slug}-{id}",
        headRef: "kado/x",
        pullNumber: 5,
      },
      attemptWith({ changesRef }),
    );

    const blobs = calls.filter((c) => c.path.endsWith("/git/blobs"));
    expect(blobs).toHaveLength(1);
    const treeCalls = calls.filter((c) => c.path.endsWith("/git/trees"));
    // ~5.3 MB of text: two batches, each built on the one before.
    expect(treeCalls).toHaveLength(2);
    expect(treeCalls.map((c) => c.body.base_tree)).toEqual(["t0", "t1"]);
    const entries = treeCalls.flatMap((c) => c.body.tree);
    expect(entries).toHaveLength(files.length);
    expect(entries.find((e: any) => e.path === "src/f7.ts").content).toEndWith(
      "7\n",
    );
    expect(entries.find((e: any) => e.path === "logo.png").sha).toBe("blob");
    expect(entries.find((e: any) => e.path === "old.ts").sha).toBeNull();
    const commit = calls.find(
      (c) => c.path.endsWith("/git/commits") && c.method === "POST",
    )!;
    expect(commit.body.tree).toBe("t2");
    expect(calls.length).toBeLessThan(10);
  });
});

describe("a card's title on the repository's title types", () => {
  const types = { feat: "feat", fix: "fix", docs: "docs" };

  it("keeps an allowed type, with its scope", () => {
    expect(titleFor("fix(api): a bug", types)).toBe("fix(api): a bug");
  });

  it("maps a type the repository doesn't allow onto one it does", () => {
    expect(titleFor("chore: add dashboards", types)).toBe(
      "feat: add dashboards",
    );
    expect(titleFor("docs(web)!: add dashboards", { chore: "chore" })).toBe(
      "chore(web)!: add dashboards",
    );
  });

  it("leaves the type alone when the map has a wildcard", () => {
    expect(titleFor("chore: add dashboards", { fix: "fix", "*": "feat" })).toBe(
      "chore: add dashboards",
    );
  });

  it("leaves a title without a type, or a repository without types", () => {
    expect(titleFor("Add dashboards", types)).toBe("Add dashboards");
    expect(titleFor("docs: add dashboards", undefined)).toBe(
      "docs: add dashboards",
    );
  });
});

describe("a browser build's delivery", () => {
  const secrets = {
    values: async () => [
      { name: "qa", fields: { password: "hunter2-staging" } },
    ],
  };
  const assignment = (browser: boolean) =>
    ({ assignmentId: "asg_1", browser }) as never;

  const scanned = (browser: boolean) => {
    const publisher = new GitHubPublisher(
      {} as GitHubApp,
      {
        buildGetsBrowser: async (a: { browser: boolean }) => a.browser,
      } as unknown as Coordinator,
      {} as never,
    ).withSecrets(secrets as never);
    return publisher.withBrowserSecrets("acme", assignment(browser), async () =>
      scanGitHub("POST", "/repos/acme/app/pulls", {
        title: "t",
        body: "pw hunter2-staging",
      }),
    );
  };

  it("scans every send for the logins, and only for a build with the browser", async () => {
    setOutboundGate({ held: async () => undefined });
    expect((await scanned(true)).kind).toBe("held");
    expect((await scanned(false)).kind).toBe("clear");
  });
});

describe("members' messages the agent never got", () => {
  const ctx = {
    installationId: 1,
    owner: "acme",
    repo: "app",
    defaultBranch: "main",
    branchTemplate: "{type}/{slug}-{id}",
    issueNumber: 7,
  };
  const msg = (id: string, queued?: boolean) => ({
    id,
    author: "sam",
    body: `body ${id}`,
    at: "2026-11-20T00:00:00.000Z",
    ...(queued ? { queued } : {}),
  });
  const run = async (args: {
    state: string;
    steering: Array<ReturnType<typeof msg>>;
    delivered?: Array<string>;
    record?: boolean;
    claimed?: boolean;
    target?: boolean;
  }) => {
    const comments: Array<string> = [];
    const stored: Array<FollowUpRecord | undefined> = [];
    const coordinator = {
      claimEvent: async () => args.claimed ?? true,
      changeFollowUp: async (
        _r: string,
        _n: number,
        change: (f: FollowUpRecord | undefined) => FollowUpRecord | undefined,
      ) => {
        if (args.record === false) return undefined;
        const next = change(undefined);
        stored.push(next);
        return next;
      },
    } as unknown as Coordinator;
    const app = {
      request: async (
        _id: number,
        _method: string,
        path: string,
        body?: { body: string },
      ) => {
        if (path.endsWith("/comments")) comments.push(body!.body);
        return {};
      },
    } as unknown as GitHubApp;
    const publisher = new GitHubPublisher(
      app,
      coordinator,
      {} as FileArtifactStore,
    );
    const notice = await publisher.settleSteering(
      ctx,
      {
        assignmentId: "a1",
        state: args.state,
        steering: args.steering,
      } as never,
      { steeringDelivered: args.delivered ?? [] } as never,
      args.target === false ? undefined : { repository: "acme/app", number: 9 },
    );
    return { comments, stored, notice };
  };

  it("makes queued and undelivered live messages feedback on the PR, after the usual delay", async () => {
    const before = Date.now();
    const { stored, comments } = await run({
      state: "succeeded",
      steering: [msg("queued", true), msg("late"), msg("heard")],
      delivered: ["heard"],
    });
    const [followUp] = stored as Array<{
      pending: Array<{ id: string }>;
      dueAt: string;
    }>;
    expect(followUp.pending.map((p) => p.id)).toEqual([
      "steer:queued",
      "steer:late",
    ]);
    expect(Date.parse(followUp.dueAt)).toBeGreaterThan(before + 60_000);
    expect(comments).toEqual([]);
  });

  it("turns a message sent to a queued run that its agent never got into a follow-up", async () => {
    const { stored } = await run({
      state: "succeeded",
      steering: [msg("while-queued")],
      delivered: [],
    });
    const [followUp] = stored as Array<{ pending: Array<{ id: string }> }>;
    expect(followUp.pending.map((p) => p.id)).toEqual(["steer:while-queued"]);
  });

  it("leaves messages the agent got alone", async () => {
    const { stored, comments } = await run({
      state: "succeeded",
      steering: [msg("heard")],
      delivered: ["heard"],
    });
    expect(stored).toEqual([]);
    expect(comments).toEqual([]);
  });

  it("says on the issue they weren't applied when the run didn't finish, opened no PR, or the PR has no record", async () => {
    for (const args of [
      { state: "failed", steering: [msg("a", true)] },
      { state: "canceled", steering: [msg("a")] },
      { state: "succeeded", steering: [msg("a", true)], target: false },
      { state: "succeeded", steering: [msg("a", true)], record: false },
    ]) {
      const { stored, comments } = await run(args);
      expect(stored).toEqual([]);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain("weren't applied");
      expect(comments[0]).toContain("body a");
    }
  });

  it("settles a run once", async () => {
    const { stored, comments } = await run({
      state: "succeeded",
      steering: [msg("a", true)],
      claimed: false,
    });
    expect(stored).toEqual([]);
    expect(comments).toEqual([]);
  });
});

describe("sourceConfig", () => {
  it("reads typed fields and ignores JSON strings in context", () => {
    expect(
      sourceConfig({
        kind: "github",
        context: { checks: JSON.stringify("none") },
        branchTypes: { feat: "feat" },
      } as never),
    ).toEqual({
      checks: undefined,
      branchTypes: { feat: "feat" },
      failedChecks: undefined,
      allowed: undefined,
    });
  });
});

describe("retrying publish when GitHub already has a PR for the branch", () => {
  const publishExisting = async (initialRecord?: PullRequestRecord) => {
    const artifacts = new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    );
    const changesRef = await artifacts.put(
      "changes/x.json",
      Buffer.from(
        JSON.stringify({
          message: "Fix bug",
          baseSha: head,
          headSha: "c".repeat(40),
          branch: "kado/x",
          files: [{ path: "a.ts", mode: "100644", contentBase64: "eA==" }],
        }),
      ),
    );
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const existingPr = {
      number: 12,
      html_url: "https://github.com/acme/app/pull/12",
      created_at: "2026-11-20T00:00:00.000Z",
    };
    const app = {
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        calls.push({ method, path, body });
        if (method === "GET" && path.includes("/pulls?state=all&head=")) {
          return [existingPr];
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    } as unknown as GitHubApp;
    const records = new Map<string, PullRequestRecord>();
    if (initialRecord) {
      records.set(
        `${initialRecord.repository}#${initialRecord.number}`,
        initialRecord,
      );
    }
    const putCalls: Array<PullRequestRecord> = [];
    const replies: Array<{
      taskId: string;
      key: string;
      value: string;
      extra?: Record<string, unknown>;
    }> = [];
    const coordinator = {
      listPullRequests: async () => [],
      getPullRequest: async (repository: string, number: number) =>
        records.get(`${repository}#${number}`),
      putPullRequest: async (record: PullRequestRecord) => {
        putCalls.push(record);
        records.set(`${record.repository}#${record.number}`, record);
      },
      setTaskReply: async (
        taskId: string,
        key: string,
        value: string,
        extra?: Record<string, unknown>,
      ) => {
        replies.push({ taskId, key, value, extra });
      },
    } as unknown as Coordinator;
    const publisher = new GitHubPublisher(app, coordinator, artifacts);
    const pull = await publisher.publish(
      {
        installationId: 1,
        owner: "acme",
        repo: "app",
        issueNumber: 22,
        defaultBranch: "main",
        branchTemplate: "{type}/{slug}-{id}",
      },
      {
        taskId: "t1",
        assignmentId: "asg_1",
        title: "Fix bug",
        state: "succeeded",
      } as never,
      attemptWith({
        changesRef,
        result: { kind: "changes", summary: "Fixed the bug." },
      }),
    );
    return { pull, existingPr, calls, records, putCalls, replies };
  };

  it("recovers a missing coordinator PR record when GitHub already has the PR", async () => {
    const { pull, existingPr, calls, records, putCalls, replies } =
      await publishExisting();
    expect(pull).toEqual(existingPr);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].path).toContain("/pulls?state=all&head=");
    expect(putCalls).toHaveLength(1);
    expect(records.get("acme/app#12")).toMatchObject({
      repository: "acme/app",
      number: 12,
      taskId: "t1",
      installationId: 1,
      openedAt: "2026-11-20T00:00:00.000Z",
    });
    expect(replies).toEqual([
      {
        taskId: "t1",
        key: "pullRequestUrl",
        value: "https://github.com/acme/app/pull/12",
        extra: { pullRequestNumber: 12 },
      },
    ]);
  });

  it("preserves an existing coordinator PR record without overwriting or duplicating it", async () => {
    const existingRecord: PullRequestRecord = {
      repository: "acme/app",
      number: 12,
      taskId: "t1",
      installationId: 1,
      unverified: ["e2e"],
      reviewRequested: { at: "2026-11-20T01:00:00.000Z", logins: ["alice"] },
    };
    const { pull, existingPr, calls, records, putCalls, replies } =
      await publishExisting(existingRecord);
    expect(pull).toEqual(existingPr);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].path).toContain("/pulls?state=all&head=");
    expect(putCalls).toHaveLength(0);
    expect(replies).toEqual([]);
    expect(records.get("acme/app#12")).toEqual(existingRecord);
  });
});

describe("pre-action PR deconfliction and stacked bases", () => {
  const setupPublish = async (args: {
    readonly openPulls: unknown;
    readonly openPullsPage2?: unknown;
    readonly openPullFiles?: Record<number, unknown>;
    readonly existingForHead?: unknown;
    readonly filesError?: Error;
    readonly trackedOpen?: Array<PullRequestRecord>;
    readonly baseBranch?: string;
    readonly assignmentBaseRef?: string;
  }) => {
    const artifacts = new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    );
    const changesRef = await artifacts.put(
      "changes/x.json",
      Buffer.from(
        JSON.stringify({
          message: "feat: stack support",
          baseSha: head,
          headSha: "c".repeat(40),
          branch: "kado/x",
          files: [
            { path: "src/shared.ts", mode: "100644", contentBase64: "eA==" },
          ],
        }),
      ),
    );
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const logs: Array<Record<string, unknown>> = [];
    const app = {
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        calls.push({ method, path, body });
        if (method === "GET" && path.includes("/pulls?state=all&head=")) {
          return args.existingForHead ?? [];
        }
        if (method === "GET" && path.includes("/pulls?state=open")) {
          const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
          return page === 2 ? (args.openPullsPage2 ?? []) : args.openPulls;
        }
        const filesMatch = /\/pulls\/(\d+)\/files/.exec(path);
        if (method === "GET" && filesMatch) {
          if (args.filesError) throw args.filesError;
          return args.openPullFiles?.[Number(filesMatch[1])] ?? [];
        }
        if (path.includes("/git/commits/")) return { tree: { sha: "t" } };
        if (path.endsWith("/git/trees")) return { sha: "tree" };
        if (path.endsWith("/git/commits") && method === "POST") {
          return { sha: "f".repeat(40) };
        }
        if (path.endsWith("/git/refs") && method === "POST") return {};
        if (path.endsWith("/pulls") && method === "POST") {
          return {
            number: 99,
            html_url: "https://github.com/acme/app/pull/99",
          };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    } as unknown as GitHubApp;
    const coordinator = {
      listPullRequests: async () => args.trackedOpen ?? [],
      getPullRequest: async () => undefined,
      putPullRequest: async () => undefined,
      setTaskReply: async () => undefined,
    } as unknown as Coordinator;
    const publisher = new GitHubPublisher(app, coordinator, artifacts, (line) =>
      logs.push(line),
    );
    const context = publishContextOf({
      kind: "github",
      deliveryId: "d-pub",
      context: {
        installationId: 1,
        owner: "acme",
        repo: "app",
        issueNumber: 55,
        defaultBranch: "main",
        ...(args.baseBranch ? { baseBranch: args.baseBranch } : {}),
      },
    });
    const assignment = {
      taskId: "tsk_1",
      assignmentId: "asg_1",
      title: "feat: stack support",
      baseRef: args.assignmentBaseRef ?? "main",
      state: "succeeded",
    } as never;
    const attempt = attemptWith({
      changesRef,
      result: { kind: "changes", summary: "Implemented stack support." },
    });
    return { publisher, context, assignment, attempt, calls, logs };
  };

  it("aborts duplicate open PR for the same task before creating refs or calling POST /pulls", async () => {
    const { publisher, context, assignment, attempt, calls, logs } =
      await setupPublish({
        trackedOpen: [
          {
            repository: "acme/app",
            number: 41,
            taskId: "tsk_1",
            installationId: 1,
          },
        ],
        openPulls: [
          {
            number: 41,
            html_url: "https://github.com/acme/app/pull/41",
            head: { ref: "feat/earlier-attempt" },
            base: { ref: "main" },
          },
        ],
      });
    await expect(
      publisher.publish(context, assignment, attempt),
    ).rejects.toThrow(CoordinatorError);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(logs).toEqual([
      expect.objectContaining({
        msg: "kado.pr_collision_detected",
        kind: "duplicate",
        existingPullNumber: 41,
      }),
    ]);
  });

  it("paginates open PRs and catches closesIssue duplicates before POST /pulls", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: 1000 + i,
      html_url: `https://github.com/acme/app/pull/${1000 + i}`,
      head: { ref: `feat/other-${i}` },
      base: { ref: "main" },
    }));
    const { publisher, context, assignment, attempt, calls } =
      await setupPublish({
        openPulls: page1,
        openPullsPage2: [
          {
            number: 42,
            html_url: "https://github.com/acme/app/pull/42",
            head: { ref: "feat/manual-fix" },
            base: { ref: "main" },
            body: "Closes #55.",
          },
        ],
      });
    await expect(
      publisher.publish(context, assignment, attempt),
    ).rejects.toThrow(CoordinatorError);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("detects overlapping files on open PRs before POST /pulls and surfaces them without clobbering sibling branches", async () => {
    const { publisher, context, assignment, attempt, calls, logs } =
      await setupPublish({
        openPulls: [
          {
            number: 41,
            html_url: "https://github.com/acme/app/pull/41",
            head: { ref: "feat/sibling" },
            base: { ref: "main" },
          },
        ],
        openPullFiles: {
          41: [{ filename: "src/shared.ts", status: "modified" }],
        },
      });
    const pr = await publisher.publish(context, assignment, attempt);
    expect(pr.number).toBe(99);
    const openIdx = calls.findIndex((c) =>
      c.path.includes("/pulls?state=open"),
    );
    const filesIdx = calls.findIndex((c) => c.path.includes("/pulls/41/files"));
    const postIdx = calls.findIndex(
      (c) => c.method === "POST" && c.path.endsWith("/pulls"),
    );
    expect(openIdx).toBeGreaterThan(-1);
    expect(filesIdx).toBeGreaterThan(openIdx);
    expect(postIdx).toBeGreaterThan(filesIdx);
    expect(calls.some((c) => c.path.includes("feat/sibling"))).toBe(false);
    const posted = calls[postIdx].body as { body: string };
    expect(posted.body).toContain("PR #41");
    expect(posted.body).toContain("`src/shared.ts`");
    expect(logs).toEqual([
      expect.objectContaining({
        msg: "kado.pr_collision_detected",
        kind: "file_overlap",
      }),
    ]);
  });

  it("preserves stacked PR base branches and resolves literal HEAD to defaultBranch", async () => {
    const explicitStack = await setupPublish({
      baseBranch: "stack/s2-3",
      openPulls: [
        {
          number: 40,
          html_url: "https://github.com/acme/app/pull/40",
          head: { ref: "stack/s2-3" },
          base: { ref: "main" },
        },
      ],
      openPullFiles: {
        40: [{ filename: "src/shared.ts", status: "modified" }],
      },
    });
    await explicitStack.publisher.publish(
      explicitStack.context,
      explicitStack.assignment,
      explicitStack.attempt,
    );
    const explicitPost = explicitStack.calls.find(
      (c) => c.method === "POST" && c.path.endsWith("/pulls"),
    );
    expect(explicitPost?.body).toMatchObject({ base: "stack/s2-3" });
    // Parent PR in stack is excluded from file-overlap checks.
    expect(
      explicitStack.calls.some((c) => c.path.includes("/pulls/40/files")),
    ).toBe(false);

    const assignmentStack = await setupPublish({
      assignmentBaseRef: "stack/parent",
      openPulls: [],
    });
    await assignmentStack.publisher.publish(
      assignmentStack.context,
      assignmentStack.assignment,
      assignmentStack.attempt,
    );
    expect(
      assignmentStack.calls.find(
        (c) => c.method === "POST" && c.path.endsWith("/pulls"),
      )?.body,
    ).toMatchObject({ base: "stack/parent" });

    const symbolicHead = await setupPublish({
      assignmentBaseRef: "HEAD",
      openPulls: [],
    });
    await symbolicHead.publisher.publish(
      symbolicHead.context,
      symbolicHead.assignment,
      symbolicHead.attempt,
    );
    expect(
      symbolicHead.calls.find(
        (c) => c.method === "POST" && c.path.endsWith("/pulls"),
      )?.body,
    ).toMatchObject({ base: "main" });

    const retryStacked = await setupPublish({
      existingForHead: [
        {
          number: 44,
          html_url: "https://github.com/acme/app/pull/44",
          base: { ref: "stack/s2-3" },
        },
      ],
      openPulls: [],
    });
    const retried = await retryStacked.publisher.publish(
      retryStacked.context,
      retryStacked.assignment,
      retryStacked.attempt,
    );
    expect(retried.number).toBe(44);
    expect(
      retryStacked.calls.some(
        (c) => c.method === "POST" || c.method === "PATCH",
      ),
    ).toBe(false);
  });

  it("fails closed on malformed open-PR payload and propagates 403 permission errors before POST /pulls", async () => {
    const malformed = await setupPublish({
      openPulls: { unexpected: true },
    });
    await expect(
      malformed.publisher.publish(
        malformed.context,
        malformed.assignment,
        malformed.attempt,
      ),
    ).rejects.toThrow(z.ZodError);
    expect(malformed.calls.some((c) => c.method === "POST")).toBe(false);

    const forbidden = await setupPublish({
      openPulls: [
        {
          number: 41,
          html_url: "https://github.com/acme/app/pull/41",
          head: { ref: "feat/sibling" },
          base: { ref: "main" },
        },
      ],
      filesError: new GitHubError(
        403,
        "Resource not accessible by integration",
      ),
    });
    await expect(
      forbidden.publisher.publish(
        forbidden.context,
        forbidden.assignment,
        forbidden.attempt,
      ),
    ).rejects.toThrow(GitHubError);
    expect(forbidden.calls.some((c) => c.method === "POST")).toBe(false);
  });
});
