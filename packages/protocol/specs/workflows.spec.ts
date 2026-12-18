import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { BoardSettings } from "../src/boards";
import {
  GflBoolean,
  MAX_HOOK_RULES,
  MAX_PHASE_CHECKS,
  MAX_PHASE_INSTRUCTIONS,
  MAX_PHASE_SKILLS,
  MAX_SKILL_CATALOG,
  SafeRegexPattern,
  formatEvidenceToken,
  gflKeyword,
  normalizeGflVars,
  readPrimaryStepAction,
  unquoteGflLiteral,
} from "../src/gfl-values";
import {
  AssignmentSpec,
  SessionDownload,
  SessionUpload,
} from "../src/messages";
import type { JsonValue } from "../src/messages";
import { RepositorySettings } from "../src/repositories";
import {
  SOFTWARE_DELIVERY,
  cardFor,
  deliveryCards,
  testingCard,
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
  readGflStructure,
  readGflTriggers,
  readGflRegistryTriggers,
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
  it("parses a diagram with labelled decision edges and swimlanes", () => {
    const def = WorkflowDefinition.parse(onboarding);
    const wf = resolveVersion(def)!;
    expect(wf.version).toBe("2");
    expect(wf.start).toBe("draft");
    expect(wf.steps.map((s) => s.role)).toEqual([
      "kado",
      "account-owner",
      undefined,
    ]);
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
    // Legacy "lane" key is rejected instead of silently dropping step.role.
    const legacy = withModel([{ ...task, lane: "Kado" }], {
      swimlanes: [{ name: "Kado" }],
    });
    expect(legacy.success).toBe(false);
    expect(legacy.error?.issues[0]?.message).toContain(
      'use "swimlane" instead',
    );
    // A swimlane the workflow doesn't declare.
    expect(
      withModel([{ ...task, swimlane: "stranger" }], {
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

  it("takes roles from the swimlanes, and who holds one from the holders", () => {
    const org = OrgWorkflows.parse({ workflows: [onboarding] });
    const wf = resolveVersion(org.workflows[0])!;
    expect(roleName(wf, "account-owner")).toBe("Account owner");
    expect(roleName(wf, "customer-success")).toBe("Customer success");
    expect(roleHolders(wf, "account-owner")).toEqual(["x"]);
    expect(roleHolders(wf, "kado")).toEqual([]);
  });

  it("keeps people out of a swimlane", () => {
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

  it("rejects non-scalar and null GFL engine/provider/input variables and preserves scalar inputs", () => {
    const valid = readGfl({
      type: "blueprint",
      key: "k",
      outputs: { ".design-brief": ":markdown" },
      variables: {
        ".provider": ":acme",
        ".input-audience": "ops",
        ".input-retries": 3,
        ".input-dry-run": true,
      },
      model: [{ id: "1", type: "milestone", title: "Done" }],
    });
    expect(valid).toMatchObject({
      engine: {
        kind: "provider",
        provider: "acme",
        inputs: { audience: "ops", retries: 3, "dry-run": true },
      },
    });

    const cases: ReadonlyArray<{
      variables: Record<string, JsonValue>;
      expected: string;
    }> = [
      {
        variables: { ".provider": ":acme", ".input-bad": { nested: true } },
        expected: 'variable "input-bad" must be a string, number, or boolean',
      },
      {
        variables: { ".provider": ":acme", ".input-null": null },
        expected: 'variable "input-null" must be a string, number, or boolean',
      },
      {
        variables: { ".engine": ["kado"] },
        expected: 'variable "engine" must be a string, number, or boolean',
      },
      {
        variables: { ".engine": null },
        expected: 'variable "engine" must be a string, number, or boolean',
      },
      {
        variables: { ".provider": null },
        expected: 'variable "provider" must be a string, number, or boolean',
      },
      {
        variables: { ".provider": ":acme", ".provider-workflow": ["wf"] },
        expected:
          'variable "provider-workflow" must be a string, number, or boolean',
      },
      {
        variables: { ".provider": ":acme", ".input-": "empty-name" },
        expected: "invalid workflow inputs:",
      },
    ];

    for (const entry of cases) {
      const actual = readGfl({
        type: "blueprint",
        key: "k",
        outputs: { ".design-brief": ":markdown" },
        variables: entry.variables,
        model: [{ id: "1", type: "milestone", title: "Done" }],
      });
      expect(actual).toEqual({
        error: expect.stringContaining(entry.expected),
      });
    }

    const defResult = WorkflowDefinition.safeParse({
      name: "k",
      versions: [
        {
          version: "1",
          workflow: {
            type: "blueprint",
            key: "k",
            outputs: { ".design-brief": ":markdown" },
            variables: { ".engine": null },
            model: [{ id: "1", type: "milestone", title: "Done" }],
          },
        },
      ],
    });
    expect(defResult.success).toBe(false);
    expect(defResult.error?.issues[0]?.message).toContain(
      'variable "engine" must be a string, number, or boolean',
    );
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

  it("is made from today's flags with PM, Engineer, Lead, Reviewer and Delivery System swimlanes", () => {
    const plain = softwareDelivery(BoardSettings.parse({}));
    const ids = (d: typeof plain) =>
      d.definition.versions[0].workflow!.model.map((n) => n.title);
    expect(
      plain.definition.versions[0].workflow?.model.map((n) => n.id),
    ).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(ids(plain)).toHaveLength(8);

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
    expect(ids(full)).toHaveLength(13);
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
      baseUpdates: "behind",
      holdUnverified: true,
      waitReadyChecks: true,
      leadBudgetSkip: "ask",
      juniorGate: true,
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
      baseUpdates: "failure",
      holdUnverified: true,
      waitReadyChecks: true,
      leadBudgetSkip: "ask",
      juniorGate: true,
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
                    swimlane: "pm",
                    edges: [{ target: "2" }],
                  },
                  {
                    id: "2",
                    type: "task",
                    title: "Implement",
                    swimlane: "engineer",
                    edges: [{ target: "3" }],
                  },
                  {
                    id: "3",
                    type: "decision",
                    title: "Approve?",
                    swimlane: "reviewer",
                    edges: [
                      { target: "4", label: "yes" },
                      { target: "2", label: "no" },
                    ],
                  },
                  {
                    id: "4",
                    type: "wait",
                    title: "Merged",
                    swimlane: "delivery-system",
                    edges: [{ target: "5" }],
                  },
                  { id: "5", type: "milestone", title: "Done", swimlane: "pm" },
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
      baseUpdates: "never",
      holdUnverified: true,
      waitReadyChecks: true,
      leadBudgetSkip: "ask",
      juniorGate: false,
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

describe("readGflTriggers", () => {
  const trigger = (over: Record<string, unknown> = {}) => ({
    key: "pm-checkin",
    title: "PM check-in",
    "trigger-type": ":diagram",
    active: null,
    "auto-start": true,
    schedule: {
      "schedule-type": ":interval",
      interval: ":daily",
      timezone: "America/New_York",
    },
    calls: ":checkin",
    ...over,
  });

  it("reads a valid scheduled trigger", () => {
    const r = readGflTriggers([trigger()], ["checkin"]);
    expect(r.problems).toEqual([]);
    expect(r.triggers).toEqual([
      {
        id: "pm-checkin",
        name: "PM check-in",
        triggerType: "diagram",
        active: true,
        autoStart: true,
        schedule: {
          scheduleType: "interval",
          interval: "daily",
          timezone: "America/New_York",
        },
        calls: "checkin",
      },
    ]);
  });

  it("keeps an inactive trigger, marked inactive", () => {
    const r = readGflTriggers([trigger({ active: false })], ["checkin"]);
    expect(r.triggers[0].active).toBe(false);
  });

  it("reports a calls target that isn't in the registry", () => {
    const r = readGflTriggers([trigger()], ["other"]);
    expect(r.triggers).toEqual([]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "pm-checkin", severity: "error" }),
    ]);
  });

  it("skips unsupported types with a warning and reads the rest", () => {
    const r = readGflTriggers(
      [
        trigger({
          key: "bad",
          schedule: { "schedule-type": ":cron", interval: "x" },
        }),
        trigger({ key: "odd", "trigger-type": ":webhook" }),
        trigger(),
      ],
      ["checkin"],
    );
    expect(r.triggers.map((t) => t.id)).toEqual(["pm-checkin"]);
    expect(r.problems.map((p) => [p.trigger, p.severity])).toEqual([
      ["bad", "warning"],
      ["odd", "warning"],
    ]);
  });

  it("reads an undefined active as false", () => {
    const r = readGflTriggers([trigger({ active: undefined })], ["checkin"]);
    expect(r.triggers[0].active).toBe(false);
  });

  it("reads :true as true", () => {
    const r = readGflTriggers(
      [trigger({ active: ":true", "auto-start": ":true" })],
      ["checkin"],
    );
    expect(r.triggers[0].active).toBe(true);
    expect(r.triggers[0].autoStart).toBe(true);
  });

  it("lets a valid trigger reuse the id of a skipped one", () => {
    const r = readGflTriggers(
      [trigger({ "trigger-type": ":webhook" }), trigger({})],
      ["checkin"],
    );
    expect(r.triggers).toHaveLength(1);
    expect(r.problems.map((p) => p.severity)).toEqual(["warning"]);
  });

  it("skips an invalid timezone with a warning", () => {
    const r = readGflTriggers(
      [
        trigger({
          schedule: {
            "schedule-type": ":interval",
            interval: ":daily",
            timezone: "Mars/Olympus",
          },
        }),
      ],
      ["checkin"],
    );
    expect(r.triggers).toEqual([]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "pm-checkin", severity: "warning" }),
    ]);
  });

  it("reads triggers from a parsed registry against its own diagrams", () => {
    const r = readGflRegistryTriggers({
      diagrams: [{ key: "checkin" }],
      triggers: [trigger(), trigger({ key: "lost", calls: ":nope" })],
    });
    expect(r.triggers.map((t) => t.id)).toEqual(["pm-checkin"]);
    expect(r.problems.map((p) => [p.trigger, p.severity])).toEqual([
      ["lost", "error"],
    ]);
  });

  it("reads an absent active key as false", () => {
    const { active: _, ...rest } = trigger();
    const r = readGflTriggers([rest], ["checkin"]);
    expect(r.triggers[0].active).toBe(false);
  });

  it("warns on a missing calls, distinct from an unknown target", () => {
    const r = readGflTriggers([trigger({ calls: undefined })], ["checkin"]);
    expect(r.triggers).toEqual([]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "pm-checkin", severity: "warning" }),
    ]);
  });

  it("reports a trigger with no key under its #n placeholder", () => {
    const r = readGflTriggers(
      [trigger(), trigger({ key: undefined })],
      ["checkin"],
    );
    expect(r.triggers.map((t) => t.id)).toEqual(["pm-checkin"]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "#2", severity: "warning" }),
    ]);
  });

  it("reports a duplicate id as an error and skips the later one", () => {
    const r = readGflTriggers(
      [trigger(), trigger({ title: "Again" })],
      ["checkin"],
    );
    expect(r.triggers.map((t) => t.name)).toEqual(["PM check-in"]);
    expect(r.problems).toEqual([
      expect.objectContaining({ trigger: "pm-checkin", severity: "error" }),
    ]);
  });
});

