import {
  BoardSettings,
  gflWorkflow,
  OrgWorkflows,
  readGfl,
  resolveWorkflow,
  type ExpectedResult,
  type WorkflowEngine,
  type WorkflowRunRecord,
} from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { parseOrgWorkflows } from "../src/roles";
import { artifactTexts, parseOutcome } from "../src/workflows";
import {
  MemoryWorkflowRunStore,
  ReferenceProvider,
  WorkflowRunner,
  type RunEffects,
  useGflReader,
} from "../src/workflows";

/** Old-style outline of a workflow, written as the GFL object the registry stores. */
const def = (d: {
  name: string;
  engine: WorkflowEngine;
  lanes?: ReadonlyArray<string>;
  expected: ExpectedResult;
  versions: ReadonlyArray<{
    version: string;
    steps: Parameters<typeof gflWorkflow>[0]["steps"];
  }>;
}) => ({
  name: d.name,
  versions: d.versions.map((v) => ({
    version: v.version,
    workflow: gflWorkflow({
      key: d.name,
      lanes: d.lanes,
      result: d.expected,
      engine: d.engine,
      steps: v.steps,
    }),
  })),
});

const stepsOf = (d: ReturnType<typeof def>) => {
  const read = readGfl(d.versions[0].workflow);
  if ("error" in read) throw new Error(read.error);
  return read.steps;
};

const brief = def({
  name: "design-brief",
  engine: { kind: "provider", provider: "reference", inputs: {} },
  lanes: ["designer", "reviewer"],
  expected: { kind: "artifact", artifact: "design-brief", format: "markdown" },
  versions: [
    {
      version: "1",
      steps: [
        {
          id: "draft",
          title: "Draft the brief",
          role: "designer",
          next: [{ to: "approve" }],
        },
        {
          id: "approve",
          title: "Approve this brief?",
          kind: "decision",
          role: "reviewer",
          next: [
            { label: "yes", to: "done" },
            { label: "revise", to: "draft" },
          ],
        },
        { id: "done", title: "Brief accepted", kind: "milestone" },
      ],
    },
  ],
});

const org = OrgWorkflows.parse({
  workflows: [
    brief,
    def({
      name: "ops-checklist",
      engine: { kind: "provider", provider: "reference", inputs: {} },
      expected: {
        kind: "artifact",
        artifact: "operations-checklist",
        format: "markdown",
      },
      versions: [
        {
          version: "1",
          steps: [
            { id: "write", title: "Write it", next: [{ to: "done" }] },
            { id: "done", title: "Done", kind: "milestone" },
          ],
        },
      ],
    }),
    def({
      name: "fixer",
      engine: { kind: "provider", provider: "reference", inputs: {} },
      expected: { kind: "code" },
      versions: [{ version: "1", steps: [{ id: "fix", title: "Fix" }] }],
    }),
    def({
      name: "future",
      engine: { kind: "provider", provider: "reference", inputs: {} },
      expected: {
        kind: "artifact",
        artifact: "design-brief",
        format: "markdown",
      },
      versions: [{ version: "7", steps: [{ id: "a", title: "A" }] }],
    }),
  ],
});

const resolve = (name: string, column?: string) => {
  const r = resolveWorkflow({
    org,
    board: BoardSettings.parse({
      workflow: {
        name,
        columns:
          name === "design-brief"
            ? { Design: "draft", Review: "approve", Done: "done" }
            : {},
      },
    }),
    column,
  });
  if ("refused" in r) throw new Error(r.refused);
  return r;
};

const setup = () => {
  const provider = new ReferenceProvider([
    {
      id: "design-brief",
      version: "1",
      result: { kind: "artifact", artifact: "design-brief" },
      steps: stepsOf(brief),
      render: (i, round) => `# Brief for ${i.topic ?? "all"} (draft ${round})`,
    },
    {
      id: "ops-checklist",
      version: "1",
      result: { kind: "artifact", artifact: "operations-checklist" },
      steps: [
        {
          id: "write",
          title: "Write it",
          kind: "task",
          next: [{ to: "done" }],
        },
        { id: "done", title: "Done", kind: "milestone", next: [] },
      ],
    },
    { id: "fixer", version: "1", result: { kind: "code" } },
  ]);
  const store = new MemoryWorkflowRunStore();
  const calls: string[] = [];
  const effects: RunEffects = {
    projectStep: async (r, key) => void calls.push(`step:${r.step}:${key}`),
    requestReview: async (_r, key) => void calls.push(`review:${key}`),
    publishArtifact: async (_r, key) => void calls.push(`publish:${key}`),
    openPullRequest: async (_r, key) => void calls.push(`pr:${key}`),
    reportEnding: async (_r, key) => void calls.push(`ending:${key}`),
  };
  const runner = () =>
    new WorkflowRunner({ reference: provider }, store, effects);
  return { provider, store, calls, runner };
};

const card = "acme/site#7";
const start = (r: WorkflowRunner, name: string, column?: string) => {
  const res = resolve(name, column);
  return r.start({
    card,
    workflow: res.workflow,
    step: res.step,
    columns: res.columns,
  });
};

