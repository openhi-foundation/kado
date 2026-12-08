import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { BoardSettings } from "../src/boards";
import {
  SOFTWARE_DELIVERY,
  deliveryPolicy,
  resolveWorkflow,
  softwareDelivery,
} from "../src/workflow-delivery";
import {
  OrgWorkflows,
  WorkflowDefinition,
  applyReport,
  RUN_LIMITS,
  awaitingReview,
  bindingProblem,
  effectsFor,
  gflWorkflow,
  readGfl,
  roleHolders,
  outcomesOf,
  resolveVersion,
  roleName,
  workflowColumns,
  workflowPick,
  type ProviderCapabilities,
  type WorkflowRunRecord,
} from "../src/workflows";

const engine = {
  kind: "provider",
  provider: "acme",
  workflow: "kickoff-plan",
  inputs: {},
} as const;
const result = {
  kind: "artifact",
  artifact: "kickoff-plan",
  format: "markdown",
} as const;
const lanes = ["kado", "Account owner"];

const onboarding = {
  name: "kickoff",
  holders: { "account-owner": ["x"] },
  versions: [
    {
      version: "1",
      workflow: gflWorkflow({
        key: "kickoff",
        lanes,
        result,
        engine,
        steps: [{ id: "draft", title: "Draft" }],
      }),
    },
    {
      version: "2",
      workflow: gflWorkflow({
        key: "kickoff",
        lanes,
        result,
        engine,
        steps: [
          {
            id: "draft",
            title: "Draft the kickoff plan",
            role: "kado",
            next: [{ to: "approve" }],
          },
          {
            id: "approve",
            title: "Approve this kickoff plan?",
            kind: "decision",
            role: "account-owner",
            next: [
              { label: "yes", to: "done" },
              { label: "needs-work", to: "draft" },
            ],
          },
          { id: "done", title: "Kickoff planned", kind: "milestone" },
        ],
      }),
    },
  ],
};

const caps: ProviderCapabilities = {
  contract: 1,
  provider: "acme",
  operations: ["start", "inspect", "resume", "cancel"],
  workflows: [
    {
      id: "kickoff-plan",
      versions: ["1", "2"],
      results: ["artifact"],
      artifacts: ["kickoff-plan"],
      resumable: true,
    },
  ],
};

describe("workflow registry", () => {
  it("parses a diagram with labelled decision edges and lanes", () => {
    const def = WorkflowDefinition.parse(onboarding);
    const wf = resolveVersion(def)!;
    expect(wf.version).toBe("2");
    expect(wf.start).toBe("draft");
    expect(outcomesOf(wf, "approve")).toEqual(["yes", "needs-work"]);
  });

  it("pins the version asked for, else the current one", () => {
    const def = WorkflowDefinition.parse({ ...onboarding, current: "1" });
    expect(resolveVersion(def)?.version).toBe("1");
    expect(resolveVersion(def, "2")?.version).toBe("2");
    expect(resolveVersion(def, "9")).toBeUndefined();
  });

  it("rejects a broken diagram, naming the step", () => {
    const withModel = (model: unknown[], extra: object = {}) =>
      WorkflowDefinition.safeParse({
        name: "x",
        versions: [
          {
            version: "1",
            workflow: {
              key: "x",
              outputs: { ".code": ":change" },
              model,
              ...extra,
            },
          },
        ],
      });
    const task = { id: "a", type: "task", title: "A" };
    expect(
      withModel([{ ...task, edges: [{ target: "missing" }] }]).success,
    ).toBe(false);
    // A decision edge needs its yes/no/maybe port.
    expect(
      withModel([{ ...task, type: "decision", edges: [{ target: "a" }] }])
        .success,
    ).toBe(false);
    // A lane the workflow doesn't declare.
    expect(
      withModel([{ ...task, lane: "stranger" }], {
        swimlanes: [{ name: "Kado" }],
      }).success,
    ).toBe(false);
    expect(
      withModel([{ ...task, type: "milestone", edges: [{ target: "a" }] }])
        .success,
    ).toBe(false);
    // A node type Kado doesn't run is refused by name.
    const report = withModel([{ ...task, type: "report" }]);
    expect(JSON.stringify(report.error?.issues)).toContain("[report]");
    // No expected result.
    expect(
      WorkflowDefinition.safeParse({
        name: "x",
        versions: [{ version: "1", workflow: { key: "x", model: [task] } }],
      }).success,
    ).toBe(false);
  });

  it("takes roles from the lanes, and who holds one from the holders", () => {
    const org = OrgWorkflows.parse({ workflows: [onboarding] });
    const wf = resolveVersion(org.workflows[0])!;
    expect(roleName(wf, "account-owner")).toBe("Account owner");
    expect(roleName(wf, "customer-success")).toBe("Customer success");
    expect(roleHolders(wf, "account-owner")).toEqual(["x"]);
    expect(roleHolders(wf, "kado")).toEqual([]);
  });

  it("keeps people out of a lane", () => {
    const read = readGfl({
      type: "blueprint",
      key: "k",
      outputs: { ".code": ":change" },
      swimlanes: [{ name: "Reviewer", contacts: ["alice"] }],
      model: [{ id: "1", type: "milestone", title: "Done" }],
    });
    expect(read).toHaveProperty("error");
  });

  it("reads the engine from the diagram's variables, as GFL writes them", () => {
    const read = readGfl({
      type: "blueprint",
      key: "k",
      outputs: { ".design-brief": ":markdown" },
      variables: {
        ".provider": ":acme",
        ".input-audience": "ops",
      },
      model: [{ id: "1", type: "milestone", title: "Done" }],
    });
    if ("error" in read) throw new Error(read.error);
    expect(read.engine).toEqual({
      kind: "provider",
      provider: "acme",
      inputs: { audience: "ops" },
    });
    expect(read.expected).toEqual({
      kind: "artifact",
      artifact: "design-brief",
      format: "markdown",
    });
  });
});