describe("delivery rules the workflow defines", () => {
  const policyOf = (
    variables: Record<string, JsonValue>,
    flags: { baseUpdates?: "failure" | "behind" | "never" } = {},
  ) => {
    const built = softwareDelivery(BoardSettings.parse({}), flags);
    const wf = resolveVersion(built.definition)!;
    return deliveryPolicy({
      ...wf,
      variables: { ...wf.variables, ...variables },
    });
  };

  it("reads base updates from the update-base step", () => {
    expect(policyOf({}).baseUpdates).toBe("never");
    expect(policyOf({}, { baseUpdates: "failure" }).baseUpdates).toBe(
      "failure",
    );
    expect(policyOf({}, { baseUpdates: "behind" }).baseUpdates).toBe("behind");
    expect(
      policyOf({ ".base-updates": ":behind" }, { baseUpdates: "failure" })
        .baseUpdates,
    ).toBe("behind");
  });

  it("reads the PR readiness gates from variables", () => {
    expect(policyOf({})).toMatchObject({
      holdUnverified: true,
      waitReadyChecks: true,
      leadBudgetSkip: "ask",
    });
    expect(
      policyOf({
        ".hold-unverified": false,
        ".wait-ready-checks": false,
        ".lead-budget-skip": ":hold",
      }),
    ).toMatchObject({
      holdUnverified: false,
      waitReadyChecks: false,
      leadBudgetSkip: "hold",
    });
  });

  it("models the Jr Engineer takeover as a Reviewer decision to a Sr Engineer step", () => {
    const wf = resolveVersion(
      softwareDelivery(BoardSettings.parse({})).definition,
    )!;
    const gate = wf.steps.find((s) => /Jr Engineer/.test(s.title))!;
    expect(gate.kind).toBe("decision");
    expect(gate.role).toBe("reviewer");
    const no = gate.next.find((e) => e.label === "no")!;
    expect(wf.steps.find((s) => s.id === no.to)?.title).toMatch(/Sr Engineer/);
    expect(deliveryPolicy(wf).juniorGate).toBe(true);
  });

  it("moves cards by the step-to-column map", () => {
    const board = BoardSettings.parse({
      columns: { working: "Doing", review: "Review", testing: "Testing" },
    });
    const r = resolveWorkflow({ board });
    if ("refused" in r) throw new Error(r.refused);
    const cards = deliveryCards(r.columns, board.columns);
    const policy = deliveryPolicy(r.workflow, cards);
    expect(cardFor(policy, "draft_checks")).toBe("working");
    expect(cardFor(policy, "ready_checks")).toBe("review");
    expect(cardFor(policy, "validated")).toBe("review");
    expect(cardFor(policy, "failed")).toBe("stuck");
    expect(testingCard(policy)).toBe("testing");
    // No Testing column in the map: no move to it.
    const noTesting = deliveryPolicy(r.workflow, { working: "2" });
    expect(testingCard(noTesting)).toBeUndefined();
    expect(cardFor(noTesting, "validated")).toBeUndefined();
    // Tasks pinned before the map was: the built-in map.
    expect(cardFor(undefined, "validated")).toBe("review");
    // A workflow with no column map pins none, so the built-in map applies.
    expect(deliveryCards({}, board.columns)).toBeUndefined();
    expect(deliveryCards(r.columns, {})).toBeUndefined();
    expect(cardFor(deliveryPolicy(r.workflow, undefined), "validated")).toBe(
      "review",
    );
  });
});

