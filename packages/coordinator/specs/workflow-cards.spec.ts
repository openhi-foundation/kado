import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardSettings,
  gflWorkflow,
  readGfl,
  type ExpectedResult,
  type WorkflowEngine,
  type WorkflowRunRecord,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  DynamoWorkflowRunStore,
  FileArtifactStore,
  githubWorkflowCards,
  GitHubBoards,
  GitHubIntegration,
  IngressProcessor,
  IntegrationRegistry,
  LOCAL_AWS_CONFIG,
  ReferenceProvider,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type GitHubApp,
} from "../src";

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const COLUMNS = ["Fridge", "Design", "Ops", "Code", "Doing", "Review", "Done"];

/**
 * A synthetic board: it names the organization's design-brief workflow and
 * says which step each of its own columns stands for.
 */
const BOARD = BoardSettings.parse({
  columns: { working: "Doing", review: "Review" },
  workflow: {
    name: "design-brief",
    columns: { Design: "draft", Review: "approve", Done: "done" },
  },
});

/** A workflow written as the GFL object the registry stores. */
const def = (d: {
  name: string;
  engine: WorkflowEngine;
  lanes?: ReadonlyArray<string>;
  holders?: Record<string, string[]>;
  expected: ExpectedResult;
  steps: Parameters<typeof gflWorkflow>[0]["steps"];
}) => ({
  name: d.name,
  ...(d.holders ? { holders: d.holders } : {}),
  versions: [
    {
      version: "1",
      workflow: gflWorkflow({
        key: d.name,
        lanes: d.lanes,
        result: d.expected,
        engine: d.engine,
        steps: d.steps,
      }),
    },
  ],
});

/** The organization's registry: three workflows; the holders name who holds a role. */
const WORKFLOWS = [
  def({
    name: "design-brief",
    engine: {
      kind: "provider",
      provider: "synthetic",
      inputs: { audience: "operations" },
    },
    lanes: ["designer", "Reviewer"],
    holders: { reviewer: ["alice"] },
    expected: {
      kind: "artifact",
      artifact: "design-brief",
      format: "markdown",
    },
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
  }),
  def({
    name: "ops-checklist",
    engine: { kind: "provider", provider: "synthetic", inputs: {} },
    lanes: ["Operations owner"],
    expected: {
      kind: "artifact",
      artifact: "operations-checklist",
      format: "markdown",
    },
    steps: [
      {
        id: "write",
        title: "Write the checklist",
        next: [{ to: "check" }],
      },
      {
        id: "check",
        title: "Sign off the checklist?",
        kind: "decision",
        role: "operations-owner",
        next: [
          { label: "approved", to: "done" },
          { label: "rework", to: "write" },
        ],
      },
      { id: "done", title: "Checklist signed off", kind: "milestone" },
    ],
  }),
  def({
    name: "patcher",
    engine: { kind: "provider", provider: "synthetic", inputs: {} },
    expected: { kind: "code" },
    steps: [{ id: "fix", title: "Fix it" }],
  }),
];
const REGISTRY = JSON.stringify({ workflows: WORKFLOWS });

const stepsOf = (i: number) => {
  const read = readGfl(WORKFLOWS[i].versions[0].workflow);
  if ("error" in read) throw new Error(read.error);
  return read.steps;
};

const fakeProvider = () =>
  new ReferenceProvider(
    [
      {
        id: "design-brief",
        version: "1",
        result: { kind: "artifact", artifact: "design-brief" },
        steps: stepsOf(0),
        render: (i, round) => `# Brief for ${i.audience} (draft ${round})`,
      },
      {
        id: "ops-checklist",
        version: "1",
        result: { kind: "artifact", artifact: "operations-checklist" },
        steps: stepsOf(1),
        render: () => "- [ ] rotate keys",
      },
      { id: "patcher", version: "1", result: { kind: "code" } },
    ],
    "synthetic",
  );