describe("workflow runner", () => {
  it("leaves the built-in software delivery workflow to the coding path", async () => {
    const { runner } = setup();
    const res = resolveWorkflow({});
    if ("refused" in res) throw new Error(res.refused);
    expect(
      await runner().start({ card, workflow: res.workflow, step: res.step }),
    ).toEqual({ started: false, coding: true });
  });

  it("pauses at a decision, resumes with the edge label, and opens no PR", async () => {
    const { runner, calls, provider } = setup();
    const r = runner();
    const started = await start(r, "design-brief", "Design");
    if (!started.started) throw new Error("not started");
    const key = started.record.key;
    expect(key).toBe(`${card}|design-brief|draft`);
    expect(started.record).toMatchObject({
      status: "waiting_for_approval",
      step: "approve",
      externalRunId: "run-1",
      version: "1",
    });
    expect(started.record.workflow.version).toBe("1");
    expect(started.record.evidence.length).toBe(1);
    expect(started.record.artifacts[0].content).toContain("draft 1");
    expect(calls).toEqual([
      "step:approve:step:approve:0",
      "review:request_review:0",
    ]);

    // An outcome the step's edges don't have is refused.
    await expect(r.decide(key, "approved")).rejects.toThrow("isn't an outcome");

    // The other edge: the provider goes back and drafts again.
    const revised = await r.decide(key, "revise", "shorter");
    expect(revised.artifacts[0].content).toContain("draft 2");
    expect(revised.status).toBe("waiting_for_approval");

    const accepted = await r.decide(key, "yes");
    expect(accepted).toMatchObject({ status: "succeeded", step: "done" });
    expect(accepted.change).toBeUndefined();
    expect(calls.some((c) => c.startsWith("pr:"))).toBe(false);
    expect(calls.filter((c) => c.startsWith("publish:"))).toHaveLength(1);

    // Deciding again repeats nothing.
    const before = [...calls];
    await r.decide(key, "yes");
    await r.sync(key);
    expect(calls).toEqual(before);
    expect(provider.starts).toBe(1);
  });

  it("starts once however often the start repeats, across restarts", async () => {
    const { runner, provider, calls, store } = setup();
    await start(runner(), "design-brief", "Design");
    await start(runner(), "design-brief", "Design");
    await start(runner(), "design-brief", "Design");
    expect(provider.starts).toBe(1);
    expect(calls).toHaveLength(2);
    expect((await store.get(`${card}|design-brief|draft`))?.resumes).toBe(0);
  });

  it("keeps the version a run started on", async () => {
    const { runner, store } = setup();
    const s = await start(runner(), "design-brief", "Design");
    if (!s.started) throw new Error("not started");
    expect((await store.get(s.record.key))?.workflow.version).toBe("1");
  });

  it("doesn't repeat an effect when a duplicate or late report arrives", async () => {
    const { runner, calls } = setup();
    const r = runner();
    const s = await start(r, "ops-checklist");
    if (!s.started) throw new Error("not started");
    expect(s.record.status).toBe("succeeded");
    expect(calls).toEqual([
      "step:done:step:done:0",
      "publish:publish_artifact",
    ]);
    const dup = {
      runId: s.record.externalRunId,
      status: "running" as const,
      version: "1",
      sequence: 0,
      artifacts: [],
      evidence: [],
    };
    await r.report(s.record.key, dup);
    await r.report(s.record.key, dup);
    await r.sync(s.record.key);
    expect(calls).toHaveLength(2);
  });

  it("retries an effect that failed with the same key, then never again", async () => {
    const { provider, store, calls } = setup();
    let failOnce = true;
    const runner = new WorkflowRunner({ reference: provider }, store, {
      projectStep: async () => {},
      requestReview: async () => {},
      openPullRequest: async () => {},
      reportEnding: async () => {},
      publishArtifact: async (_r, key) => {
        calls.push(key);
        if (failOnce) {
          failOnce = false;
          throw new Error("down");
        }
      },
    });
    await expect(start(runner, "ops-checklist")).rejects.toThrow("down");
    const key = `${card}|ops-checklist|write`;
    await runner.sync(key);
    await runner.sync(key);
    expect(calls).toEqual(["publish_artifact", "publish_artifact"]);
  });

  it("opens a pull request only for a code result", async () => {
    const { runner, calls } = setup();
    const s = await start(runner(), "fixer");
    if (!s.started) throw new Error("not started");
    expect(s.record.change?.branch).toBe("workflow/run-1");
    expect(calls).toEqual(["step:fix:step:fix:0", "pr:open_pull_request"]);
  });

  it("refuses a version the provider doesn't offer", async () => {
    const { runner } = setup();
    const r = await start(runner(), "future");
    expect(r).toMatchObject({ started: false });
    expect("refused" in r && r.refused).toContain('no workflow "future"');
  });

  it("cancels a waiting run once and reports it", async () => {
    const { runner, calls } = setup();
    const r = runner();
    const s = await start(r, "design-brief", "Design");
    if (!s.started) throw new Error("not started");
    const c: WorkflowRunRecord = await r.cancel(s.record.key);
    expect(c.status).toBe("canceled");
    await r.cancel(s.record.key);
    expect(calls.filter((x) => x.startsWith("ending:"))).toHaveLength(1);
  });

  it("doesn't run a finished workflow again for the same card", async () => {
    const { runner, provider, calls } = setup();
    const r = runner();
    const first = await start(r, "ops-checklist");
    if (!first.started) throw new Error("not started");
    expect(first.record.status).toBe("succeeded");
    const again = await start(r, "ops-checklist");
    if (!again.started) throw new Error("not started");
    expect(again.record.key).toBe(first.record.key);
    expect(provider.starts).toBe(1);
    expect(calls.filter((c) => c.startsWith("publish:"))).toHaveLength(1);
  });

  it("starts a new run after a canceled one, and lists runs in order", async () => {
    const { runner, store, provider } = setup();
    const r = runner();
    const first = await start(r, "design-brief", "Design");
    if (!first.started) throw new Error("not started");
    await r.cancel(first.record.key);
    const again = await start(r, "design-brief", "Design");
    if (!again.started) throw new Error("not started");
    expect(again.record.key).not.toBe(first.record.key);
    expect(provider.starts).toBe(2);
    const listed = await store.list(first.record.card);
    expect(listed.at(-1)?.key).toBe(again.record.key);
  });

  it("resumes with the same key when a decision is retried after a failure", async () => {
    const { store, provider, runner } = setup();
    const r = runner();
    const s = await start(r, "design-brief", "Design");
    if (!s.started) throw new Error("not started");
    const key = s.record.key;
    const failing = new WorkflowRunner({ reference: provider }, store, {
      projectStep: async () => {
        throw new Error("comment failed");
      },
      requestReview: async () => {},
      publishArtifact: async () => {},
      openPullRequest: async () => {},
      reportEnding: async () => {},
    });
    await expect(failing.decide(key, "revise")).rejects.toThrow("comment");
    // The provider's report was stored with the count, so the retry only
    // finishes the effects; it doesn't resume a second time.
    const stored = await store.get(key);
    expect(stored?.resumes).toBe(1);
    expect(stored?.artifacts[0].content).toContain("draft 2");
    await r.sync(key);
    expect((await store.get(key))?.resumes).toBe(1);
  });
});