describe("a board names a workflow and maps columns to steps", () => {
  const org = OrgWorkflows.parse({ workflows: [onboarding] });
  const board = BoardSettings.parse({
    workflow: {
      name: "kickoff",
      columns: { Drafting: "draft", Review: "approve", Done: "done" },
    },
  });

  it("holds no definition in board settings", () => {
    expect(workflowColumns(board.workflow!).sort()).toEqual([
      "Done",
      "Drafting",
      "Review",
    ]);
    expect(BoardSettings.safeParse({ workflows: { stages: [] } }).success).toBe(
      false,
    );
  });

  it("starts at the column's step and shows each step in its column", () => {
    const r = resolveWorkflow({ org, board, column: "review" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.workflow.version).toBe("2");
    expect(r.step).toBe("approve");
    expect(r.columns).toEqual({
      draft: "Drafting",
      approve: "Review",
      done: "Done",
    });
  });

  it("starts at the workflow's start when the column maps to no step", () => {
    const r = resolveWorkflow({ org, board, column: "Backlog" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.step).toBe("draft");
  });

  it("lets a card pick its own workflow by label", () => {
    expect(workflowPick(["bug", "Workflow: kickoff "])).toBe("kickoff");
    const r = resolveWorkflow({
      org,
      labels: ["workflow:kickoff"],
      board: BoardSettings.parse({}),
    });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.workflow.name).toBe("kickoff");
    expect(r.columns).toEqual({});
  });

  it("refuses a workflow the registry doesn't have or a map to a missing step", () => {
    expect(resolveWorkflow({ org, labels: ["workflow:nope"] })).toHaveProperty(
      "refused",
    );
    const bad = BoardSettings.parse({
      workflow: { name: "kickoff", columns: { A: "ghost" } },
    });
    expect(resolveWorkflow({ org, board: bad })).toHaveProperty("refused");
  });
});

describe("the built-in software delivery workflow", () => {
  it("is what an unconfigured board runs, on Kado's own engine", () => {
    const r = resolveWorkflow({});
    if ("refused" in r) throw new Error(r.refused);
    expect(r.workflow.name).toBe(SOFTWARE_DELIVERY);
    expect(r.workflow.engine.kind).toBe("kado");
    expect(r.workflow.expected.kind).toBe("code");
    expect(r.workflow.lanes.map((l) => l.role)).toEqual([
      "pm",
      "engineer",
      "lead",
      "reviewer",
      "delivery-system",
    ]);
  });

  it("is made from today's flags with PM, Engineer, Lead, Reviewer and Delivery System lanes", () => {
    const plain = softwareDelivery(BoardSettings.parse({}));
    const ids = (d: typeof plain) =>
      d.definition.versions[0].workflow!.model.map((n) => n.title);
    expect(
      plain.definition.versions[0].workflow?.model.map((n) => n.id),
    ).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(ids(plain)).toHaveLength(6);

    const full = softwareDelivery(
      BoardSettings.parse({
        columns: {
          queued: "Icebox",
          working: "Doing",
          review: "Review",
          testing: "Testing",
        },
        ready: ["Icebox"],
        plans: { labels: ["security"] },
      }),
      { baseUpdates: "behind" },
    );
    expect(ids(full)).toHaveLength(11);
    // Columns map to GFL outline ids: ready 1, implement 5, review 8, test 10.
    expect(full.columns).toEqual({
      Icebox: "1",
      Doing: "5",
      Review: "8",
      Testing: "10",
    });
    // Every version of it is a valid diagram.
    expect(WorkflowDefinition.safeParse(full.definition).success).toBe(true);
    const resolvedFull = resolveVersion(full.definition)!;
    expect(deliveryPolicy(resolvedFull)).toEqual({
      leadReview: true,
      leadMaxRounds: 3,
      leadHandlesStops: true,
      pmGrooms: true,
      qaOnTesting: true,
      signOffHolders: [],
    });
  });

  it("maps a board's columns onto its steps", () => {
    const board = BoardSettings.parse({
      columns: { working: "Doing", review: "Review" },
    });
    const r = resolveWorkflow({ board, column: "doing" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.step).toBe("2");
    expect(r.columns["4"]).toBe("Review");
  });

  it("derives deliveryPolicy from an organization's edited software-delivery workflow", () => {
    const example = OrgWorkflows.parse(
      JSON.parse(
        readFileSync(
          join(
            __dirname,
            "..",
            "..",
            "..",
            "docs",
            "examples",
            "workflows",
            "software-delivery.json",
          ),
          "utf8",
        ),
      ),
    );
    const base = resolveVersion(example.workflows[0])!;
    expect(deliveryPolicy(base)).toEqual({
      leadReview: true,
      leadMaxRounds: 3,
      leadHandlesStops: true,
      pmGrooms: true,
      qaOnTesting: true,
      signOffHolders: [],
    });

    const edited = OrgWorkflows.parse({
      workflows: [
        {
          name: "software-delivery",
          current: "2",
          holders: { reviewer: ["alice"] },
          versions: [
            {
              version: "2",
              workflow: {
                type: "blueprint",
                key: "software-delivery",
                swimlanes: [
                  { name: "PM" },
                  { name: "Engineer" },
                  { name: "Reviewer" },
                  { name: "Delivery System" },
                ],
                outputs: { ".code": ":change" },
                variables: {
                  ".engine": ":kado",
                  ".lead-handles-stops": false,
                },
                model: [
                  {
                    id: "1",
                    type: "wait",
                    title: "Ready",
                    lane: "pm",
                    edges: [{ target: "2" }],
                  },
                  {
                    id: "2",
                    type: "task",
                    title: "Implement",
                    lane: "engineer",
                    edges: [{ target: "3" }],
                  },
                  {
                    id: "3",
                    type: "decision",
                    title: "Approve?",
                    lane: "reviewer",
                    edges: [
                      { target: "4", label: "yes" },
                      { target: "2", label: "no" },
                    ],
                  },
                  {
                    id: "4",
                    type: "wait",
                    title: "Merged",
                    lane: "delivery-system",
                    edges: [{ target: "5" }],
                  },
                  { id: "5", type: "milestone", title: "Done", lane: "pm" },
                ],
              },
            },
          ],
        },
      ],
    });
    const v2 = resolveVersion(edited.workflows[0])!;
    expect(deliveryPolicy(v2)).toEqual({
      leadReview: false,
      leadMaxRounds: 0,
      leadHandlesStops: false,
      pmGrooms: true,
      qaOnTesting: false,
      signOffHolders: ["alice"],
    });
  });
});

describe("capability discovery", () => {
  const wf = resolveVersion(WorkflowDefinition.parse(onboarding))!;
  it("accepts what the provider offers", () => {
    expect(bindingProblem(wf, caps, { approval: true })).toBeUndefined();
  });
  it("names why a workflow can't run", () => {
    expect(bindingProblem({ ...wf, version: "9" }, caps)).toContain(
      'no version "9"',
    );
    expect(
      bindingProblem(
        {
          ...wf,
          name: "x",
          engine: { kind: "provider", provider: "acme", inputs: {} },
        },
        caps,
      ),
    ).toContain("no workflow");
    expect(
      bindingProblem({ ...wf, expected: { kind: "code" } }, caps),
    ).toContain("doesn't return code");
    expect(
      bindingProblem(
        wf,
        { ...caps, workflows: [{ ...caps.workflows[0], resumable: false }] },
        { approval: true },
      ),
    ).toContain("can't resume");
    expect(bindingProblem({ ...wf, engine: { kind: "kado" } }, caps)).toContain(
      "no provider",
    );
  });
});

describe("run effects follow the diagram", () => {
  const workflow = resolveVersion(WorkflowDefinition.parse(onboarding))!;
  const record = (
    over: Partial<WorkflowRunRecord> = {},
  ): WorkflowRunRecord => ({
    key: "c|kickoff|draft",
    card: "c",
    workflow,
    inputs: {},
    startStep: "draft",
    columns: {},
    externalRunId: "r",
    version: "2",
    status: "running",
    sequence: 0,
    artifacts: [
      { id: "a", kind: "kickoff-plan", title: "", format: "markdown" },
    ],
    evidence: [],
    events: [],
    effects: [],
    resumes: 0,
    ...over,
  });

  it("shows the step, then asks the step's role to decide", () => {
    expect(effectsFor(record({ step: "draft" }))).toEqual(["project_step"]);
    const waiting = record({ step: "approve", status: "waiting_for_approval" });
    expect(effectsFor(waiting)).toEqual(["project_step", "request_review"]);
    expect(awaitingReview(waiting)).toBe(true);
    expect(awaitingReview(record({ status: "succeeded" }))).toBe(false);
  });

  it("publishes an artifact when it succeeds, and never opens a pull request", () => {
    expect(
      effectsFor(
        record({
          step: "done",
          status: "succeeded",
          change: { branch: "b", commit: "1234567" },
        }),
      ),
    ).toEqual(["project_step", "publish_artifact"]);
  });

  it("reports the ending of a failed run", () => {
    expect(effectsFor(record({ status: "failed" }))).toEqual(["report_ending"]);
  });
});

describe("run events", () => {
  const workflow = resolveVersion(WorkflowDefinition.parse(onboarding))!;
  const start: WorkflowRunRecord = {
    key: "c|kickoff|draft",
    card: "c",
    workflow,
    inputs: {},
    startStep: "draft",
    columns: {},
    externalRunId: "r",
    version: "2",
    status: "running",
    sequence: -1,
    artifacts: [],
    evidence: [],
    events: [],
    effects: [],
    resumes: 0,
  };
  const report = (over: object) => ({
    runId: "r",
    status: "running" as const,
    version: "2",
    sequence: 0,
    artifacts: [],
    evidence: [],
    ...over,
  });
  const at = "2026-12-02T10:00:00.000Z";

  it("keeps the record small: newest artifacts, cut content", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: `a${i}`,
      kind: "kickoff-plan",
      title: "",
      format: "markdown" as const,
      content: "x".repeat(200_000),
    }));
    const r = applyReport(start, report({ artifacts: many }), at).record;
    expect(r.artifacts.map((a) => a.id)).toEqual([
      "a3",
      "a4",
      "a5",
      "a6",
      "a7",
    ]);
    for (const a of r.artifacts) {
      expect(a.content!.length).toBeLessThanOrEqual(RUN_LIMITS.artifactContent);
    }
    expect(JSON.stringify(r).length).toBeLessThan(300_000);
  });

  it("records steps, artifacts and the finish with run, version, step, role and actor", () => {
    const a = applyReport(start, report({ step: "draft" }), at).record;
    const b = applyReport(
      a,
      report({
        status: "waiting_for_approval",
        sequence: 1,
        step: "approve",
        artifacts: [{ id: "m", kind: "kickoff-plan", format: "markdown" }],
      }),
      at,
    ).record;
    const c = applyReport(
      b,
      report({ status: "succeeded", sequence: 2, step: "done" }),
      at,
    ).record;
    expect(c.events.map((e) => [e.type, e.step])).toEqual([
      ["step.started", "draft"],
      ["step.completed", "draft"],
      ["step.started", "approve"],
      ["artifact.produced", "approve"],
      ["step.completed", "approve"],
      ["step.started", "done"],
      ["step.completed", "done"],
      ["run.finished", "done"],
    ]);
    expect(c.events[2]).toMatchObject({
      run: "c|kickoff|draft",
      workflow: "kickoff",
      version: "2",
      role: "account-owner",
      actor: "provider:acme",
      at,
    });
  });

  it("adds nothing for a duplicate or late report", () => {
    const a = applyReport(start, report({ step: "draft" }), at).record;
    const again = applyReport(a, report({ step: "draft" }), at);
    expect(again.changed).toBe(false);
    expect(again.record.events).toHaveLength(1);
  });

  it("records a wait resolved when the run leaves a wait step", () => {
    const waitFlow = resolveVersion(
      WorkflowDefinition.parse({
        name: "w",
        versions: [
          {
            version: "1",
            workflow: gflWorkflow({
              key: "w",
              result: { kind: "code" },
              engine,
              steps: [
                {
                  id: "hold",
                  title: "Wait",
                  kind: "wait",
                  next: [{ to: "end" }],
                },
                { id: "end", title: "End", kind: "milestone" },
              ],
            }),
          },
        ],
      }),
    )!;
    const a = applyReport(
      { ...start, workflow: waitFlow },
      report({ step: "hold" }),
      at,
    ).record;
    const b = applyReport(a, report({ sequence: 1, step: "end" }), at).record;
    expect(b.events.map((e) => e.type)).toContain("wait.resolved");
  });
});
