import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardSettings,
  DESIGN_MARKER,
  PLAN_MARKER,
  PoolSettings,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  boardNotes,
  boardStateOf,
  branchName,
  branchType,
  conventionalType,
  Coordinator,
  createDocumentClient,
  createTable,
  currentIteration,
  FileArtifactStore,
  GitHubBoards,
  GitHubDeliveryTarget,
  GitHubIntegration,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  applyRules,
  type ChatModel,
  type CreateTaskInput,
  type DynamoDbLocal,
  type GitHubApp,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const FIELDS = {
  nodes: [
    {
      __typename: "ProjectV2SingleSelectField",
      id: "F_status",
      name: "Status",
      options: [
        { id: "O_ice", name: "Icebox" },
        { id: "O_fridge", name: "Fridge" },
        { id: "O_doing", name: "Doing" },
        { id: "O_review", name: "Review" },
        { id: "O_testing", name: "Testing" },
      ],
    },
    { __typename: "ProjectV2IterationField", id: "F_sprint", name: "Sprint" },
    { __typename: "ProjectV2Field", id: "F_title", name: "Title" },
  ],
};

const ITERATIONS = [
  { id: "I_79", startDate: "2026-10-19", duration: 14 },
  { id: "I_80", startDate: "2026-11-02", duration: 14 },
];