describe("a build without the GFL loader", () => {
  it("refuses GFL text by name and takes the workflow object", () => {
    useGflReader(undefined);
    const refused = parseOrgWorkflows(
      JSON.stringify({
        workflows: [
          { name: "x", versions: [{ version: "1", gfl: "diagram" }] },
        ],
      }),
    );
    expect(refused).toEqual({
      error: expect.stringContaining(
        "is GFL text, which this build can't read",
      ),
    });
    expect(
      "config" in
        parseOrgWorkflows(
          JSON.stringify({
            workflows: [
              {
                name: "x",
                versions: [
                  { version: "1", workflow: brief.versions[0].workflow },
                ],
              },
            ],
          }),
        ),
    ).toBe(true);
  });
});

describe("artifact text in a comment", () => {
  it("is cut to fit, saying where the rest is", () => {
    const art = (id: string, url?: string) => ({
      id,
      kind: "k",
      title: "",
      format: "markdown" as const,
      content: "y".repeat(40_000),
      ...(url ? { url } : {}),
    });
    const out = artifactTexts(
      { artifacts: [art("a", "https://x.test/a"), art("b")] },
      60_000,
    );
    expect(out.join("").length).toBeLessThanOrEqual(60_000);
    expect(out[0]).toContain("full text: https://x.test/a");
    expect(out[1]).toContain("kept on the run record");
    expect(
      artifactTexts({ artifacts: [{ ...art("c"), content: "short" }] }, 60_000),
    ).toEqual(["short"]);
  });
});

describe("parseOutcome", () => {
  const outcomes = ["yes", "revise", "needs-work"];

  it("accepts exact outcome labels and colon-delimited feedback", () => {
    expect(parseOutcome("yes", outcomes)).toEqual({ outcome: "yes" });
    expect(parseOutcome("Yes.", outcomes)).toEqual({ outcome: "yes" });
    expect(parseOutcome("yes!", outcomes)).toEqual({ outcome: "yes" });
    expect(parseOutcome("revise: tighten the copy", outcomes)).toEqual({
      outcome: "revise",
      feedback: "tighten the copy",
    });
    expect(parseOutcome("needs-work : add tests", outcomes)).toEqual({
      outcome: "needs-work",
      feedback: "add tests",
    });
    expect(parseOutcome("revise:", outcomes)).toEqual({ outcome: "revise" });
  });

  it("rejects questions and trailing prose without a colon", () => {
    for (const ambiguous of [
      "yes?",
      "yes but please wait",
      "yes, hold off for now",
      "yes please wait until tomorrow",
      "revise or cancel?",
      "not yes",
    ]) {
      expect(parseOutcome(ambiguous, outcomes)).toBeUndefined();
    }
  });
});