describe("GFL node actions, contracts, and explicit step bindings", () => {
  it("preserves node description, variables, action, actions, requires, ensures, properties, diagram, and diagram contracts", () => {
    const wf = gflWorkflow({
      key: "contracted-flow",
      lanes: ["Engineer", "Reviewer"],
      result: { kind: "code" },
      engine: { kind: "kado" },
      requires: ["(= .org-ready true)"],
      ensures: ["(= .delivered true)"],
      properties: ["safe"],
      steps: [
        {
          id: "1",
          title: "Observe",
          description: "Inspect live code before changing it.",
          role: "Engineer",
          variables: { ".phase": "observe", ".writes": "deny" },
          action: {
            calls: "kado:observe",
            requires: ["(= .ready true)"],
            ensures: ["(= .observed true)"],
          },
          actions: [
            {
              on: "in-progress",
              calls: "kado:observe",
              assigns: ".observed",
            },
          ],
          requires: ["(= .assigned true)"],
          ensures: ["(= .observed true)"],
          properties: ["read-only"],
          diagram: "sub-observe",
          next: [{ to: "2" }],
        },
        {
          id: "2",
          title: "Done",
          kind: "milestone",
          role: "Reviewer",
        },
      ],
    });
    const read = readGfl(wf);
    if ("error" in read) throw new Error(read.error);
    expect(read.variables).toEqual({ ".engine": "kado" });
    expect(read.requires).toEqual(["(= .org-ready true)"]);
    expect(read.ensures).toEqual(["(= .delivered true)"]);
    expect(read.properties).toEqual(["safe"]);
    expect(read.steps[0]).toMatchObject({
      id: "1",
      description: "Inspect live code before changing it.",
      variables: { ".phase": "observe", ".writes": "deny" },
      action: {
        calls: "kado:observe",
        requires: ["(= .ready true)"],
        ensures: ["(= .observed true)"],
      },
      actions: [
        {
          on: "in-progress",
          calls: "kado:observe",
          assigns: ".observed",
        },
      ],
      requires: ["(= .assigned true)"],
      ensures: ["(= .observed true)"],
      properties: ["read-only"],
      diagram: "sub-observe",
    });
  });

  it("prefers explicit GFL action bindings over title regexes in deliveryPolicy", () => {
    const def = WorkflowDefinition.parse({
      name: "custom-delivery",
      versions: [
        {
          version: "1",
          workflow: gflWorkflow({
            key: "custom-delivery",
            lanes: ["Engineer", "Reviewer", "Lead"],
            result: { kind: "code" },
            engine: { kind: "kado" },
            steps: [
              {
                id: "1",
                title: "Refresh branch from upstream",
                role: "Engineer",
                action: { calls: "kado:update-base" },
                next: [{ to: "2" }],
              },
              {
                id: "2",
                title: "First pass gate",
                kind: "decision",
                role: "Reviewer",
                variables: { ".kado-step": "kado:junior-review" },
                next: [
                  { label: "yes", to: "3" },
                  { label: "no", to: "1" },
                ],
              },
              {
                id: "3",
                title: "Done",
                kind: "milestone",
                role: "Lead",
              },
            ],
          }),
        },
      ],
    });
    const resolved = resolveVersion(def)!;
    const policy = deliveryPolicy(resolved);
    expect(policy.baseUpdates).toBe("failure");
    expect(policy.juniorGate).toBe(true);
  });

  it("ignores non-primary action phases and protects explicitly bound steps from title regex fallback", () => {
    const def = WorkflowDefinition.parse({
      name: "explicit-bindings-only",
      versions: [
        {
          version: "1",
          workflow: gflWorkflow({
            key: "explicit-bindings-only",
            lanes: ["Engineer", "Reviewer", "Lead"],
            result: { kind: "code" },
            engine: { kind: "kado" },
            steps: [
              {
                id: "1",
                title: "Check base metrics",
                role: "Engineer",
                action: { on: "in-progress", calls: "kado:metrics" },
                next: [{ to: "2" }],
              },
              {
                id: "2",
                title: "Junior review metrics",
                kind: "decision",
                role: "Reviewer",
                action: { on: "done", calls: "kado:junior-review" },
                next: [
                  { label: "yes", to: "3" },
                  { label: "no", to: "1" },
                ],
              },
              {
                id: "3",
                title: "Done",
                kind: "milestone",
                role: "Lead",
              },
            ],
          }),
        },
      ],
    });
    const resolved = resolveVersion(def)!;
    const policy = deliveryPolicy(resolved);
    expect(policy.baseUpdates).toBe("never");
    expect(policy.juniorGate).toBe(false);
  });

  it("normalizes GFL keyword action.on phases in deliveryPolicy", () => {
    const def = WorkflowDefinition.parse({
      name: "keyword-phase-bindings",
      versions: [
        {
          version: "1",
          workflow: gflWorkflow({
            key: "keyword-phase-bindings",
            lanes: ["Engineer", "Reviewer", "Lead"],
            result: { kind: "code" },
            engine: { kind: "kado" },
            steps: [
              {
                id: "1",
                title: "Refresh branch from upstream",
                role: "Engineer",
                action: { on: ":in-progress", calls: "kado:update-base" },
                next: [{ to: "2" }],
              },
              {
                id: "2",
                title: "First pass gate",
                kind: "decision",
                role: "Reviewer",
                action: { on: ":IN-PROGRESS", calls: "kado:junior-review" },
                next: [
                  { label: "yes", to: "3" },
                  { label: "no", to: "1" },
                ],
              },
              {
                id: "3",
                title: "Done",
                kind: "milestone",
                role: "Lead",
              },
            ],
          }),
        },
      ],
    });
    const resolved = resolveVersion(def)!;
    const policy = deliveryPolicy(resolved);
    expect(policy.baseUpdates).toBe("failure");
    expect(policy.juniorGate).toBe(true);
  });

  it("reads GFL structure without delivery outputs or engine while keeping readGfl strict", () => {
    const wf = gflWorkflow({
      key: "plain-structure",
      lanes: ["Agent"],
      steps: [
        {
          id: "1",
          title: "Step one",
          role: "Agent",
          variables: { ".phase": "observe" },
          action: { calls: "hook:nudge" },
          requires: ["(= .ready true)"],
          ensures: ["(= .done true)"],
          next: [{ to: "2" }],
        },
        { id: "2", title: "Done", kind: "milestone", role: "Agent" },
      ],
    });
    expect(wf.outputs).toBeUndefined();

    const structure = readGflStructure({
      ...wf,
      requires: ["(= .org true)"],
      ensures: ["(= .closed true)"],
      properties: ["safe"],
    });
    if ("error" in structure) {
      throw new Error(structure.error);
    }
    expect(structure.start).toBe("1");
    expect(structure.lanes.map((l) => l.role)).toEqual(["agent"]);
    expect(structure.steps).toHaveLength(2);
    expect(structure.steps[0]?.action?.calls).toBe("hook:nudge");
    expect(structure.requires).toEqual(["(= .org true)"]);
    expect(structure.ensures).toEqual(["(= .closed true)"]);
    expect(structure.properties).toEqual(["safe"]);

    // Delivery readGfl still fails closed when outputs are omitted.
    expect(readGfl(wf)).toHaveProperty("error");

    // Structural errors still fail closed in readGflStructure.
    expect(
      readGflStructure({
        type: "blueprint",
        key: "bad",
        model: [
          { id: "1", type: "task", title: "A", edges: [{ target: "missing" }] },
        ],
      }),
    ).toHaveProperty("error");
  });
});