/** The parts of the App boards use, answering GraphQL from canned data. */
const fakeApp = (
  opts: { sprint?: string; failMoves?: boolean; refuseAccount?: boolean } = {},
) => {
  const calls: Array<{
    installationId: number;
    query: string;
    variables: Record<string, unknown>;
  }> = [];
  /** Card columns by item id, issue assignees, and REST calls made. */
  const github = {
    columns: new Map<string, string>(),
    failColumns: false,
    assignees: ["kado"],
    labels: [] as Array<string>,
    /** Issues the ready-column sweep reads by card id. */
    cards: new Map<string, Record<string, unknown>>(),
    rest: [] as Array<{ method: string; path: string; body?: unknown }>,
    /** Labels created in the repository. */
    created: [] as Array<unknown>,
  };
  const app = {
    installationFor: async (owner: string) => (owner === "acme" ? 7 : 9),
    graphql: async (
      installationId: number,
      query: string,
      variables: Record<string, unknown> = {},
    ) => {
      calls.push({ installationId, query, variables });
      if (query.includes("nodes(ids")) {
        return {
          nodes: (variables.ids as Array<string>).map(
            (id) => github.cards.get(id) ?? null,
          ),
        };
      }
      if (query.includes("repositoryOwner")) {
        return {
          repositoryOwner:
            variables.number === 1
              ? { projectV2: { id: "P_1", fields: FIELDS } }
              : { projectV2: null },
        };
      }
      if (query.includes("items(first")) {
        return {
          node: {
            items: {
              // Five cards; one is on an issue this installation can't see.
              totalCount: 5,
              nodes: [
                { id: "PVTI_a", content: { __typename: "Issue", id: "I_a" } },
                {
                  id: "PVTI_b",
                  content: { __typename: "PullRequest", id: "PR_b" },
                },
                { id: "PVTI_c", content: { __typename: "DraftIssue" } },
                { id: "PVTI_d", content: null },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      if (
        query.includes("fieldValueByName") &&
        !query.includes("configuration")
      ) {
        if (github.failColumns) throw new Error("graphql: forbidden");
        const name = github.columns.get(String(variables.item));
        return { node: { fieldValueByName: name ? { name } : null } };
      }
      if (query.includes("fieldValueByName")) {
        return {
          item: {
            fieldValueByName: opts.sprint ? { iterationId: opts.sprint } : null,
          },
          field: { configuration: { iterations: ITERATIONS } },
        };
      }
      if (query.includes("node(id: $field)") && !query.includes("item:")) {
        return { node: { options: FIELDS.nodes[0].options } };
      }
      if (query.includes("updateProjectV2ItemFieldValue")) {
        if (opts.failMoves) throw new Error("graphql: forbidden");
        return {
          updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } },
        };
      }
      throw new Error(`unexpected query ${query.slice(0, 40)}`);
    },
    /** The account's token: calls are recorded with installation 0. */
    graphqlAs: async (
      token: string,
      query: string,
      variables: Record<string, unknown> = {},
    ) => {
      if (opts.refuseAccount) {
        throw new Error(
          "graphql: kado does not have the correct permissions to execute `UpdateProjectV2ItemFieldValue`",
        );
      }
      expect(token).toBe("ghu_account");
      return app.graphql(0, query, variables);
    },
    serves: () => true,
    servesRepository: () => true,
    botLogin: "kado-bot[bot]",
    accountLogin: "kado",
    status: async () => 204,
    request: async (
      _installationId: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      if (method === "POST" && path.endsWith("/labels")) {
        github.created.push(body);
        return {};
      }
      // Reading the conversation and branch history is not a write.
      const history =
        method === "GET" && /\/(comments|reviews|compare\/.*)(\?|$)/.test(path);
      if (!history) github.rest.push({ method, path, body });
      if (history) return [];
      if (method === "GET") {
        return {
          assignees: github.assignees.map((login) => ({ login })),
          labels: github.labels.map((name) => ({ name })),
        };
      }
      return { id: 500 + github.rest.length };
    },
  };
  return { app: app as unknown as GitHubApp, calls, github };
};

const setup = async (
  opts: Parameters<typeof fakeApp>[0] & { account?: boolean } = {},
) => {
  const tableName = `kado-boards-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });
  const { app, calls, github } = fakeApp(opts);
  const logs: Array<Record<string, unknown>> = [];
  const boards = new GitHubBoards(
    app,
    coordinator,
    (line) => logs.push(line),
    () => "2026-10-27",
    { token: async () => (opts.account ? "ghu_account" : undefined) },
  );
  return { coordinator, boards, app, calls, logs, github };
};

const settings = (extra: Record<string, unknown> = {}) =>
  BoardSettings.parse({
    columns: { working: "Doing", review: "Review" },
    ...extra,
  });

const moves = (calls: ReturnType<typeof fakeApp>["calls"]) =>
  calls
    .filter((c) => c.query.includes("updateProjectV2ItemFieldValue"))
    .map((c) => ({ item: c.variables.item, value: c.variables.value }));

describe("board set", () => {
  it("resolves the columns and records the cards it can read", async () => {
    const { boards, coordinator, calls } = await setup();
    const result = await boards.set(
      "acme/1",
      settings({ issues: { sprint: "current" } }),
    );
    expect(result.indexed).toBe(2);
    expect(result.unreadable).toBe(2);
    expect(result.record.project).toEqual({
      projectId: "P_1",
      fieldId: "F_status",
      options: { Doing: "O_doing", Review: "O_review" },
      sprintFieldId: "F_sprint",
    });
    expect(calls[0].installationId).toBe(7);
    expect(await coordinator.boardItems("I_a")).toMatchObject([
      { board: "acme/1", itemId: "PVTI_a" },
    ]);
  });

  it("keeps the board's check-ins when settings come without one", async () => {
    const { boards, coordinator } = await setup();
    await boards.set(
      "acme/1",
      settings({ checkin: { team: "T1", channel: "C9" } }),
    );
    // As `kado board set` sends them: no checkin.
    await boards.set("acme/1", settings({ ready: ["Icebox"] }));
    const [record] = await coordinator.listBoards();
    expect(record.settings.ready).toEqual(["Icebox"]);
    expect(record.settings.checkin).toEqual({
      team: "T1",
      channel: "C9",
      enabled: true,
    });
  });

  it("refuses a column the field doesn't have", async () => {
    const { boards, coordinator } = await setup();
    await expect(
      boards.set("acme/1", settings({ columns: { working: "Drinking" } })),
    ).rejects.toThrow('has no column "Drinking"');
    expect(await coordinator.listBoards()).toEqual([]);
  });

  it("refuses a sprint field that isn't an iteration, and a missing board", async () => {
    const { boards } = await setup();
    await expect(
      boards.set(
        "acme/1",
        settings({ issues: { sprint: "current", sprintField: "Title" } }),
      ),
    ).rejects.toThrow('no iteration field "Title"');
    await expect(boards.set("acme/2", settings())).rejects.toThrow(
      "no project board acme/2",
    );
  });
});

describe("card index", () => {
  it("follows item events on configured boards only", async () => {
    const { boards, coordinator } = await setup();
    await boards.set("acme/1", settings());
    const event = (action: string, project = "P_1") => ({
      action,
      projects_v2_item: {
        node_id: "PVTI_new",
        project_node_id: project,
        content_node_id: "I_new",
      },
    });
    await boards.onItemEvent(event("created", "P_other"));
    expect(await coordinator.boardItems("I_new")).toEqual([]);
    await boards.onItemEvent(event("created"));
    expect(await coordinator.boardItems("I_new")).toMatchObject([
      { board: "acme/1", itemId: "PVTI_new" },
    ]);
    await boards.onItemEvent(event("deleted"));
    expect(await coordinator.boardItems("I_new")).toEqual([]);
  });

  it("remembers the column from edits, for cards GitHub hides", async () => {
    const { boards, coordinator, github } = await setup();
    await boards.set("acme/1", settings({ ready: ["Icebox"] }));
    const item = {
      node_id: "PVTI_x",
      project_node_id: "P_1",
      content_node_id: "I_x",
    };
    const edited = (
      field: string,
      to: { id?: string; name?: string } | null,
    ) => ({
      action: "edited",
      projects_v2_item: item,
      changes: { field_value: { field_node_id: field, to } },
    });
    await boards.onItemEvent({ action: "created", projects_v2_item: item });
    await boards.onItemEvent(
      edited("F_status", { id: "O_ice", name: "Icebox" }),
    );
    // Another field, or a later event without changes, keeps the column.
    await boards.onItemEvent(edited("F_sprint", { name: "Sprint 1" }));
    await boards.onItemEvent({ action: "reordered", projects_v2_item: item });
    expect(await coordinator.boardItems("I_x")).toMatchObject([
      { itemId: "PVTI_x", column: "Icebox" },
    ]);

    // The issue is in another organization: the live read comes back empty.
    expect(github.columns.has("PVTI_x")).toBe(false);
    expect(await boards.gatedPlaces("I_x")).toEqual([
      {
        board: "acme/1",
        name: "acme/1",
        column: "Icebox",
        ready: ["Icebox"],
        later: ["Review"],
      },
    ]);

    // A live column still wins over the remembered one.
    github.columns.set("PVTI_x", "Fridge");
    expect((await boards.gatedPlaces("I_x"))[0]?.column).toBe("Fridge");

    await boards.onItemEvent(edited("F_status", null));
    github.columns.delete("PVTI_x");
    expect((await boards.gatedPlaces("I_x"))[0]?.column).toBeUndefined();
  });

  it("remembers where it moved a card", async () => {
    const { boards, coordinator } = await setup();
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review");
    expect(await coordinator.boardItems("I_a")).toMatchObject([
      { itemId: "PVTI_a", column: "Review" },
    ]);
  });
});

describe("moving cards", () => {
  it("fills an empty sprint when work starts, then moves the card", async () => {
    const { boards, calls } = await setup();
    await boards.set("acme/1", settings({ issues: { sprint: "current" } }));
    await boards.move("I_a", "working");
    expect(moves(calls)).toEqual([
      { item: "PVTI_a", value: { iterationId: "I_79" } },
      { item: "PVTI_a", value: { singleSelectOptionId: "O_doing" } },
    ]);
  });

  it("leaves a card's sprint alone when it has one", async () => {
    const { boards, calls } = await setup({ sprint: "I_80" });
    await boards.set("acme/1", settings({ issues: { sprint: "current" } }));
    await boards.move("I_a", "working");
    expect(moves(calls)).toEqual([
      { item: "PVTI_a", value: { singleSelectOptionId: "O_doing" } },
    ]);
  });

  it("puts a card back in the first ready column, on boards set up before those were recorded too", async () => {
    const { boards, calls, coordinator } = await setup();
    await boards.set("acme/1", settings({ ready: ["Icebox", "Fridge"] }));
    await boards.move("I_a", "ready");
    expect(moves(calls)).toEqual([
      { item: "PVTI_a", value: { singleSelectOptionId: "O_ice" } },
    ]);

    // An older record knows only the columns' options.
    const [record] = await coordinator.listBoards();
    const { Icebox: _ice, Fridge: _fridge, ...older } = record.project.options;
    await coordinator.putBoard("acme/1", record.settings, {
      ...record.project,
      options: older,
    });
    calls.length = 0;
    await boards.move("I_a", "ready");
    expect(moves(calls)).toEqual([
      { item: "PVTI_a", value: { singleSelectOptionId: "O_ice" } },
    ]);
  });

  it("never moves a card out of a column people keep, such as a Fridge", async () => {
    const { boards, calls, github, logs } = await setup();
    await boards.set("acme/1", settings({ ready: ["Icebox"] }));
    github.columns.set("PVTI_a", "Fridge");
    await boards.move("I_a", "working");
    await boards.move("I_a", "review");
    expect(moves(calls)).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({ reason: "people_column", column: "Fridge" }),
    );
    // From a ready column it moves as usual.
    github.columns.set("PVTI_a", "Icebox");
    await boards.move("I_a", "working");
    expect(moves(calls)).toHaveLength(1);
  });

  it("does nothing for a state the board has no column for, or an issue with no card", async () => {
    const { boards, calls } = await setup();
    await boards.set("acme/1", settings());
    await boards.move("I_a", "stuck");
    await boards.move("I_elsewhere", "working");
    expect(moves(calls)).toEqual([]);
  });

  it("logs a failed move instead of throwing", async () => {
    const { boards, logs } = await setup({ failMoves: true });
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review");
    expect(logs).toMatchObject([
      { msg: "kado.board_move_failed", board: "acme/1", state: "review" },
    ]);
  });

  it("moves its own organization's cards as the board owner's installation", async () => {
    const { boards, calls } = await setup({ account: true });
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review", { owner: "Acme" });
    expect(moves(calls)).toEqual([
      { item: "PVTI_a", value: { singleSelectOptionId: "O_review" } },
    ]);
    expect(
      calls.filter((c) => c.query.includes("updateProjectV2ItemFieldValue")),
    ).toMatchObject([{ installationId: 7 }]);
  });

  it("leaves another organization's card alone without the account's token", async () => {
    const { boards, calls, logs } = await setup();
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review", { owner: "other", throwOnError: true });
    expect(moves(calls)).toEqual([]);
    expect(logs).toMatchObject([
      {
        msg: "kado.board_move_skipped",
        board: "acme/1",
        reason: "cross_org",
      },
    ]);
    expect(await boards.unmovable("I_a", "other")).toEqual(["acme/1"]);
    expect(await boards.unmovable("I_a", "acme")).toEqual([]);
  });

  it("moves another organization's card with the account's token", async () => {
    const { boards, calls, coordinator } = await setup({ account: true });
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review", { owner: "other", throwOnError: true });
    expect(
      calls.filter((c) => c.query.includes("updateProjectV2ItemFieldValue")),
    ).toMatchObject([{ installationId: 0 }]);
    expect(await coordinator.boardItems("I_a")).toMatchObject([
      { column: "Review" },
    ]);
    expect(await boards.unmovable("I_a", "other")).toEqual([]);
  });

  it("skips a card GitHub won't let the account move, without throwing", async () => {
    const { boards, logs } = await setup({
      account: true,
      refuseAccount: true,
    });
    await boards.set("acme/1", settings());
    await boards.move("I_a", "review", { owner: "other", throwOnError: true });
    expect(logs).toMatchObject([
      { msg: "kado.board_move_skipped", reason: "account_refused" },
    ]);
  });

  it("reads another organization's column with the account's token, or falls back to the recorded one", async () => {
    const withToken = await setup({ account: true });
    await withToken.boards.set("acme/1", settings({ ready: ["Icebox"] }));
    withToken.github.columns.set("PVTI_a", "Icebox");
    expect(await withToken.boards.gatedPlaces("I_a", "other")).toEqual([
      {
        board: "acme/1",
        name: "acme/1",
        column: "Icebox",
        ready: ["Icebox"],
        later: ["Review"],
      },
    ]);

    const without = await setup();
    await without.boards.set("acme/1", settings({ ready: ["Icebox"] }));
    without.github.columns.set("PVTI_a", "Icebox");
    await without.coordinator.putBoardItem("I_a", "acme/1", "PVTI_a", "Fridge");
    // No token: GitHub isn't asked, the webhook's column stands.
    expect(await without.boards.gatedPlaces("I_a", "other")).toEqual([
      {
        board: "acme/1",
        name: "acme/1",
        column: "Fridge",
        ready: ["Icebox"],
        later: ["Review"],
      },
    ]);
  });

  it("ignores a late record for an assignment that already finished", async () => {
    const requests: Array<string> = [];
    const moved: Array<string> = [];
    const app = {
      servesRepository: () => true,
      request: async (_id: number, method: string, path: string) => {
        requests.push(`${method} ${path}`);
        return { id: 1 };
      },
    } as unknown as GitHubApp;
    const coordinator = {
      getAssignment: async () => ({
        assignmentId: "asg_1",
        state: "succeeded",
      }),
      getTask: async () => ({ statusCommentId: "5" }),
    } as unknown as Coordinator;
    const boards = {
      move: async (_id: string, state: string) => {
        moved.push(state);
      },
      blockedLabel: async () => undefined,
    } as unknown as GitHubBoards;
    const target = new GitHubDeliveryTarget(
      app,
      coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
      boards,
    );
    await target.deliver({
      outboxId: "obx_1",
      taskId: "tsk_1",
      assignmentId: "asg_1",
      state: "running",
      source: {
        kind: "github",
        context: {
          installationId: 1,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          issueNodeId: "I_a",
          defaultBranch: "main",
        },
      },
    } as never);
    expect(requests).toEqual([]);
    expect(moved).toEqual([]);
  });

  it("replies in the thread to whoever answered, once, when the run finishes", async () => {
    const posted: Array<{ method: string; path: string; body?: unknown }> = [];
    const app = {
      servesRepository: () => true,
      accountLogin: "kado",
      request: async (
        _id: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        posted.push({ method, path, body });
        return { id: 1 };
      },
    } as unknown as GitHubApp;
    const claimed = new Set<string>();
    const coordinator = {
      getAssignment: async () => ({
        assignmentId: "asg_2",
        state: "succeeded",
        answeredBy: "kay",
        source: { context: {} },
      }),
      getTask: async () => ({ statusCommentId: "5" }),
      claimEvent: async (_s: string, id: string) =>
        claimed.has(id) ? false : (claimed.add(id), true),
    } as unknown as Coordinator;
    const target = new GitHubDeliveryTarget(
      app,
      coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    const record = {
      outboxId: "obx_2",
      taskId: "tsk_1",
      assignmentId: "asg_2",
      state: "succeeded",
      source: {
        kind: "github",
        context: {
          installationId: 1,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          defaultBranch: "main",
        },
      },
    } as never;
    await target.deliver(record);
    await target.deliver(record);
    const replies = posted.filter(
      (r) =>
        r.method === "POST" && r.path === "/repos/acme/app/issues/3/comments",
    );
    expect(replies).toHaveLength(1);
    const body = (replies[0].body as { body: string }).body;
    expect(body).toStartWith("@kay thanks, I carried on with your answer.");
    expect(body).toContain("Done, no changes were needed.");
    expect(body).not.toContain("kado:status");
  });

  it("maps delivery states to board states", () => {
    expect(boardStateOf("queued")).toBe("queued");
    expect(boardStateOf("running")).toBe("working");
    // A new PR goes where its validation phase says.
    expect(boardStateOf("succeeded", "draft_checks")).toBe("working");
    expect(boardStateOf("succeeded", "unconfigured")).toBe("working");
    expect(boardStateOf("succeeded", "unvalidated")).toBe("review");
    expect(boardStateOf("succeeded")).toBe("stuck");
    expect(boardStateOf("failed", "draft_checks")).toBe("stuck");
    expect(boardStateOf("canceled")).toBeUndefined();
  });

  it("finds the iteration covering a day", () => {
    expect(currentIteration(ITERATIONS, "2026-11-01")?.id).toBe("I_79");
    expect(currentIteration(ITERATIONS, "2026-11-02")?.id).toBe("I_80");
    expect(currentIteration(ITERATIONS, "2026-12-01")).toBeUndefined();
  });
});

describe("instructions", () => {
  const assigned = (nodeId: string) => ({
    source: "github",
    deliveryId: `d-${nodeId}`,
    receivedAt: "t",
    payload: {
      event: "issues",
      body: {
        action: "assigned",
        installation: { id: 1 },
        repository: {
          id: 1,
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        },
        sender: { login: "dana" },
        assignee: { login: "kado" },
        issue: {
          node_id: nodeId,
          number: 3,
          title: "Fix it",
          body: "Details",
          html_url: "https://github.com/acme/app/issues/3",
        },
      },
    },
  });

  it("adds the self-check always and each board's notes and rules", async () => {
    const { boards, coordinator, app } = await setup();
    await boards.set(
      "acme/1",
      settings({
        issues: { labels: "required", type: "required" },
        notes: "Branch from main.",
      }),
    );
    await coordinator.putBoard(
      "other/4",
      settings({ notes: "Second board." }),
      {
        projectId: "P_4",
        fieldId: "F",
        options: {},
      },
    );
    await coordinator.putBoardItem("I_a", "other/4", "PVTI_x");
    const integration = new GitHubIntegration(app, "s", () => {}, boards);

    const none = await integration.normalize(assigned("I_none"));
    expect(none?.instructions).toContain("## Before you finish");
    expect(none?.instructions).not.toContain("## Board");
    expect(none?.source.context?.issueNodeId).toBe("I_none");

    const two = await integration.normalize(assigned("I_a"));
    expect(two?.instructions).toContain("## Board acme/1");
    expect(two?.instructions).toContain("Branch from main.");
    expect(two?.instructions).toContain("existing labels");
    expect(two?.instructions).toContain(
      "has an issue type when its organization defines",
    );
    expect(two?.instructions).toContain("## Board other/4");
    expect(two?.instructions).toContain("Second board.");
  });

  it("writes nothing for a board with no notes or rules beyond its heading", () => {
    expect(
      boardNotes([
        {
          board: "acme/1",
          settings: settings(),
          project: { projectId: "P", fieldId: "F", options: {} },
          updatedAt: "t",
        },
      ]),
    ).toBe("## Board acme/1");
  });
});

describe("ready columns", () => {
  const issueEvent = (action: string, deliveryId: string) => ({
    source: "github",
    deliveryId,
    receivedAt: "t",
    payload: {
      event: "issues",
      body: {
        action,
        installation: { id: 1 },
        repository: {
          id: 1,
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        },
        sender: { login: "dana" },
        assignee: { login: "kado" },
        issue: {
          node_id: "I_a",
          number: 3,
          title: "Fix it",
          body: "Details",
          html_url: "https://github.com/acme/app/issues/3",
        },
      },
    },
  });
  const cardMoved = (deliveryId: string) => ({
    source: "github",
    deliveryId,
    receivedAt: "t",
    payload: {
      event: "projects_v2_item",
      body: {
        action: "edited",
        organization: { login: "acme" },
        projects_v2_item: {
          node_id: "PVTI_a",
          project_node_id: "P_1",
          content_node_id: "I_a",
        },
      },
    },
  });

  const gated = async () => {
    const ctx = await setup();
    await ctx.boards.set("acme/1", settings({ ready: ["Icebox"] }));
    const integration = new GitHubIntegration(
      ctx.app,
      "s",
      (line) => ctx.logs.push(line),
      ctx.boards,
    );
    return { ...ctx, integration };
  };

  it("refuses a ready column the field doesn't have", async () => {
    const { boards } = await setup();
    await expect(
      boards.set("acme/1", settings({ ready: ["Freezer"] })),
    ).rejects.toThrow('no ready column "Freezer"');
  });

  it("starts on a card that is ready", async () => {
    const { integration, github } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeDefined();
    expect(github.rest).toEqual([]);
  });

  it("starts again when an issue is reopened with Kado still assigned", async () => {
    const { integration, github } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    const reopened = (assignees: Array<string>, deliveryId: string) => {
      const event = issueEvent("reopened", deliveryId);
      const body = event.payload.body as Record<string, unknown>;
      delete body.assignee;
      body.issue = {
        ...(body.issue as object),
        state: "open",
        assignees: assignees.map((login) => ({ login })),
      };
      return event;
    };
    expect(
      await integration.normalize(reopened(["dana"], "r1")),
    ).toBeUndefined();
    expect(
      await integration.normalize(reopened(["dana", "kado"], "r2")),
    ).toBeDefined();
    expect(github.rest).toEqual([]);
  });

  /** An issues event with other details, as GitHub sends it. */
  const issueWith = (
    action: string,
    deliveryId: string,
    extra: {
      label?: string;
      labels?: Array<string>;
      assignees?: Array<string>;
      body?: string;
      sender?: string;
    } = {},
  ) => {
    const event = issueEvent(action, deliveryId);
    const body = event.payload.body as Record<string, unknown>;
    delete body.assignee;
    if (extra.label) body.label = { name: extra.label };
    if (extra.sender) body.sender = { login: extra.sender };
    body.issue = {
      ...(body.issue as object),
      state: "open",
      ...(extra.body ? { body: extra.body } : {}),
      labels: (extra.labels ?? []).map((name) => ({ name })),
      assignees: (extra.assignees ?? []).map((login) => ({ login })),
    };
    return event;
  };

  it("starts when the kado label is added, and makes the label once", async () => {
    const { integration, github } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    expect(
      await integration.normalize(
        issueWith("labeled", "l1", { label: "bug", labels: ["bug"] }),
      ),
    ).toBeUndefined();
    expect(
      await integration.normalize(
        issueWith("labeled", "l2", { label: "Kado", labels: ["Kado"] }),
      ),
    ).toMatchObject({ title: "Fix it" });
    expect(github.created).toEqual([expect.objectContaining({ name: "kado" })]);
    await integration.normalize(
      issueWith("labeled", "l3", { label: "kado", labels: ["kado"] }),
    );
    expect(github.created).toHaveLength(1);
  });

  it("holds a labelled card that isn't ready, and drops the hold when the label comes off", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Fridge");
    expect(
      await integration.normalize(
        issueWith("labeled", "l1", { label: "kado", labels: ["kado"] }),
      ),
    ).toBeUndefined();
    expect(await coordinator.getHold("I_a")).toBeDefined();
    // Still assigned to Kado: the label coming off keeps the hold.
    await integration.normalize(
      issueWith("unlabeled", "l2", { label: "kado", assignees: ["kado"] }),
    );
    expect(await coordinator.getHold("I_a")).toBeDefined();
    await integration.normalize(
      issueWith("unlabeled", "l3", { label: "kado" }),
    );
    expect(await coordinator.getHold("I_a")).toBeUndefined();
    expect(JSON.stringify(github.rest.at(-1)?.body)).toContain(
      "no longer assigned or labelled",
    );
  });

  it("starts again when an issue is reopened with the label still on", async () => {
    const { integration, github } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    expect(
      await integration.normalize(issueWith("reopened", "r1")),
    ).toBeUndefined();
    expect(
      await integration.normalize(
        issueWith("reopened", "r2", { labels: ["kado"] }),
      ),
    ).toBeDefined();
  });

  it("ignores and logs a label added by a non-member", async () => {
    const { integration, github, logs, app } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    (app as unknown as { status: () => Promise<number> }).status = async () =>
      404;
    expect(
      await integration.normalize(
        issueWith("labeled", "l1", {
          label: "kado",
          labels: ["kado"],
          sender: "mallory",
        }),
      ),
    ).toBeUndefined();
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: "kado.github_ignored",
        reason: "sender is not a member",
        sender: "mallory",
      }),
    );
  });

  it("starts from a new issue that mentions Kado, unless the label or assignment starts it", async () => {
    const { integration, github } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    expect(
      await integration.normalize(
        issueWith("opened", "o1", { body: "no mention here" }),
      ),
    ).toBeUndefined();
    expect(
      await integration.normalize(
        issueWith("opened", "o2", { body: "@kado please fix the login" }),
      ),
    ).toMatchObject({ title: "Fix it" });
    // The label's own event starts this one.
    expect(
      await integration.normalize(
        issueWith("opened", "o3", {
          body: "@kado please fix the login",
          labels: ["kado"],
        }),
      ),
    ).toBeUndefined();
    expect(
      await integration.normalize(
        issueWith("opened", "o4", {
          body: "@kado please fix the login",
          assignees: ["kado"],
        }),
      ),
    ).toBeUndefined();
  });

  it("starts one task when both the label and the assignment ask", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Fridge");
    await integration.normalize(
      issueWith("labeled", "l1", { label: "kado", labels: ["kado"] }),
    );
    await integration.normalize(issueEvent("assigned", "a1"));
    expect(await coordinator.getHold("I_a")).toBeDefined();
    github.columns.set("PVTI_a", "Icebox");
    github.assignees = [];
    github.labels = ["kado"];
    // Held for the label too, so it starts once, not on either alone.
    expect(await integration.normalize(cardMoved("m1"))).toBeDefined();
    expect(await integration.normalize(cardMoved("m2"))).toBeUndefined();
  });

  it("waits for a new issue's card to land on the board before a mention starts it", async () => {
    const { integration, coordinator } = await gated();
    const opened = issueWith("opened", "o1", {
      body: "@kado please fix the login",
    });
    (opened.payload.body.issue as { node_id: string }).node_id = "I_new";
    expect(await integration.normalize(opened)).toBeUndefined();
    expect(await coordinator.getHold("I_new")).toMatchObject({
      reason: "settling",
    });
  });

  it("starts one task when the label and the assignment arrive together on a ready card", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Icebox");
    const [byLabel, byAssign] = await Promise.all([
      integration.normalize(
        issueWith("labeled", "l1", { label: "kado", labels: ["kado"] }),
      ),
      integration.normalize(issueEvent("assigned", "a1")),
    ]);
    expect(byLabel).toBeDefined();
    expect(byAssign).toBeDefined();
    const made = await Promise.all([
      coordinator.createTask(byLabel!),
      coordinator.createTask(byAssign!),
    ]);
    expect(made.filter((m) => !m.duplicate)).toHaveLength(1);
    expect(made[0].taskId).toBe(made[1].taskId);
  });

  it("holds a card that isn't ready, says so once, and starts when it moves", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Fridge");
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeUndefined();
    expect(
      await integration.normalize(issueEvent("assigned", "d2")),
    ).toBeUndefined();
    expect(github.rest.map((r) => r.method)).toEqual(["POST", "PATCH"]);
    expect(JSON.stringify(github.rest[0].body)).toContain(
      "This is in Fridge on acme/1. I'll start when it moves to Icebox.",
    );

    // Moving within not-ready columns changes nothing.
    expect(await integration.normalize(cardMoved("m1"))).toBeUndefined();

    github.columns.set("PVTI_a", "Icebox");
    const task = await integration.normalize(cardMoved("m2"));
    expect(task).toMatchObject({
      title: "Fix it",
      repository: "acme/app",
      source: { deliveryId: "m2" },
    });
    expect(await coordinator.getHold("I_a")).toBeUndefined();
    expect(JSON.stringify(github.rest.at(-1)?.body)).toContain("starting");
    // A second delivery of the move finds nothing left to release.
    expect(await integration.normalize(cardMoved("m3"))).toBeUndefined();
  });

  /** A member's comment on the issue that mentions Kado. */
  const mentioned = (deliveryId: string) => {
    const event = issueEvent("created", deliveryId);
    const payload = event.payload as unknown as {
      event: string;
      body: Record<string, unknown>;
    };
    payload.event = "issue_comment";
    delete payload.body.assignee;
    payload.body.issue = { ...(payload.body.issue as object), state: "open" };
    payload.body.comment = { id: 77, body: "@kado please change the label" };
    return event;
  };

  it("starts a mentioned card in a column that isn't ready, without moving it", async () => {
    const { integration, github, coordinator, calls } = await gated();
    for (const column of ["Testing", "Fridge"]) {
      github.columns.set("PVTI_a", column);
      expect(
        await integration.normalize(mentioned(`c-${column}`)),
      ).toBeDefined();
      expect(moves(calls)).toEqual([]);
      expect(await coordinator.getHold("I_a")).toBeUndefined();
      expect(JSON.stringify(github.rest)).not.toContain("I'll start when");
    }
  });

  it("drops an assignment's hold when a mention starts the run, so a later move starts nothing", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Fridge");
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeUndefined();
    expect(await coordinator.getHold("I_a")).toBeDefined();

    expect(await integration.normalize(mentioned("c1"))).toBeDefined();
    expect(await coordinator.getHold("I_a")).toBeUndefined();
    expect(JSON.stringify(github.rest.at(-1)?.body)).toContain("Starting now.");

    github.columns.set("PVTI_a", "Icebox");
    expect(await integration.normalize(cardMoved("m1"))).toBeUndefined();
  });

  it("waits for a just-assigned card to land on the board before starting", async () => {
    const { integration, github, coordinator } = await gated();
    // Assigned before it was added to the board: no card yet.
    const assigned = issueEvent("assigned", "d1");
    (assigned.payload.body.issue as { node_id: string }).node_id = "I_new";
    expect(await integration.normalize(assigned)).toBeUndefined();
    expect(await coordinator.getHold("I_new")).toMatchObject({
      reason: "settling",
    });
    expect(JSON.stringify(github.rest[0].body)).toContain(
      "This isn't on acme/1 yet. I'll start once it's in Icebox",
    );
  });

  it("drops the hold when Kado is unassigned, or no longer assigned by the time the card is ready", async () => {
    const { integration, github, coordinator } = await gated();
    github.columns.set("PVTI_a", "Fridge");
    await integration.normalize(issueEvent("assigned", "d1"));
    await integration.normalize(issueEvent("unassigned", "d2"));
    expect(await coordinator.getHold("I_a")).toBeUndefined();
    expect(JSON.stringify(github.rest.at(-1)?.body)).toContain(
      "no longer assigned",
    );

    await integration.normalize(issueEvent("assigned", "d3"));
    github.assignees = [];
    github.columns.set("PVTI_a", "Icebox");
    expect(await integration.normalize(cardMoved("m1"))).toBeUndefined();
    expect(await coordinator.getHold("I_a")).toBeUndefined();
  });

  /** Kado's own work on another acme issue, still going. */
  const work = (n: number, extra: Record<string, unknown> = {}) =>
    ({
      source: {
        kind: "github",
        deliveryId: `w${n}`,
        context: { owner: "acme", repo: "app", issueNumber: n, ...extra },
      },
      title: `Work ${n}`,
      instructions: "do it",
      repository: "acme/app",
      baseRef: "main",
    }) as CreateTaskInput;

  const withPool = async (slots: number) => {
    const ctx = await gated();
    await ctx.coordinator.putPool(
      "p",
      PoolSettings.parse({ mode: "on-demand", slots }),
    );
    await ctx.coordinator.assignOwner("acme", "p");
    const integration = new GitHubIntegration(
      ctx.app,
      "s",
      (line) => ctx.logs.push(line),
      ctx.boards,
      undefined,
      undefined,
      undefined,
      ctx.coordinator,
    );
    return { ...ctx, integration };
  };

  it("counts issue work running, queued or paused on a question, two cards for each worker", async () => {
    const { coordinator } = await withPool(2);
    await coordinator.createTask(work(1));
    const asking = await coordinator.createTask(work(2));
    await coordinator.setTaskWaiting(asking.taskId, {
      assignmentId: asking.assignmentId,
      question: "Which one?",
      hasSession: false,
    });
    // PR work and reviews have their own cards; another org isn't counted.
    await coordinator.createTask(work(3, { followUp: 1 }));
    await coordinator.createTask(work(4, { pullNumber: 9, review: 1 }));
    await coordinator.createTask(work(5, { owner: "other" }));
    expect(await coordinator.drinking("acme")).toEqual({ used: 2, limit: 4 });
    expect(await coordinator.drinking("nobody")).toBeUndefined();
  });

  it("frees a paused card's place when the board moves blocked cards out", async () => {
    const { coordinator, boards } = await withPool(2);
    await coordinator.createTask(work(1));
    // Paused on a question: its run ended and the task waits for a reply.
    const asking = await coordinator.createTask(work(2));
    await coordinator.requestCancel(asking.assignmentId);
    await coordinator.setTaskWaiting(asking.taskId, {
      assignmentId: asking.assignmentId,
      question: "Which one?",
      hasSession: false,
    });
    expect(await coordinator.movesBlockedCards("acme")).toBe(false);
    expect(await coordinator.drinking("acme")).toEqual({ used: 2, limit: 4 });

    await boards.set(
      "acme/1",
      settings({
        ready: ["Icebox"],
        columns: { working: "Doing", review: "Review", blocked: "Review" },
      }),
    );
    expect(await coordinator.movesBlockedCards("acme")).toBe(true);
    expect(await coordinator.movesBlockedCards("other")).toBe(false);
    // Only the card still being worked counts; the paused one is blocked.
    expect(await coordinator.drinking("acme")).toEqual({ used: 1, limit: 4 });
  });

  it("holds a ready card while the working column is full, and starts it once there's room", async () => {
    const { integration, github, coordinator } = await withPool(1);
    await coordinator.createTask(work(1));
    await coordinator.createTask(work(2));
    github.columns.set("PVTI_a", "Icebox");
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeUndefined();
    expect(await coordinator.getHold("I_a")).toMatchObject({ reason: "full" });
    expect(JSON.stringify(github.rest[0].body)).toContain(
      "Doing is full: I have 2 cards there, two for each of my workers.",
    );

    // A second worker makes room.
    await coordinator.putPool(
      "p",
      PoolSettings.parse({ mode: "on-demand", slots: 2 }),
    );
    expect(await integration.normalize(cardMoved("m1"))).toMatchObject({
      title: "Fix it",
    });
  });

  /** Like `gated`, with the coordinator the sweep reads tasks from. */
  const withCoordinator = async () => {
    const ctx = await gated();
    const integration = new GitHubIntegration(
      ctx.app,
      "s",
      (line) => ctx.logs.push(line),
      ctx.boards,
      undefined,
      undefined,
      undefined,
      ctx.coordinator,
    );
    return { ...ctx, integration };
  };

  /** An issue as the sweep's card lookup returns it. */
  const readyCard = (
    id: string,
    number: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    number,
    title: `Card ${number}`,
    body: "Details",
    url: `https://github.com/acme/app/issues/${number}`,
    state: "OPEN",
    author: { login: "kado-bot[bot]" },
    labels: { nodes: [] },
    assignees: { nodes: [{ login: "kado" }] },
    repository: {
      name: "app",
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
      owner: { login: "acme" },
    },
    ...extra,
  });

  /** Cards in the Icebox that the sweep reads, each with its item id. */
  const iced = async (
    ctx: Awaited<ReturnType<typeof gated>>,
    ...cards: Array<Record<string, unknown>>
  ) => {
    for (const card of cards) {
      const n = String(card.number);
      ctx.github.cards.set(String(card.id), card);
      ctx.github.columns.set(`PVTI_${n}`, "Icebox");
      await ctx.coordinator.putBoardItem(
        String(card.id),
        "acme/1",
        `PVTI_${n}`,
        "Icebox",
      );
    }
  };

  /** A task on a card's issue, as an assignment makes it. */
  const forCard = (n: number) =>
    ({
      source: {
        kind: "github",
        deliveryId: `c${n}`,
        context: {
          owner: "acme",
          repo: "app",
          issueNumber: n,
          conversation: `github:I_${n}`,
        },
      },
      title: `Run ${n}`,
      instructions: "do it",
      repository: "acme/app",
      baseRef: "main",
    }) as CreateTaskInput;

  it("queues an open card assigned to Kado in a ready column that nothing started, whoever filed it", async () => {
    const ctx = await withCoordinator();
    await iced(
      ctx,
      readyCard("I_1", 1),
      // Carrying the start label rather than assigned.
      readyCard("I_2", 2, {
        assignees: { nodes: [] },
        labels: { nodes: [{ name: "kado" }] },
      }),
    );
    const tasks = await ctx.integration.sweepReadyColumns();
    expect(tasks.map((t) => t.title).sort()).toEqual(["Card 1", "Card 2"]);
    expect(tasks[0].source.context).toMatchObject({
      owner: "acme",
      repo: "app",
      conversation: expect.stringMatching(/^github:I_/),
    });
  });

  it("skips closed cards, other people's, outside the ready columns, and ones stopped for help", async () => {
    const ctx = await withCoordinator();
    await iced(
      ctx,
      readyCard("I_1", 1, { state: "CLOSED" }),
      readyCard("I_2", 2, { assignees: { nodes: [{ login: "dana" }] } }),
      readyCard("I_3", 3, { labels: { nodes: [{ name: "kado:needs-help" }] } }),
      readyCard("I_4", 4),
    );
    await ctx.coordinator.putBoardItem("I_4", "acme/1", "PVTI_4", "Doing");
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("leaves a card with a run going, a wait, a stop or a hold", async () => {
    const ctx = await withCoordinator();
    await iced(
      ctx,
      readyCard("I_1", 1),
      readyCard("I_2", 2),
      readyCard("I_3", 3),
      readyCard("I_4", 4),
    );
    // 1 is running; 2 waits on another issue; 3 stopped for a person.
    await ctx.coordinator.createTask(forCard(1));
    const waiting = await ctx.coordinator.createTask(forCard(2));
    await ctx.coordinator.requestCancel(waiting.assignmentId);
    await ctx.coordinator.setTaskWaiting(waiting.taskId, {
      assignmentId: waiting.assignmentId,
      question: "Waiting on: #11",
      hasSession: false,
      on: ["acme/app#11"],
    });
    const stopped = await ctx.coordinator.createTask(forCard(3));
    await ctx.coordinator.requestCancel(stopped.assignmentId);
    await ctx.coordinator.setTaskWaiting(stopped.taskId, {
      assignmentId: stopped.assignmentId,
      question: "Which one?",
      hasSession: false,
    });
    // 4 is already held for its card.
    await ctx.coordinator.putHold({
      contentId: "I_4",
      task: forCard(4),
      trigger: "assigned",
      reason: "full",
      body: "held",
    });
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("queues a card moved back after its earlier run ended", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1));
    const first = await ctx.coordinator.createTask(forCard(1));
    await ctx.coordinator.requestCancel(first.assignmentId);
    // Cancelled and left in the Icebox: not started again every sweep.
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
    // Moved back in after the run ended.
    await new Promise((r) => setTimeout(r, 5));
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1", "Fridge");
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1", "Icebox");
    expect(await ctx.integration.sweepReadyColumns()).toHaveLength(1);
  });

  it("skips a cancelled card whose fields were edited without moving it", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1));
    const first = await ctx.coordinator.createTask(forCard(1));
    await ctx.coordinator.requestCancel(first.assignmentId);
    await new Promise((r) => setTimeout(r, 5));
    // An edit event with no column change, and one that repeats the column.
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1");
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1", "Icebox");
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("goes by the newest move across a card's boards", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1));
    // A second board with the same card, its record older than the run.
    const [one] = await ctx.coordinator.listBoards();
    await ctx.coordinator.putBoard("acme/2", one.settings, one.project);
    await ctx.coordinator.putBoardItem("I_1", "acme/2", "PVTI_1b", "Icebox");
    const first = await ctx.coordinator.createTask(forCard(1));
    await ctx.coordinator.requestCancel(first.assignmentId);
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
    await new Promise((r) => setTimeout(r, 5));
    // Moved back on the first board only; acme/2's record is still the older.
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1", "Fridge");
    await ctx.coordinator.putBoardItem("I_1", "acme/1", "PVTI_1", "Icebox");
    expect(await ctx.integration.sweepReadyColumns()).toHaveLength(1);
  });

  it("queues nothing for an organization at its monthly cap", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1));
    (
      ctx.coordinator as unknown as { budgetReached: () => unknown }
    ).budgetReached = async () => ({ capped: true });
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("hands back the task a start made between the sweep's check and its create", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1));
    const [swept] = await ctx.integration.sweepReadyColumns();
    // A start for the same card lands before the sweep's task is created.
    const first = await ctx.coordinator.createTask(forCard(1));
    const second = await ctx.coordinator.createTask(swept);
    expect(second.duplicate).toBe(true);
    expect(second.taskId).toBe(first.taskId);
  });

  it("skips a card with a QA run going or stopped on it", async () => {
    const ctx = await withCoordinator();
    await iced(ctx, readyCard("I_1", 1), readyCard("I_2", 2));
    const qa = (n: number) =>
      ({
        ...forCard(n),
        kind: "qa",
        source: {
          kind: "github",
          deliveryId: `qa${n}`,
          context: {
            owner: "acme",
            repo: "app",
            issueNumber: n,
            qaNodeId: `I_${n}`,
          },
        },
      }) as CreateTaskInput;
    await ctx.coordinator.createTask(qa(1));
    const stopped = await ctx.coordinator.createTask(qa(2));
    await ctx.coordinator.requestCancel(stopped.assignmentId);
    await ctx.coordinator.setTaskWaiting(stopped.taskId, {
      assignmentId: stopped.assignmentId,
      question: "Which login?",
      hasSession: false,
    });
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("runs a card for whoever assigned it, and skips one only a stranger filed", async () => {
    const ctx = await withCoordinator();
    const strangers = new Set(["mallory"]);
    (
      ctx.app as unknown as {
        status: (...a: Array<unknown>) => Promise<number>;
      }
    ).status = async (...args) =>
      strangers.has(String(args[2]).split("/").pop()!) ? 404 : 204;
    const assigned = (login: string) => ({
      timelineItems: {
        nodes: [
          {
            __typename: "AssignedEvent",
            actor: { login, __typename: "User" },
            assignee: { login: "kado" },
          },
        ],
      },
    });
    await iced(
      ctx,
      // Filed by an outsider, assigned by a member: the member's run.
      readyCard("I_1", 1, {
        author: { login: "mallory" },
        authorAssociation: "NONE",
        ...assigned("dana"),
      }),
      // Filed and assigned by an outsider: nobody to answer for it.
      readyCard("I_2", 2, {
        author: { login: "mallory" },
        authorAssociation: "NONE",
        ...assigned("mallory"),
      }),
      // Filed by an outsider, no human on record: skipped.
      readyCard("I_3", 3, { author: { login: "mallory" } }),
      // Assigned by Kado's own bot on its own issue: Kado's.
      readyCard("I_4", 4, assigned("kado-bot")),
    );
    const tasks = await ctx.integration.sweepReadyColumns();
    expect(
      tasks.map((t) => [t.title, t.source.context?.requestedBy]).sort(),
    ).toEqual([
      ["Card 1", "dana"],
      ["Card 4", "kado"],
    ]);
  });

  it("never queues past the working column's room", async () => {
    const ctx = await withPool(1);
    // One worker: two cards in all, and one is taken already.
    await ctx.coordinator.createTask(work(9));
    await iced(ctx, readyCard("I_1", 1), readyCard("I_2", 2));
    expect(await ctx.integration.sweepReadyColumns()).toHaveLength(1);
    await ctx.coordinator.createTask(work(10));
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("looks cards up in chunks under 100 to a call, for an organization with more", async () => {
    // A pool takes at most 20 slots, so room for 40 cards. The first 60 of
    // the 130 are closed, so the lookup goes on to a second call to fill it.
    const ctx = await withPool(20);
    const cards = Array.from({ length: 130 }, (_, i) =>
      readyCard(`I_${i + 1}`, i + 1, i < 60 ? { state: "CLOSED" } : {}),
    );
    await iced(ctx, ...cards);
    const before = ctx.calls.length;
    expect(await ctx.integration.sweepReadyColumns()).toHaveLength(40);
    const lookups = ctx.calls
      .slice(before)
      .filter((c) => c.query.includes("nodes(ids"))
      .map((c) => (c.variables.ids as Array<string>).length);
    expect(lookups.length).toBeGreaterThan(1);
    expect(Math.max(...lookups)).toBeLessThanOrEqual(100);
    // It stops looking once the room is full.
    expect(lookups.reduce((a, b) => a + b, 0)).toBeLessThan(130);
  });

  it("queues nothing when every pool slot is taken", async () => {
    const ctx = await withPool(1);
    await ctx.coordinator.createTask(work(9));
    await ctx.coordinator.createTask(work(10));
    await iced(ctx, readyCard("I_1", 1));
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("doesn't queue a second task for a card whose first is queued behind a full pool", async () => {
    const ctx = await withPool(1);
    await ctx.coordinator.createTask(work(9));
    await iced(ctx, readyCard("I_1", 1));
    const [swept] = await ctx.integration.sweepReadyColumns();
    expect(swept).toBeDefined();
    const queued = await ctx.coordinator.createTask(swept);
    expect(queued.duplicate).toBeFalsy();
    expect(await ctx.integration.sweepReadyColumns()).toEqual([]);
  });

  it("starts or holds by the board's rules, and falls back to the ready columns without an answer", async () => {
    const ctx = await setup();
    await ctx.boards.set(
      "acme/1",
      settings({
        ready: ["Icebox"],
        rules: "Dana's cards may start from any column.",
      }),
    );
    let answer: string | Error =
      '{"start": false, "reason": "no", "say": "I\'ll start once Dana says so."}';
    const seen: Array<string> = [];
    const model: ChatModel = {
      converse: async ({ messages }) => {
        seen.push(JSON.stringify(messages));
        if (answer instanceof Error) throw answer;
        return {
          message: { role: "assistant", content: [{ text: answer }] },
        } as never;
      },
    };
    const integration = new GitHubIntegration(
      ctx.app,
      "s",
      (line) => ctx.logs.push(line),
      ctx.boards,
      undefined,
      undefined,
      undefined,
      undefined,
      { router: async () => model, instructions: async () => "" },
    );
    ctx.github.columns.set("PVTI_a", "Fridge");
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeUndefined();
    expect(seen[0]).toContain("Dana's cards may start from any column.");
    expect(seen[0]).toContain("Card's column: Fridge");
    expect(await ctx.coordinator.getHold("I_a")).toMatchObject({
      reason: "rules",
    });
    expect(JSON.stringify(ctx.github.rest[0].body)).toContain(
      "I'll start once Dana says so.",
    );

    // The rules let it start outside the ready columns, reading the
    // labels the issue has now.
    ctx.github.labels = ["go"];
    answer = '{"start": true, "reason": "Dana asked"}';
    expect(await integration.normalize(cardMoved("m1"))).toMatchObject({
      title: "Fix it",
    });
    expect(seen.at(-1)).toContain("Labels: go");

    // No answer: the ready columns decide.
    answer = new Error("throttled");
    expect(
      await integration.normalize(issueEvent("assigned", "d2")),
    ).toBeUndefined();
    expect(await ctx.coordinator.getHold("I_a")).toMatchObject({
      reason: "column",
    });
  });

  it("reads a rules answer, or gives none to fall back on", async () => {
    const reply = (text: string): ChatModel => ({
      converse: async () =>
        ({ message: { role: "assistant", content: [{ text }] } }) as never,
    });
    const c = {
      event: "assigned" as const,
      issue: { ref: "acme/app#3", title: "Fix it", labels: [] },
      boards: [{ name: "acme/1", ready: ["Icebox"], rules: "x" }],
    };
    expect(
      await applyRules(reply('{"start": true, "reason": "ok"}'), c),
    ).toEqual({ start: true, reason: "ok" });
    expect(await applyRules(reply('{"start": false}'), c)).toMatchObject({
      start: false,
      say: "The board's rules say to wait, so I'm holding this.",
    });
    expect(await applyRules(reply("sure, go ahead"), c)).toBeUndefined();
    expect(await applyRules(undefined, c)).toBeUndefined();
  });

  it("holds when the board can't be read, and a later check releases it", async () => {
    const ctx = await setup();
    await ctx.boards.set("acme/1", settings({ ready: ["Icebox"] }));
    let now = "2026-10-27T15:00:00.000Z";
    const integration = new GitHubIntegration(
      ctx.app,
      "s",
      (line) => ctx.logs.push(line),
      ctx.boards,
      undefined,
      () => now,
    );
    ctx.github.failColumns = true;
    expect(
      await integration.normalize(issueEvent("assigned", "d1")),
    ).toBeUndefined();
    expect(ctx.logs).toMatchObject([{ msg: "kado.board_gate_unverified" }]);
    expect(JSON.stringify(ctx.github.rest[0].body)).toContain(
      "I can't read acme/1 to check this card's column",
    );
    expect(await ctx.coordinator.getHold("I_a")).toMatchObject({
      reason: "unverified",
      nextCheckAt: "2026-10-27T15:01:00.000Z",
    });

    // Not due yet, then due but still unreadable: it backs off.
    expect(await integration.recheckHolds()).toEqual([]);
    now = "2026-10-27T15:01:00.000Z";
    expect(await integration.recheckHolds()).toEqual([]);
    expect(await ctx.coordinator.getHold("I_a")).toMatchObject({
      checks: 1,
      nextCheckAt: "2026-10-27T15:03:00.000Z",
    });

    // Readable but not ready: the comment says so instead.
    ctx.github.failColumns = false;
    ctx.github.columns.set("PVTI_a", "Fridge");
    now = "2026-10-27T15:03:00.000Z";
    expect(await integration.recheckHolds()).toEqual([]);
    expect(JSON.stringify(ctx.github.rest.at(-1)?.body)).toContain(
      "This is in Fridge on acme/1",
    );

    ctx.github.columns.set("PVTI_a", "Icebox");
    now = "2026-10-27T15:20:00.000Z";
    const [task] = await integration.recheckHolds();
    expect(task).toMatchObject({
      title: "Fix it",
      source: { deliveryId: "hold:I_a:3" },
    });
    expect(await ctx.coordinator.getHold("I_a")).toBeUndefined();
  });
});

describe("branch names", () => {
  const vars = (title: string) => ({
    title,
    taskId: "tsk_0247c531d046a87b25c1",
    attemptId: "att_fdb863eb209424afd24f",
  });

  it("takes the type and subject from a conventional title", () => {
    expect(
      branchName(
        "{type}/{slug}-{id}",
        vars("fix(projen): rebuild products when the Gadgets pin moves"),
      ),
    ).toBe("fix/rebuild-products-when-the-gadgets-pin-fdb863");
    expect(conventionalType("feat!: drop v1")).toBe("feat");
  });

  it("maps the title's type to the repository's branch types", () => {
    const openhi = { fix: "fix", "*": "feat" };
    expect(branchType("chore", openhi)).toBe("feat");
    expect(branchType("docs", openhi)).toBe("feat");
    expect(branchType("fix", openhi)).toBe("fix");
    expect(branchType(undefined, openhi)).toBe("feat");
    expect(
      branchName("{type}/{slug}-{id}", vars("chore: tidy the readme"), openhi),
    ).toBe("feat/tidy-the-readme-fdb863");
  });

  it("falls back to kado for other titles and is the same every time", () => {
    const name = branchName("{type}/{slug}-{id}", vars("Add a glossary page"));
    expect(name).toBe("kado/add-a-glossary-page-fdb863");
    expect(branchName("{type}/{slug}-{id}", vars("Add a glossary page"))).toBe(
      name,
    );
    expect(branchName("bot/{task}/{attempt}", vars("x"))).toBe(
      "bot/tsk_0247c531d046a87b25c1/att_fdb863eb209424afd24f",
    );
  });
});

describe("repository conventions", () => {
  it("targets the repository's base branch and passes on its notes", async () => {
    const { boards, coordinator, app } = await setup();
    await coordinator.putRepository("acme/app", {
      base: "develop",
      branch: "{type}/{slug}-{id}",
      types: { fix: "fix", "*": "feat" },
      checks: { draft: ["build"], ready: [] },
      notes: "Use pnpm.",
    });
    const integration = new GitHubIntegration(app, "s", () => {}, boards);
    const task = await integration.normalize({
      source: "github",
      deliveryId: "d1",
      receivedAt: "t",
      payload: {
        event: "issues",
        body: {
          action: "assigned",
          installation: { id: 1 },
          repository: {
            id: 1,
            name: "app",
            full_name: "acme/app",
            default_branch: "main",
            owner: { login: "acme", type: "Organization" },
          },
          sender: { login: "dana" },
          assignee: { login: "kado" },
          issue: {
            number: 3,
            title: "Fix it",
            html_url: "https://github.com/acme/app/issues/3",
          },
        },
      },
    });
    expect(task?.baseRef).toBe("develop");
    expect(task?.source.context).toMatchObject({
      defaultBranch: "develop",
      branchTemplate: "{type}/{slug}-{id}",
      branchTypes: JSON.stringify({ fix: "fix", "*": "feat" }),
      checks: JSON.stringify({ ready: [], draft: ["build"] }),
    });
    expect(task?.instructions).toContain(
      "## Repository conventions\n\nUse pnpm.",
    );
  });

  it("asks for an approved plan first when the repository's settings match the card", async () => {
    const { boards, coordinator, app } = await setup();
    await coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      plans: { labels: ["security"] },
    });
    const integration = new GitHubIntegration(app, "s", () => {}, boards);
    const event = (id: string, labels: Array<{ name: string }>) => ({
      source: "github" as const,
      deliveryId: id,
      receivedAt: "t",
      payload: {
        event: "issues",
        body: {
          action: "assigned",
          installation: { id: 1 },
          repository: {
            id: 1,
            name: "app",
            full_name: "acme/app",
            default_branch: "main",
            owner: { login: "acme", type: "Organization" },
          },
          sender: { login: "dana" },
          assignee: { login: "kado" },
          issue: {
            number: 3,
            title: "Fix it",
            html_url: "https://github.com/acme/app/issues/3",
            labels,
          },
        },
      },
    });
    const stops = await integration.normalize(
      event("d1", [{ name: "Security" }]),
    );
    expect(stops?.instructions).toContain(PLAN_MARKER);
    expect(stops?.instructions).toContain("Plan for approval:");
    // Cards that don't match run as today.
    const runs = await integration.normalize(event("d2", [{ name: "docs" }]));
    expect(runs?.instructions).not.toContain(PLAN_MARKER);
  });

  it("has a Designer make options and wait for a pick when the ticket has no design", async () => {
    const { boards, coordinator, app } = await setup();
    await coordinator.putOrgRole(
      "acme",
      "designer",
      "---\ndescription: Designs and builds pages\nsize: medium\n---\nDesign.",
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
    );
    const event = (id: string, body: string, labels: Array<string>) => ({
      source: "github" as const,
      deliveryId: id,
      receivedAt: "t",
      payload: {
        event: "issues",
        body: {
          action: "assigned",
          installation: { id: 1 },
          repository: {
            id: 1,
            name: "app",
            full_name: "acme/app",
            default_branch: "main",
            owner: { login: "acme", type: "Organization" },
          },
          sender: { login: "dana" },
          assignee: { login: "kado" },
          issue: {
            number: 3,
            title: "New pricing page",
            body,
            html_url: "https://github.com/acme/app/issues/3",
            labels: labels.map((name) => ({ name })),
          },
        },
      },
    });
    const options = await integration.normalize(
      event("d1", "Make a pricing page.", ["role:designer"]),
    );
    expect(options?.instructions).toContain(PLAN_MARKER);
    expect(options?.instructions).toContain(DESIGN_MARKER);
    // A design on the ticket is built as it is, and so is any other role.
    const designed = await integration.normalize(
      event(
        "d2",
        "Build https://www.figma.com/design/BqceeCQCkDBFmgdJsuhsLM/Pricing?node-id=1-2",
        ["role:designer"],
      ),
    );
    expect(designed?.instructions).not.toContain(PLAN_MARKER);
    const engineer = await integration.normalize(
      event("d3", "Make a pricing page.", []),
    );
    expect(engineer?.instructions).not.toContain(DESIGN_MARKER);
  });

  it("asks for an approved plan when the board's rules say so", async () => {
    const reply = (plan: boolean): ChatModel => ({
      converse: async () =>
        ({
          message: {
            role: "assistant",
            content: [{ text: `{"start": true, "plan": ${plan}}` }],
          },
        }) as never,
    });
    const c = {
      event: "assigned" as const,
      issue: { ref: "acme/app#3", title: "Fix it", labels: ["infra"] },
      boards: [{ name: "acme/1", ready: [], rules: "infra needs a plan" }],
    };
    expect(await applyRules(reply(true), c)).toEqual({
      start: true,
      reason: "",
      plan: true,
    });
    expect(await applyRules(reply(false), c)).toEqual({
      start: true,
      reason: "",
    });
  });
});
