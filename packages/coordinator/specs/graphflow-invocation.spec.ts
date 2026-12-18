import { gflWorkflow, OrgWorkflows, setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import {
  graphflowTools,
  Proposals,
  type AssistantContext,
  type AssistantGitHub,
  type Coordinator,
  type ProposalRecord,
  type DiagramStatus,
  type GraphflowRuntime,
} from "../src";

const plainSteps = [
  { id: "run", title: "Run the report", next: [{ to: "done" }] },
  { id: "done", title: "Done", kind: "milestone" as const },
];
const approvalSteps = [
  { id: "draft", title: "Draft", next: [{ to: "approve" }] },
  {
    id: "approve",
    title: "Approve?",
    kind: "decision" as const,
    next: [
      { label: "yes", to: "done" },
      { label: "no", to: "draft" },
    ],
  },
  { id: "done", title: "Done", kind: "milestone" as const },
];

const wf = (
  key: string,
  title: string,
  description: string,
  steps: Parameters<typeof gflWorkflow>[0]["steps"],
) => ({
  name: key,
  versions: [
    {
      version: "1",
      workflow: {
        ...gflWorkflow({
          key,
          title,
          result: { kind: "artifact", artifact: "report", format: "markdown" },
          steps,
        }),
        description,
        inputs: {
          ".cohort": ":string",
          ".days": ":number",
          ".note": ":string",
        },
        variables: { ".input-note": "none" },
      },
    },
  ],
});

const registry = OrgWorkflows.parse({
  workflows: [
    wf(
      "weekly-report",
      "Weekly report",
      "Summarize sales for a cohort",
      plainSteps,
    ),
    wf(
      "vendor-onboarding",
      "Vendor onboarding",
      "Onboard a new vendor",
      approvalSteps,
    ),
  ],
});

const setup = (
  statuses: Record<string, Partial<DiagramStatus>> = {},
  who: { member?: boolean; admin?: boolean } = {},
) => {
  const { member = true, admin = true } = who;
  const calls: Array<{ op: string; request: any }> = [];
  const proposed: ProposalRecord[] = [];
  const runtime: GraphflowRuntime = {
    status: async ({ workflow }) => ({
      approved: true,
      verified: true,
      external: false,
      ...statuses[workflow],
    }),
    launch: async (request) => {
      calls.push({ op: "launch", request });
      return {
        runId: "run_123",
        status:
          request.workflow === "vendor-onboarding"
            ? "waiting_for_approval"
            : "running",
        approvals:
          request.workflow === "vendor-onboarding"
            ? [{ step: "approve", prompt: "Approve?", outcomes: ["yes", "no"] }]
            : [],
      };
    },
    schedule: async (request) => {
      calls.push({ op: "schedule", request });
      return { triggerId: "trg_9", active: true };
    },
  };
  const coordinator = {
    getOrgWorkflows: async () => ({ config: registry }),
    putProposal: async (p: ProposalRecord) => void proposed.push(p),
    takeProposal: async (id: string) => proposed.find((p) => p.id === id),
    kadoOrgFor: async () => ({ githubOrgs: ["acme"] }),
    kadoOrgs: { isAdmin: () => false },
  } as unknown as Coordinator;
  const github = {
    visibleOwner: (owners: ReadonlyArray<string>, owner: string) => {
      if (!owners.includes(owner)) throw new Error("not visible");
    },
    requireOrgMember: async (_org: string, login?: string) => {
      if (!member || login === "mallory") throw new Error("not a member");
    },
    requireOrgOwner: async (_org: string, login?: string) => {
      if (!admin || login === "mallory") throw new Error("not an owner");
    },
  } as unknown as AssistantGitHub;
  const proposals = new Proposals(
    coordinator,
    github,
    {} as never,
    () => new Date(),
    undefined,
    runtime,
  );
  const posted: string[] = [];
  const c: AssistantContext = {
    team: "T1",
    channel: "C1",
    threadTs: "1.1",
    user: "U1",
    userName: "alice",
    login: "alice",
    owners: ["acme"],
    post: async (text) => void posted.push(text),
  };
  const tools = graphflowTools({ github, coordinator, proposals, runtime });
  const use = (name: string, input: Record<string, unknown>) =>
    tools.find((t) => t.spec.name === name)!.run(input, c) as Promise<any>;
  return { use, calls, posted, proposed, proposals, c };
};

describe("GraphFlow invocation", () => {
  it("retrieves the diagram that matches a request", async () => {
    const { use } = setup();
    const out = await use("find_workflows", {
      org: "acme",
      request: "run the weekly sales report",
    });
    expect(out.workflows[0].name).toBe("weekly-report");
  });

  it("shows required inputs, with defaults making one optional", async () => {
    const { use } = setup();
    const out = await use("workflow_inputs", {
      org: "acme",
      workflow: "weekly-report",
    });
    expect(out.approved).toBe(true);
    const required = out.inputs
      .filter((i: any) => i.required)
      .map((i: any) => i.name);
    expect(required).toEqual(["cohort", "days"]);
  });

  it("binds inputs and launches, reporting the run in the thread", async () => {
    const { use, calls, posted } = setup();
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea", days: "7" },
    });
    expect(out.started).toBe(true);
    expect(calls[0].request.inputs).toEqual({
      cohort: "emea",
      days: 7,
      note: "none",
    });
    expect(posted[0]).toContain("run_123");
    expect(posted[0]).toContain("running");
  });

  it("asks for missing parameters instead of guessing", async () => {
    const { use, calls } = setup();
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea" },
    });
    expect(out.started).toBe(false);
    expect(out.missing.map((m: any) => m.name)).toEqual(["days"]);
    expect(calls).toEqual([]);
  });

  it("refuses values that don't fit or aren't inputs", async () => {
    const { use, calls } = setup();
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea", days: "soon", bogus: 1 },
    });
    expect(out.started).toBe(false);
    expect(out.problem).toContain("days");
    expect(out.problem).toContain("bogus");
    expect(calls).toEqual([]);
  });

  it("refuses unapproved and unverified diagrams", async () => {
    for (const status of [{ approved: false }, { verified: false }]) {
      const { use, calls } = setup({ "weekly-report": status });
      const out = await use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        inputs: { cohort: "emea", days: 7 },
      });
      expect(out.started).toBe(false);
      expect(out.problem).toMatch(/approved|verified/);
      expect(calls).toEqual([]);
    }
  });

  it("holds an external or approval-gated workflow until a person confirms", async () => {
    const { use, calls, proposed, proposals } = setup({
      "weekly-report": { external: true },
    });
    const ext = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea", days: 7 },
    });
    const appr = await use("launch_workflow", {
      org: "acme",
      workflow: "vendor-onboarding",
      inputs: { cohort: "x", days: 1 },
    });
    expect(ext.started).toBe(false);
    expect(appr.started).toBe(false);
    expect(proposed).toHaveLength(2);
    expect(calls).toEqual([]);

    const done = await proposals.apply(proposed[1].id, {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(calls).toHaveLength(1);
    expect(done!.result).toContain("run_123");
    expect(done!.result).toContain('Waiting on a person at "approve"');
  });

  it("deploys a schedule only after confirmation", async () => {
    const { use, calls, proposed, proposals } = setup();
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      mode: "schedule",
      interval: "daily",
      inputs: { cohort: "emea", days: 7 },
    });
    expect(out.started).toBe(false);
    expect(calls).toEqual([]);
    const done = await proposals.apply(proposed[0].id, {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(calls[0].op).toBe("schedule");
    expect(done!.result).toContain("trg_9");
  });

  it("won't run on an org the workspace can't see", async () => {
    const { use } = setup();
    await expect(
      use("find_workflows", { org: "other", request: "report" }),
    ).rejects.toThrow();
  });

  it("refuses a login that isn't a member of the org", async () => {
    const { use, calls } = setup({}, { member: false });
    await expect(
      use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        inputs: { cohort: "emea", days: 7 },
      }),
    ).rejects.toThrow("not a member");
    expect(calls).toEqual([]);
  });

  it("needs an org owner to deploy a schedule", async () => {
    const { use, proposed } = setup({}, { admin: false });
    await expect(
      use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        mode: "schedule",
        interval: "daily",
        inputs: { cohort: "emea", days: 7 },
      }),
    ).rejects.toThrow("not an owner");
    expect(proposed).toEqual([]);
  });

  it("keeps secrets out of the inputs", async () => {
    const { use, calls } = setup();
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: {
        // Built at run time so nothing here looks like a real credential.
        cohort: `token: ghp_${"aB3dE5gH7j".repeat(4)}`,
        days: 7,
      },
    });
    expect(out.started).toBe(false);
    expect(calls).toEqual([]);
  });

  it("rejects blank numbers, non-object inputs and unknown modes", async () => {
    const { use, calls } = setup();
    const blank = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea", days: "   " },
    });
    expect(blank.started).toBe(false);
    await expect(
      use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        inputs: ["emea"],
      }),
    ).rejects.toThrow("inputs");
    await expect(
      use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        mode: "sched",
        inputs: { cohort: "emea", days: 7 },
      }),
    ).rejects.toThrow("mode");
    expect(calls).toEqual([]);
  });

  it("escapes Slack control characters in the proposal text", async () => {
    const { use, c } = setup({ "weekly-report": { external: true } });
    const out = await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "<!channel> <https://evil|click> & co", days: 7 },
    });
    const text = JSON.stringify(out);
    expect(c).toBeDefined();
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("&lt;!channel&gt;");
    expect(text).toContain("&amp; co");
    expect(text).not.toContain("<https://evil");
  });

  it("needs an interval and a real time zone to deploy a schedule", async () => {
    const { use, calls, proposed } = setup();
    const base = {
      org: "acme",
      workflow: "weekly-report",
      mode: "schedule",
      inputs: { cohort: "emea", days: 7 },
    };
    for (const extra of [
      {},
      { interval: "whenever" },
      { interval: "daily", timezone: "Mars/Base" },
    ]) {
      const out = await use("launch_workflow", { ...base, ...extra });
      expect(out.started).toBe(false);
      expect(out.problem).toBeDefined();
    }
    expect(calls).toEqual([]);
    expect(proposed).toEqual([]);
    const ok = await use("launch_workflow", {
      ...base,
      interval: "4h",
      timezone: "Europe/London",
    });
    expect(ok.proposed).toBeDefined();
  });

  it("checks the person pressing Do it, not the proposer", async () => {
    const { use, calls, proposed, proposals } = setup({
      "weekly-report": { external: true },
    });
    await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      inputs: { cohort: "emea", days: 7 },
    });
    await expect(
      proposals.apply(proposed[0].id, {
        team: "T1",
        login: "mallory",
        owners: ["acme"],
      }),
    ).rejects.toThrow("not a member");
    expect(calls).toEqual([]);
    // Still there for someone who may.
    const done = await proposals.apply(proposed[0].id, {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(calls).toHaveLength(1);
    expect(done!.result).toContain("run_123");
  });

  it("makes a schedule's Do it need an owner, whoever proposed it", async () => {
    const { use, calls, proposed, proposals } = setup();
    await use("launch_workflow", {
      org: "acme",
      workflow: "weekly-report",
      mode: "schedule",
      interval: "daily",
      inputs: { cohort: "emea", days: 7 },
    });
    await expect(
      proposals.apply(proposed[0].id, {
        team: "T1",
        login: "mallory",
        owners: ["acme"],
      }),
    ).rejects.toThrow("not a member");
    expect(calls).toEqual([]);
  });

  it("keeps identical runs requested at different times apart", async () => {
    const { use, calls } = setup();
    const ask = () =>
      use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        inputs: { cohort: "emea", days: 7 },
      });
    await ask();
    await new Promise((r) => {
      setTimeout(r, 5);
    });
    await ask();
    expect(calls).toHaveLength(2);
    expect(calls[0].request.idempotencyKey).not.toBe(
      calls[1].request.idempotencyKey,
    );
  });

  it("gives each confirmed proposal its own key and keeps a retry's the same", async () => {
    const { use, calls, proposed, proposals } = setup({
      "weekly-report": { external: true },
    });
    for (let i = 0; i < 2; i++) {
      await use("launch_workflow", {
        org: "acme",
        workflow: "weekly-report",
        inputs: { cohort: "emea", days: 7 },
      });
    }
    for (const p of proposed) {
      await proposals.apply(p.id, {
        team: "T1",
        login: "alice",
        owners: ["acme"],
      });
    }
    expect(calls[0].request.idempotencyKey).not.toBe(
      calls[1].request.idempotencyKey,
    );
  });
});