const fakeApp = () => {
  const github = {
    columns: new Map<string, string>(),
    comments: [] as Array<{ body: string }>,
    pulls: [] as Array<{ head: string }>,
    rest: [] as Array<{ method: string; path: string }>,
    moves: [] as Array<string>,
    /** Fail the next comment post after it lands, as a crash would. */
    crashAfterComment: false,
  };
  const options: Record<string, string> = {};
  COLUMNS.forEach((c) => (options[`O_${c}`] = c));
  const app = {
    installationFor: async () => 7,
    graphql: async (
      _id: number,
      query: string,
      variables: Record<string, unknown> = {},
    ) => {
      if (query.includes("repositoryOwner")) {
        return {
          repositoryOwner: {
            projectV2: {
              id: "P_1",
              fields: {
                nodes: [
                  {
                    __typename: "ProjectV2SingleSelectField",
                    id: "F_status",
                    name: "Status",
                    options: COLUMNS.map((name) => ({ id: `O_${name}`, name })),
                  },
                ],
              },
            },
          },
        };
      }
      if (query.includes("items(first")) {
        return {
          node: {
            items: {
              totalCount: 0,
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      if (query.includes("updateProjectV2ItemFieldValue")) {
        const value = variables.value as { singleSelectOptionId: string };
        github.columns.set(
          String(variables.item),
          options[value.singleSelectOptionId],
        );
        github.moves.push(options[value.singleSelectOptionId]);
        return {
          updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } },
        };
      }
      if (query.includes("fieldValueByName")) {
        const name = github.columns.get(String(variables.item));
        return { node: { fieldValueByName: name ? { name } : null } };
      }
      throw new Error(`unexpected query ${query.slice(0, 40)}`);
    },
    serves: () => true,
    servesRepository: () => true,
    botLogin: "kado-bot[bot]",
    accountLogin: "kado",
    status: async () => 204,
    request: async (
      _i: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      github.rest.push({ method, path });
      if (method === "GET" && path.includes("/comments")) {
        return github.comments;
      }
      if (method === "POST" && path.endsWith("/comments")) {
        github.comments.push({ body: (body as { body: string }).body });
        if (github.crashAfterComment) {
          github.crashAfterComment = false;
          throw new Error("connection lost");
        }
        return { id: github.comments.length };
      }
      if (method === "GET" && path.includes("/pulls")) return github.pulls;
      if (method === "POST" && path.endsWith("/pulls")) {
        github.pulls.push({ head: (body as { head: string }).head });
        return { number: 1 };
      }
      if (method === "GET" && /\/repos\/acme\/site$/.test(path)) {
        return { default_branch: "main" };
      }
      if (method === "POST" && path.endsWith("/labels")) return {};
      return { labels: [], assignees: [{ login: "kado" }] };
    },
  };
  return { app: app as unknown as GitHubApp, github };
};

const world = async () => {
  const tableName = `kado-workflow-cards-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = () =>
    createDocumentClient({ ...LOCAL_AWS_CONFIG, endpoint: dynamo.endpoint });
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const { app, github } = fakeApp();
  const provider = fakeProvider();
  /**
   * Everything the coordinator holds in memory, built again from the table:
   * what a restart does. The provider is outside Kado, so it stays.
   */
  const boot = () => {
    const coordinator = new Coordinator({
      client: client(),
      tableName,
      artifacts,
    });
    const boards = new GitHubBoards(app, coordinator, () => {});
    const store = new DynamoWorkflowRunStore(client(), tableName);
    const cards = githubWorkflowCards(
      app,
      coordinator,
      boards,
      store,
      { synthetic: provider },
      () => {},
    );
    const integration = new GitHubIntegration(
      app,
      "s",
      () => {},
      boards,
      undefined,
      undefined,
      undefined,
      coordinator,
    ).withWorkflows(cards);
    const ingress = new IngressProcessor(
      coordinator,
      new IntegrationRegistry([integration]),
    );
    return { coordinator, boards, store, cards, integration, ingress };
  };
  const first = boot();
  await first.coordinator.putOrgWorkflows("acme", REGISTRY);
  await first.boards.set("acme/1", BOARD);
  return { ...first, boot, github, provider, tableName };
};

type World = Awaited<ReturnType<typeof world>>;

const repository = {
  id: 1,
  name: "site",
  full_name: "acme/site",
  default_branch: "main",
  owner: { login: "acme", type: "Organization" },
};

const send = (
  w: Pick<World, "ingress">,
  messageId: string,
  event: string,
  body: Record<string, unknown>,
) =>
  w.ingress.process([
    {
      messageId,
      body: JSON.stringify({
        source: "github",
        deliveryId: messageId,
        receivedAt: "t",
        payload: {
          event,
          body: { installation: { id: 1 }, repository, ...body },
        },
      }),
    },
  ]);

const issue = (node: string, number: number, labels: string[] = []) => ({
  node_id: node,
  number,
  labels: labels.map((name) => ({ name })),
  title: `Card ${number}`,
  body: "Details",
  html_url: `https://github.com/acme/site/issues/${number}`,
});

const assign = (
  w: World,
  messageId: string,
  node: string,
  number: number,
  labels: string[] = [],
) =>
  send(w, messageId, "issues", {
    action: "assigned",
    sender: { login: "dana" },
    assignee: { login: "kado" },
    issue: issue(node, number, labels),
  });

const say = (
  w: World,
  messageId: string,
  node: string,
  number: number,
  by: string,
  text: string,
  at = new Date(Date.now() + 60_000).toISOString(),
) =>
  send(w, messageId, "issue_comment", {
    action: "created",
    sender: { login: by },
    issue: issue(node, number),
    comment: {
      id: 1,
      body: `@kado ${text}`,
      user: { login: by },
      html_url: "https://github.com/acme/site/issues/1#c",
      created_at: at,
    },
  });

/** A card on the board, in a column, as the project webhook reports it. */
const place = async (w: World, node: string, column: string) => {
  const item = {
    node_id: `PVTI_${node}`,
    project_node_id: "P_1",
    content_node_id: node,
  };
  await w.boards.onItemEvent({ action: "created", projects_v2_item: item });
  await w.boards.onItemEvent({
    action: "edited",
    projects_v2_item: item,
    changes: {
      field_value: { field_node_id: "F_status", to: { name: column } },
    },
  });
  w.github.columns.set(`PVTI_${node}`, column);
};

const runs = (w: World, node: string): Promise<Array<WorkflowRunRecord>> =>
  w.store.list(node);

const said = (w: World, text: string) =>
  w.github.comments.filter((c) => c.body.includes(text)).length;

const noCodePath = (w: World) => {
  // No checkout, branch or PR: nothing is written to pulls or git. Reading
  // the card's conversation while the task is built is not a code path.
  expect(
    w.github.rest.filter(
      (r) =>
        r.method !== "GET" &&
        (r.path.includes("/pulls") || r.path.includes("/git/")),
    ),
  ).toEqual([]);
};

describe("an artifact card through the coordinator", () => {
  it("reaches a decision, resumes on the chosen edge and finishes with no task or PR", async () => {
    const w = await world();
    await place(w, "I_brief", "Design");

    expect(await assign(w, "m1", "I_brief", 1)).toEqual({
      batchItemFailures: [],
    });
    // Intake took the card: no task, no assignment, a run waiting at the
    // diagram's decision.
    expect(await w.coordinator.taskForConversation("github:I_brief")).toBe(
      undefined,
    );
    const [run] = await runs(w, "I_brief");
    expect(run).toMatchObject({
      status: "waiting_for_approval",
      step: "approve",
      startStep: "draft",
      board: "acme/1",
      version: "1",
      externalRunId: "run-1",
    });
    expect(run.workflow).toMatchObject({ name: "design-brief", version: "1" });
    // The card shows its question and the role, not a login.
    expect(said(w, "Awaiting Approve this brief? · Reviewer")).toBe(1);
    expect(said(w, "@alice")).toBe(1);
    expect(said(w, "`@kado yes`, `@kado revise`")).toBe(1);
    expect(said(w, "Brief for operations (draft 1)")).toBe(1);
    expect(w.github.columns.get("PVTI_I_brief")).toBe("Review");

    // The same assignment delivered again starts nothing and says nothing.
    const before = w.github.comments.length;
    await assign(w, "m2", "I_brief", 1);
    expect(w.provider.starts).toBe(1);
    expect(w.github.comments).toHaveLength(before);

    // Someone who doesn't hold the step's role can't decide.
    await say(w, "m3", "I_brief", 1, "bob", "yes");
    expect(said(w, "Only @alice can decide")).toBe(1);
    expect((await runs(w, "I_brief"))[0].status).toBe("waiting_for_approval");

    // A word that isn't one of the step's edge labels isn't a decision.
    await say(w, "m3b", "I_brief", 1, "alice", "approve");
    expect((await runs(w, "I_brief"))[0].resumes).toBe(0);

    // Alice chooses `yes`: the provider follows that edge to the end, the
    // artifact is posted, and the card is in Done.
    await say(w, "m4", "I_brief", 1, "alice", "yes");
    const [done] = await runs(w, "I_brief");
    expect(done).toMatchObject({
      status: "succeeded",
      step: "done",
      resumes: 1,
    });
    expect(done.effects).toEqual(
      expect.arrayContaining(["request_review:0", "publish_artifact"]),
    );
    expect(said(w, 'Recorded "yes". Carrying on.')).toBe(1);
    expect(said(w, "**design-brief**")).toBe(1);
    expect(w.github.columns.get("PVTI_I_brief")).toBe("Done");
    // The run's history names who decided, in which role, and finishes once.
    expect(done.events.map((e) => e.type)).toEqual([
      "step.started",
      "artifact.produced",
      "decision.made",
      "step.completed",
      "step.started",
      "step.completed",
      "run.finished",
    ]);
    expect(done.events.find((e) => e.type === "decision.made")).toMatchObject({
      step: "approve",
      role: "reviewer",
      actor: "alice",
      outcome: "yes",
      version: "1",
      workflow: "design-brief",
    });

    // Saying it again, or redelivering the event, repeats nothing.
    await say(w, "m5", "I_brief", 1, "alice", "yes");
    await say(w, "m4", "I_brief", 1, "alice", "yes");
    expect(said(w, "**design-brief**")).toBe(1);
    expect(await runs(w, "I_brief")).toEqual([done]);
    expect(w.provider.starts).toBe(1);
    noCodePath(w);
  });

  it("keeps the run across a restart during review", async () => {
    const w = await world();
    await place(w, "I_brief", "Design");
    await assign(w, "m1", "I_brief", 1);
    const comments = w.github.comments.length;

    // The coordinator restarts: nothing is left in memory.
    const again = w.boot();
    expect((await again.store.list("I_brief"))[0]).toMatchObject({
      status: "waiting_for_approval",
      externalRunId: "run-1",
    });
    // Assigned again after the restart: the same run, not a second.
    await assign(again as unknown as World, "m2", "I_brief", 1);
    expect(w.provider.starts).toBe(1);
    expect(w.github.comments).toHaveLength(comments);

    await say(again as unknown as World, "m3", "I_brief", 1, "alice", "yes");
    expect((await again.store.list("I_brief"))[0].status).toBe("succeeded");
    expect(w.github.columns.get("PVTI_I_brief")).toBe("Done");
    expect(w.provider.starts).toBe(1);
  });

  it("ignores a decision said before it was asked for, and loops back on another label", async () => {
    const w = await world();
    await place(w, "I_brief", "Design");
    await assign(w, "m1", "I_brief", 1);
    await say(w, "m2", "I_brief", 1, "alice", "yes", "2000-01-01T00:00:00Z");
    expect(said(w, "said before the decision was asked for")).toBe(1);
    expect((await runs(w, "I_brief"))[0].status).toBe("waiting_for_approval");
    // The `revise` edge goes back to drafting; the provider drafts again and
    // the decision is asked again.
    await say(w, "m3", "I_brief", 1, "alice", "revise: shorter");
    const [run] = await runs(w, "I_brief");
    expect(run).toMatchObject({
      status: "waiting_for_approval",
      step: "approve",
      resumes: 1,
    });
    expect(said(w, "Brief for operations (draft 2)")).toBe(1);
    expect(said(w, "Awaiting Approve this brief?")).toBe(2);
    expect(run.effects).not.toContain("publish_artifact");
  });

  it("lets any member decide a role the organization gave no people", async () => {
    const w = await world();
    await place(w, "I_ops", "Fridge");
    await assign(w, "m1", "I_ops", 2, ["workflow:ops-checklist"]);
    const [run] = await runs(w, "I_ops");
    expect(run).toMatchObject({
      status: "waiting_for_approval",
      step: "check",
    });
    expect(run.workflow.name).toBe("ops-checklist");
    expect(said(w, "Awaiting Sign off the checklist? · Operations owner")).toBe(
      1,
    );
    expect(said(w, "- [ ] rotate keys")).toBe(1);

    await say(w, "m2", "I_ops", 2, "carol", "approved");
    const [done] = await runs(w, "I_ops");
    expect(done.status).toBe("succeeded");
    expect(done.effects).toContain("publish_artifact");
    // The board maps no column for this workflow, so the card isn't moved.
    expect(w.github.columns.get("PVTI_I_ops")).toBe("Fridge");
    noCodePath(w);
  });

  it("retries after a partial write without repeating the effect", async () => {
    const w = await world();
    await place(w, "I_ops", "Fridge");
    // The first comment lands, then the call fails: nothing is recorded.
    w.github.crashAfterComment = true;
    const failed = await assign(w, "m1", "I_ops", 2, [
      "workflow:ops-checklist",
    ]);
    expect(failed.batchItemFailures).toEqual([{ itemIdentifier: "m1" }]);
    expect(said(w, "Now at:")).toBe(1);
    expect((await runs(w, "I_ops"))[0].effects).toEqual([]);

    // The queue delivers it again.
    expect(
      await assign(w, "m1", "I_ops", 2, ["workflow:ops-checklist"]),
    ).toEqual({ batchItemFailures: [] });
    expect(said(w, "Now at:")).toBe(1);
    expect(said(w, "Awaiting Sign off")).toBe(1);
    expect(w.provider.starts).toBe(1);
  });

  it("finishes interrupted effects when the backstop sweeps", async () => {
    const w = await world();
    await place(w, "I_ops", "Fridge");
    w.github.crashAfterComment = true;
    await assign(w, "m1", "I_ops", 2, ["workflow:ops-checklist"]);
    const restarted = w.boot();
    expect(await restarted.cards.sweep()).toBe(1);
    expect(said(w, "Now at:")).toBe(1);
    expect(said(w, "Awaiting Sign off")).toBe(1);
    // Still waiting for a person, so it stays open; nothing more is said.
    await restarted.cards.sweep();
    expect(said(w, "Awaiting Sign off")).toBe(1);
  });
});

describe("other cards", () => {
  it("runs the built-in software delivery workflow on a board that names none", async () => {
    const w = await world();
    await w.boards.set(
      "acme/1",
      BoardSettings.parse({ columns: { working: "Doing", review: "Review" } }),
    );
    await place(w, "I_plain", "Fridge");
    await assign(w, "m1", "I_plain", 3);
    const task = await w.coordinator.taskForConversation("github:I_plain");
    expect(task).toBeDefined();
    expect(await runs(w, "I_plain")).toEqual([]);

    // A card on no board at all.
    await assign(w, "m2", "I_nowhere", 4);
    expect(
      await w.coordinator.taskForConversation("github:I_nowhere"),
    ).toBeDefined();
  });

  it("opens a pull request for a code result, once", async () => {
    const w = await world();
    await place(w, "I_code", "Fridge");
    await assign(w, "m1", "I_code", 5, ["workflow:patcher"]);
    await assign(w, "m2", "I_code", 5, ["workflow:patcher"]);
    expect(await w.coordinator.taskForConversation("github:I_code")).toBe(
      undefined,
    );
    expect(w.github.pulls).toEqual([{ head: "workflow/run-1" }]);
    expect((await runs(w, "I_code"))[0].effects).toContain("open_pull_request");
  });

  it("refuses a workflow the registry can't give, saying so once", async () => {
    const w = await world();
    await place(w, "I_brief", "Design");
    await assign(w, "m1", "I_brief", 1, ["workflow:nope"]);
    await assign(w, "m2", "I_brief", 1, ["workflow:nope"]);
    expect(said(w, "I can't run the workflow")).toBe(1);

    // A board that pins a version the registry lacks.
    await w.boards.set(
      "acme/1",
      BoardSettings.parse({
        workflow: { name: "design-brief", version: "9", columns: {} },
      }),
    );
    await place(w, "I_other", "Design");
    await assign(w, "m3", "I_other", 6);
    expect(said(w, 'has no version "9"')).toBe(1);
    expect(await runs(w, "I_brief")).toEqual([]);
    expect(await w.coordinator.taskForConversation("github:I_brief")).toBe(
      undefined,
    );
  });

  it("stops a run with cancel", async () => {
    const w = await world();
    await place(w, "I_brief", "Design");
    await assign(w, "m1", "I_brief", 1);
    await say(w, "m2", "I_brief", 1, "alice", "cancel");
    expect((await runs(w, "I_brief"))[0].status).toBe("canceled");
    expect(said(w, "Stopping.")).toBe(1);
    expect(said(w, "The workflow was canceled")).toBe(1);
  });
});