describe("gfl-values shared helpers", () => {
  it("unescapes GFL quoted literals while preserving leading dots on globs and regexes", () => {
    expect(unquoteGflLiteral('"kado:observe"')).toBe("kado:observe");
    expect(unquoteGflLiteral('  "a\\"b\\\\c"  ')).toBe('a"b\\c');
    expect(unquoteGflLiteral('".env"')).toBe(".env");
    expect(unquoteGflLiteral('".github/**"')).toBe(".github/**");
    expect(unquoteGflLiteral('"./src/**"')).toBe("./src/**");
    expect(unquoteGflLiteral('".*"')).toBe(".*");
    expect(unquoteGflLiteral(".env")).toBe(".env");
  });

  it("strips leading colons only on keywords and leading dots only on variable keys", () => {
    expect(gflKeyword(":in-progress")).toBe("in-progress");
    expect(gflKeyword("  :kado  ")).toBe("kado");
    expect(gflKeyword(".env")).toBe(".env");
    expect(gflKeyword("./src/**")).toBe("./src/**");

    expect(
      normalizeGflVars({
        ".env": ".env",
        ".writable-globs": [".github/**", "./src/**"],
        ".pattern": ".*",
        plain: ".keep",
      }),
    ).toEqual({
      env: ".env",
      "writable-globs": [".github/**", "./src/**"],
      pattern: ".*",
      plain: ".keep",
    });
    expect(normalizeGflVars(undefined)).toEqual({});
  });

  it("reads primary step actions across action and actions[]", () => {
    expect(readPrimaryStepAction({ action: { calls: '"kado:observe"' } })).toBe(
      "kado:observe",
    );
    expect(
      readPrimaryStepAction({
        action: { on: ":in-progress", calls: '"kado:update-base"' },
      }),
    ).toBe("kado:update-base");
    expect(
      readPrimaryStepAction({
        action: { on: "done", calls: "kado:finish" },
        actions: [
          { on: "done", calls: "kado:finish" },
          { on: ":IN-PROGRESS", calls: '"hook:inject"' },
        ],
      }),
    ).toBe("hook:inject");
    expect(
      readPrimaryStepAction({ action: { on: "done", calls: "kado:finish" } }),
    ).toBeUndefined();
  });

  it("decodes GflBoolean across native booleans, strings, and GFL keywords", () => {
    expect(GflBoolean.parse(true)).toBe(true);
    expect(GflBoolean.parse(false)).toBe(false);
    expect(GflBoolean.parse("true")).toBe(true);
    expect(GflBoolean.parse("false")).toBe(false);
    expect(GflBoolean.parse(":true")).toBe(true);
    expect(GflBoolean.parse(":false")).toBe(false);
    expect(GflBoolean.parse('"true"')).toBe(true);
    expect(GflBoolean.safeParse("maybe").success).toBe(false);
  });

  it("accepts safe regexes and rejects invalid or ReDoS-prone nested quantifiers", () => {
    for (const valid of [
      "^bun test",
      ".*",
      "^git (status|diff|log)\\b",
      "^npm run (test|lint|build)$",
      "^(?:foo)+$",
      "\\(a+\\)+",
      "[(a+)]+",
    ]) {
      expect(SafeRegexPattern.safeParse(valid).success).toBe(true);
    }
    for (const bad of [
      "",
      "a".repeat(201),
      "[unclosed",
      "(a+)+",
      "([a-z]*)*",
      "(a|aa)+",
      "([^/]+)+",
      "(?:a+)+",
      "((a+))+",
      "(a+){2,}",
      "((a|aa)b)+",
      "(a?a?)+",
      "(?:a?)+",
    ]) {
      expect(SafeRegexPattern.safeParse(bad).success).toBe(false);
    }
  });

  it("formats bounded evidence tokens and exports canonical limits", () => {
    expect(formatEvidenceToken("check", "  unit   tests  ")).toBe(
      "check:unit tests",
    );
    expect(formatEvidenceToken("write", "   ")).toBe("");
    expect(formatEvidenceToken("", "value")).toBe("");
    const longToken = formatEvidenceToken("command", "x".repeat(120));
    expect(longToken.length).toBe(80);
    expect(longToken.startsWith("command:")).toBe(true);
    expect(MAX_HOOK_RULES).toBe(100);
    expect(MAX_SKILL_CATALOG).toBe(50);
    expect(MAX_PHASE_CHECKS).toBe(20);
    expect(MAX_PHASE_SKILLS).toBe(30);
    expect(MAX_PHASE_INSTRUCTIONS).toBe(10_000);
  });

  it("aligns StepId across RepositorySettings.phaseOverrides, AssignmentSpec.resume, and sessions", () => {
    const repo = RepositorySettings.parse({
      phaseOverrides: {
        "1": { instructions: "Observe first." },
        act: { modelSize: "large" },
      },
    });
    expect(Object.keys(repo.phaseOverrides ?? {})).toEqual(["1", "act"]);

    const assignment = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "Resume",
      instructions: "Continue",
      repository: "acme/app",
      resume: {
        question: "Which branch?",
        answer: "main",
        phaseId: "2.1",
        cycle: 2,
      },
    });
    expect(assignment.resume?.phaseId).toBe("2.1");
    expect(assignment.resume?.cycle).toBe(2);

    const upload = SessionUpload.parse({
      attemptId: "att_1",
      generation: 1,
      agent: "claude",
      sessionId: "sess_1",
      files: [],
      phaseId: "4",
      cycle: 1,
    });
    expect(upload.phaseId).toBe("4");
    expect(
      SessionDownload.parse({
        agent: "claude",
        sessionId: "sess_1",
        files: [],
        phaseId: "verify",
        cycle: 3,
      }).phaseId,
    ).toBe("verify");
  });
});
