import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardSettings } from "@kado/protocol";
import type { JsonValue, TokenRates } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import { ChannelNote } from "../src/substrate/types/slack";
import {
  AssistantGitHub,
  asObject,
  CoordinatorTurns,
  runTurn,
  TURN_LIMITS,
  turnHereLines,
  assistantTools,
  namedModel,
  OpenAIChatModel,
  route,
  CliChat,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  Proposals,
  Refused,
  sprintsOn,
  startDynamoDbLocal,
  systemPrompt,
  trim,
  withoutKado,
  orgOfOne,
  GitHubApp,
  GitHubFollowUps,
  QaStarter,
  GitHubBoards,
  RepositoryAccess,
} from "../src";
import type {
  AssistantContext,
  ChatMessage,
  ChatModel,
  DynamoDbLocal,
  CreateTaskInput,
  FoundImage,
} from "../src";

let dynamo: DynamoDbLocal;
/** The provider's published rates for the models the specs use, per million tokens. */
const RATES: Record<string, TokenRates> = {
  "us.anthropic.claude-sonnet-5-5": {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  },
  "us.anthropic.claude-haiku-5-5": {
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 1.25,
  },
};

let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const readIssue = (repository: string, path: string) => {
  // Issues have ids for sub-issue links; #7's parent is #5.
  const issue = /^\/issues\/(\d+)$/.exec(path);
  if (issue) {
    return { id: 1000 + Number(issue[1]) };
  }
  if (path === "/issues/7/parent") {
    return {
      number: 5,
      repository_url: `https://api.github.com/repos/${repository}`,
    };
  }
  if (path.startsWith("/milestones?")) {
    return [
      { number: 3, title: "Beta" },
      { number: 4, title: "Launch" },
    ];
  }
  return undefined;
};

const pullBranch = (repository: string, path: string) => {
  // PR #40 merged into main, from a branch of its own; #41 is open,
  // from the default branch itself.
  if (/\/pulls\/4[01]$/.test(path)) {
    return {
      state: path.endsWith("40") ? "closed" : "open",
      merged: path.endsWith("40"),
      merge_commit_sha: "m40",
      head: {
        sha: "h40",
        ref: path.endsWith("40") ? "kado/fix" : "main",
        repo: { full_name: repository },
      },
      base: { ref: "main" },
      html_url: `https://github.com/${repository}${path}`,
    };
  }
  return undefined;
};

const readPull = (repository: string, path: string) => {
  // #7 is an issue, so GitHub has no PR by that number.
  if (path === "/pulls/7") {
    throw new Error("404");
  }
  // PR #50 is an open draft into main.
  if (path === "/pulls/50") {
    return {
      state: "open",
      draft: true,
      node_id: "PR_50",
      head: { sha: "h50", ref: "kado/x", repo: null },
      base: { ref: "main" },
      html_url: `https://github.com/${repository}/pull/50`,
    };
  }
  if (path.startsWith("/pulls?state=open&base=")) {
    return [];
  }
  return pullBranch(repository, path) ?? pullStatus(repository, path);
};

const pullStatus = (repository: string, path: string) => {
  // PR #30 is ready to merge; #31 waits on a required review.
  if (/\/pulls\/3[01]$/.test(path)) {
    return {
      state: "open",
      mergeable_state: path.endsWith("30") ? "clean" : "blocked",
      head: { sha: "abc" },
      base: { ref: "main" },
      html_url: `https://github.com/${repository}${path}`,
    };
  }
  // PR #21 is the team's own branch; #22 comes from a fork.
  if (/\/pulls\/2[12]$/.test(path)) {
    return {
      state: "open",
      head: {
        ref: "develop",
        repo: {
          full_name: path.endsWith("21") ? repository : "fork/app",
        },
      },
    };
  }
  return undefined;
};

const ciResponse = (path: string) => {
  if (path.startsWith("/actions/runs?head_sha=")) {
    return {
      workflow_runs: [
        { id: 9, name: "ci", conclusion: "failure" },
        { id: 8, name: "lint", conclusion: "success" },
      ],
    };
  }
  if (path.startsWith("/commits/abc/check-runs")) {
    return {
      check_runs: [
        {
          id: 501,
          name: "test",
          conclusion: "failure",
          html_url: "https://ci/501",
          app: { slug: "github-actions" },
        },
        { id: 502, name: "lint", conclusion: "success" },
      ],
    };
  }
  if (path === "/commits/abc/status") {
    return {
      statuses: [
        {
          context: "AWS Amplify",
          state: "failure",
          description: "Build failed",
          target_url: "https://amplify",
        },
      ],
    };
  }
  return undefined;
};

const deploymentResponse = (path: string) => {
  if (path.startsWith("/deployments?")) {
    return [
      { id: 2, sha: "d2", environment: "production", created_at: "t2" },
      { id: 1, sha: "d1", environment: "production", created_at: "t1" },
    ];
  }
  if (path.startsWith("/deployments/2/statuses")) {
    return [{ state: "success", environment_url: "https://app.example" }];
  }
  if (path === "/compare/m40...d2") {
    return { status: "ahead" };
  }
  return undefined;
};

const releaseResponse = (method: string, path: string, repository: string) => {
  if (path === "/releases/latest") {
    return { tag_name: "v1.2.3" };
  }
  if (path === "/releases/generate-notes") {
    return { name: "v1.2.4", body: "## What's Changed" };
  }
  if (method === "POST" && path === "/releases") {
    return { html_url: "https://github.com/acme/app/releases/v1.2.4" };
  }
  return { html_url: `https://github.com/${repository}${path}` };
};

const githubResponse = (repository: string, method: string, path: string) => {
  if (method === "GET") {
    const read = readIssue(repository, path) ?? readPull(repository, path);
    if (read) {
      return read;
    }
  }
  return serviceResponse(repository, method, path);
};

const serviceResponse = (repository: string, method: string, path: string) => {
  if (method === "PUT" && path.endsWith("/merge")) {
    return { sha: "m1" };
  }
  return (
    ciResponse(path) ??
    deploymentResponse(path) ??
    releaseResponse(method, path, repository)
  );
};

const defaultRepositorySettings = {
  default_branch: "main",
  allow_merge_commit: false,
  allow_squash_merge: true,
  unrelated_setting: "preserved",
};

const assistantFixture = async (kadoLogin = "kado-bot") => {
  const tableName = `kado-assistant-${++tableCount}`;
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
    rates: async (model) => RATES[model],
  });
  const app = new GitHubApp({
    appId: "1",
    appSlug: "assistant",
    accountLogin: kadoLogin,
    privateKey: "unused",
    webhookSecret: "unused",
  });

  const access = new RepositoryAccess(app);
  const boards = new GitHubBoards(app, coordinator);
  const github = new AssistantGitHub(
    app,
    coordinator,
    boards,
    access,
    () => "2026-10-27",
  );
  return { app, access, boards, coordinator, github };
};

const setup = async (
  options: Pick<
    Parameters<typeof assistantTools>[0],
    "startIssue" | "threadImages"
  > & {
    qa?: Pick<QaStarter, "task">;
    followUps?: Pick<GitHubFollowUps, "onFeedback">;
    kadoLogin?: string;
    repositorySettings?: JsonValue;
  } = {},
) => {
  const {
    kadoLogin,
    repositorySettings = defaultRepositorySettings,
    qa,
    followUps,
    ...extra
  } = options;
  const { app, boards, coordinator, github } =
    await assistantFixture(kadoLogin);
  const done: Array<string> = [];
  const boardsSet: Array<string> = [];
  const settingsSet: Array<BoardSettings> = [];
  Object.assign(boards, {
    set: async (board: string, settings: BoardSettings) => {
      boardsSet.push(board);
      settingsSet.push(settings);
      return { indexed: 3 };
    },
  });
  // GitHub as the assistant sees it, faked one level up from the App.
  Object.assign(github, {
    listBoards: async (org: string) => [
      { board: `${org}/1`, title: "Acme board", url: "", followed: false },
      { board: `${org}/2`, title: "Design", url: "", followed: false },
    ],
    visibleOwner: (owners: ReadonlyArray<string>, owner: string) => {
      if (!owners.includes(owner.toLowerCase())) {
        throw new Refused(
          `${owner} isn't one of this workspace's organizations`,
        );
      }
    },
    canRead: async () => true,
    requireRole: async (
      repository: string,
      login: string | undefined,
      need: string,
    ) => {
      if (login !== "alice") {
        throw new Refused(
          `${login ?? "this person"} needs ${need} access to ${repository} for that`,
        );
      }
    },
    // "alice" is someone's own account: no boards there.
    requireOrgBoards: async (owner: string) => {
      if (owner === "alice") {
        throw new Refused(
          "alice is a personal account, and GitHub apps can't reach project boards on personal accounts",
        );
      }
    },
    requireOrgOwner: async (org: string, login: string | undefined) => {
      if (login !== "alice") {
        throw new Refused(
          `only an owner of ${org} can change its boards' settings`,
        );
      }
    },
    project: async () => ({
      id: "P1",
      title: "Acme board",
      url: "https://github.com/orgs/acme/projects/1",
      selects: [
        {
          id: "F1",
          name: "Status",
          options: [
            { id: "o1", name: "Todo" },
            { id: "o2", name: "Doing" },
            { id: "o3", name: "Review" },
          ],
        },
      ],
      iterations: [
        {
          id: "S1",
          name: "Sprint",
          iterations: [
            {
              id: "i1",
              title: "Sprint 9",
              startDate: "2026-10-19",
              duration: 14,
            },
            {
              id: "i2",
              title: "Sprint 10",
              startDate: "2026-11-02",
              duration: 14,
            },
          ],
          completed: [],
        },
      ],
      others: [],
    }),
    createIssue: async (args: { repository: string; title: string }) => {
      done.push(`create ${args.repository} ${args.title}`);
      return {
        number: 42,
        node_id: "I_42",
        html_url: "https://github.com/acme/app/issues/42",
      };
    },
    openDuplicate: async (_repository: string, about: { title: string }) =>
      about.title.includes("worker lock")
        ? {
            ref: "acme/app#30",
            url: "https://github.com/acme/app/issues/30",
            title: "worker lock spec fails",
          }
        : undefined,
    coveringPull: async (_o: string, _r: string, number: number) =>
      number === 9
        ? {
            ref: "acme/app#60",
            url: "https://github.com/acme/app/pull/60",
            title: "Fix login",
          }
        : undefined,
    issue: async (ref: string) => {
      // #8 is a card GitHub won't show; #9 is one an open PR already covers.
      const number = ref === "acme/app#9" ? 9 : 7;
      if (ref !== "acme/app#7" && ref !== "acme/app#9") {
        throw new Error("not found");
      }
      return {
        owner: "acme",
        repo: "app",
        number,
        node_id: `I_${number}`,
        state: "open",
        title: "Fix the login page",
        html_url: `https://github.com/acme/app/issues/${number}`,
      };
    },
    installationFor: async () => 1,
    images: async () => [],
    ownerGraphql: async (
      owner: string,
      query: string,
      variables: { id: string },
    ) => {
      const mutation = /(\w+)\(input/.exec(query)?.[1];
      done.push(`graphql ${owner} ${mutation} ${variables.id}`);
      return {};
    },
    issueText: async (_o: string, _r: string, path: string) =>
      path.endsWith("/jobs/501/logs")
        ? "2026-10-30T00:00:00.000Z Running tests\n2026-10-30T00:00:01.000Z Error: expected 2 to be 3"
        : "",
    issueRequest: async (
      ...[owner, repo, method, path, body]: Parameters<
        AssistantGitHub["issueRequest"]
      >
    ) => {
      done.push(
        `${method} ${owner}/${repo}${path} ${JSON.stringify(body ?? null)}`,
      );
      if (method === "GET" && path === "") {
        return repositorySettings;
      }
      return githubResponse(`${owner}/${repo}`, method, path);
    },
    boardQuery: async () => async () => ({}),
    addToBoard: async () => {
      done.push("add");
      return "ITEM";
    },
    setColumn: async (
      ...[, , , , column]: Parameters<AssistantGitHub["setColumn"]>
    ) => {
      done.push(`column ${column}`);
    },
    setSprint: async (
      ...[, , , , sprint]: Parameters<AssistantGitHub["setSprint"]>
    ) => {
      done.push(`sprint ${sprint}`);
      return "Sprint 9";
    },
  });
  const proposals = new Proposals(coordinator, github, boards);
  const posted: Array<{ text: string; blocks?: ReadonlyArray<unknown> }> = [];
  const context = (
    login?: string,
    surface?: AssistantContext["surface"],
  ): AssistantContext => ({
    ...(surface && { surface }),
    team: "T1",
    channel: "C1",
    threadTs: "100.1",
    user: "U1",
    userName: "alice",
    login,
    owners: ["acme"],
    workspaceName: "OpenHI",
    post: async (text, blocks) => void posted.push({ text, blocks }),
  });
  const tools = assistantTools({
    github,
    proposals,
    coordinator,
    ...extra,
    qa: qa && Object.assign(new QaStarter(app, coordinator), qa),
    followUps: followUps
      ? Object.assign(new GitHubFollowUps(app, coordinator), followUps)
      : undefined,
  });
  /** Run a tool the way an agent's `kado-assistant` call does. */
  const use = async (
    name: string,
    input: Record<string, unknown>,
    ...[login = "alice", surface]: Parameters<typeof context>
  ) => {
    const tool = tools.find((t) => t.spec.name === name)!;
    try {
      return await tool.run(input, context(login, surface));
    } catch (error) {
      if (error instanceof Refused) {
        return { refused: error.message };
      }
      throw error;
    }
  };
  const button = (n = -1) => {
    const actions = asObject(posted.at(n)!.blocks![1]);
    const action = z
      .array(z.record(z.string(), z.unknown()))
      .parse(actions.elements)
      .find((e) => e.action_id === "kado_do");
    return z.string().parse(action?.value);
  };
  return {
    coordinator,
    github,
    proposals,
    posted,
    context,
    tools,
    use,
    button,
    done,
    boardsSet,
    settingsSet,
  };
};

describe("the assistant's tools", () => {
  it("let a check-in read the workspace's repositories, but not a person without access", async () => {
    const s = await setup();
    Object.assign(s.github, {
      canRead: async () => false,
      readFile: async (_repository: string, path: string) =>
        path === "CODEOWNERS" ? "* @drake" : undefined,
    });
    const read = s.tools.find((t) => t.spec.name === "read_file")!;
    const base = s.context();
    const input = { repository: "acme/web", path: "CODEOWNERS" };
    expect(await read.run(input, { ...base, checkin: "acme/1" })).toEqual({
      text: "* @drake",
    });
    expect(
      await read.run(
        { repository: "acme/web", path: ".github/CODEOWNERS" },
        { ...base, checkin: "acme/1" },
      ),
    ).toEqual({
      found: false,
      note: "acme/web has no .github/CODEOWNERS on its default branch",
    });
    await expect(read.run(input, { ...base, login: "sam" })).rejects.toThrow(
      "alice can't see acme/web",
    );
  });

  it("read the board, propose settings, and only Do it applies them", async () => {
    const s = await setup();
    const fields = asObject(await s.use("board_fields", { board: "acme/1" }));
    const [column] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(fields.columns);
    expect(z.array(z.string()).parse(column.options)).toContain("Doing");
    await s.use("propose_board_settings", {
      board: "acme/1",
      settings: {
        columns: { queued: "Todo", working: "Doing", review: "Review" },
        ready: ["Todo"],
        issues: { sprint: "current" },
      },
    });
    expect(s.posted.at(-1)!.text).toContain("*Follow Acme board*");
    expect(s.posted.at(-1)!.text).toContain("working → Doing");
    expect(s.boardsSet).toEqual([]);

    const id = s.button();
    expect(
      (
        await s.proposals.apply(id, {
          team: "T1",
          login: "kay",
          owners: ["acme"],
        })
      )?.result,
    ).toContain("Not done: only an owner of acme");
    expect(s.boardsSet).toEqual([]);
    const done = await s.proposals.apply(id, {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(done?.result).toBe("Following Acme board (3 card(s) read).");
    expect(s.boardsSet).toEqual(["acme/1"]);
    expect(
      await s.proposals.apply(id, {
        team: "T1",
        login: "alice",
        owners: ["acme"],
      }),
    ).toBeUndefined();
  });

  it("find boards by the names people use", async () => {
    const s = await setup();
    await s.coordinator.putBoard("acme/1", BoardSettings.parse({}), {
      projectId: "P",
      fieldId: "F",
      options: {},
    });
    await s.use("propose_checkin_here", { board: "the acme board" });
    expect(s.posted.at(-1)!.text).toContain(
      "*Check in on Acme board in this channel*",
    );
    expect(await s.use("propose_checkin_here", { board: "Roadmap" })).toEqual({
      refused:
        'there\'s no board called "Roadmap" in acme; the boards are "Acme board", "Design"',
    });
    expect(
      await s.use("propose_checkin_here", { board: "other/1" }),
    ).toMatchObject({ refused: expect.stringContaining("other") });
  });

  it("turn on check-ins for a followed board in this channel, and set working hours", async () => {
    const s = await setup();
    expect(
      await s.use("propose_checkin_here", { board: "acme/1" }),
    ).toMatchObject({
      refused: "Kado doesn't follow Acme board yet; follow it first",
    });
    await s.coordinator.putBoard("acme/1", BoardSettings.parse({}), {
      projectId: "P",
      fieldId: "F",
      options: {},
    });
    await s.use("propose_checkin_here", { board: "acme/1" });
    expect(s.posted.at(-1)!.text).toContain(
      "*Check in on Acme board in this channel*",
    );
    const done = await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(done?.result).toBe(
      "I'll check in on Acme board here during working hours.",
    );
    const [record] = await s.coordinator.listBoards();
    expect(record.settings.checkin).toEqual({
      team: "T1",
      channel: s.context().channel,
      enabled: true,
    });

    expect(
      await s.use("propose_org_settings", {
        org: "acme",
        settings: { timeZone: "Mars/Olympus" },
      }),
    ).toMatchObject({ refused: expect.stringContaining("IANA time zone") });
    await s.use("propose_org_settings", {
      org: "acme",
      settings: { timeZone: "America/Los_Angeles", start: "08:00" },
    });
    await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(await s.coordinator.getOrgSettings("acme")).toMatchObject({
      timeZone: "America/Los_Angeles",
      start: "08:00",
      end: "17:00",
    });
  });

  it("propose an organization's roles and models, set only by an owner, and list them", async () => {
    const s = await setup();
    const designer =
      "---\ndescription: Pages from Figma\nsize: medium\nneeds: figma\n---\nMatch the mocks.";
    expect(
      await s.use("propose_role_settings", {
        org: "acme",
        name: "designer",
        text: "---\nsize: medium\n---",
      }),
    ).toMatchObject({ refused: expect.stringContaining('"description"') });
    expect(
      await s.use("propose_role_settings", {
        org: "globex",
        name: "designer",
        text: designer,
      }),
    ).toMatchObject({ refused: expect.stringContaining("globex") });
    expect(
      await s.use(
        "propose_role_settings",
        { org: "acme", name: "designer", text: designer },
        "sam",
      ),
    ).toMatchObject({ refused: expect.stringContaining("only an owner") });

    await s.use("propose_role_settings", {
      org: "acme",
      name: "designer",
      text: designer,
    });
    expect(s.posted.at(-1)!.text).toContain("*Set acme's Designer role*");
    // Pressed by someone who isn't an owner: not done, and still there.
    expect(
      (
        await s.proposals.apply(s.button(), {
          team: "T1",
          login: "sam",
          owners: ["acme"],
        })
      )?.result,
    ).toContain("Not done");
    expect(
      (
        await s.proposals.apply(s.button(), {
          team: "T1",
          login: "alice",
          owners: ["acme"],
        })
      )?.result,
    ).toBe("acme's Designer role is set.");
    expect(await s.coordinator.getOrgRole("acme", "designer")).toMatchObject({
      text: designer,
      updatedBy: "alice",
    });

    await s.use("propose_org_models", {
      org: "acme",
      text: "models:\n  - name: qwen\n    size: small\n    cost: free\n    agent: local\nsettings:\n  defaults: { small: qwen }",
    });
    expect(s.posted.at(-1)!.text).toContain("• qwen: small, free, on local");
    await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    const listed = asObject(await s.use("list_roles", { org: "acme" }));
    const roles = z
      .array(z.record(z.string(), z.unknown()))
      .parse(listed.roles);
    expect(roles.find((r) => r.name === "designer")?.source).toBe("org");
    expect(
      z
        .array(z.unknown())
        .parse(listed.models)
        .map((m) => asObject(m).name),
    ).toEqual(["qwen", "ergo"]);
    expect(listed.modelsSet).toBe(true);

    await s.use("propose_role_settings", {
      org: "acme",
      name: "designer",
      remove: true,
    });
    await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(await s.coordinator.getOrgRole("acme", "designer")).toBeUndefined();
  });

  it("keep a repository's related repositories when a settings proposal leaves them out", async () => {
    const s = await setup();
    await s.coordinator.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      related: [{ repository: "acme/core", note: "shared code" }],
    });
    await s.use("propose_repository_settings", {
      repository: "acme/app",
      settings: { base: "develop", branch: "{type}/{slug}-{id}" },
    });
    expect(s.posted.at(-1)!.text).not.toContain("Related repositories");
    await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(
      (await s.coordinator.getRepository("acme/app"))?.settings,
    ).toMatchObject({
      base: "develop",
      related: [{ repository: "acme/core", note: "shared code" }],
    });
  });

  it("open an issue on the board in the right column and sprint", async () => {
    const s = await setup();
    await s.use("propose_issue", {
      repository: "acme/app",
      title: "Fix login",
      body: "It breaks.",
      labels: ["bug"],
      type: "Bug",
      board: "acme/1",
      column: "Todo",
      sprint: "current",
    });
    expect(s.posted.at(-1)!.text).toContain(
      "*Open an issue in acme/app:* Fix login",
    );
    const done = await s.proposals.apply(s.button(), {
      team: "T1",
      login: "alice",
      owners: ["acme"],
    });
    expect(done?.result).toBe(
      "Opened <https://github.com/acme/app/issues/42|acme/app#42> (Todo, Sprint 9).",
    );
    expect(s.done).toEqual([
      "create acme/app Fix login",
      "add",
      "column Todo",
      "sprint current",
    ]);
  });

  it("refuse what the person or workspace can't do, and never post it", async () => {
    const s = await setup();
    expect(
      await s.use(
        "propose_channel_default",
        { repository: "other/app" },
        "kay",
      ),
    ).toEqual({
      refused: "other isn't one of this workspace's organizations",
    });
    expect(
      await s.use("propose_channel_default", { repository: "acme/app" }, "kay"),
    ).toEqual({
      refused: "kay needs write access to acme/app for that",
    });
    expect(s.posted).toEqual([]);
  });
});

describe("what Kado remembers", () => {
  it("saves channel notes, puts them in later turns' instructions, and forgets on request", async () => {
    const s = await setup();
    const saved = ChannelNote.parse(
      asObject(
        await s.use("remember", {
          text: "GFV1 is tailspin/gadgets; GFV2 is gizmo/gizmos.",
        }),
      ).saved,
    );
    expect(saved.by).toBe("alice");
    const prompt = await systemPrompt(s.coordinator)(s.context());
    expect(prompt).toContain(
      `- ${saved.id}: GFV1 is tailspin/gadgets; GFV2 is gizmo/gizmos. (alice)`,
    );
    expect(prompt).toContain(
      "Never say you saved, changed, remembered or did something unless a tool did it",
    );
    expect(prompt).toContain("Don't add labels, groupings or meanings");

    expect(await s.use("remember", { text: "  " })).toEqual({
      refused: "empty note",
    });
    expect(await s.use("forget", { id: "cn_nothere" })).toMatchObject({
      forgotten: false,
    });
    expect(await s.use("forget", { id: saved.id })).toEqual({
      forgotten: saved.id,
    });
    expect(await systemPrompt(s.coordinator)(s.context())).not.toContain(
      "GFV1",
    );
  });
});

describe("proposed card changes", () => {
  it("name each card by its title, not just its number", async () => {
    const s = await setup();
    await s.use("propose_card_changes", {
      board: "acme/1",
      changes: [
        { issue: "acme/app#7", column: "Review", close: true },
        { issue: "acme/app#8", column: "Todo" },
      ],
    });
    const text = s.posted.at(-1)!.text;
    expect(text).toContain(
      "• <https://github.com/acme/app/issues/7|acme/app#7> Fix the login page: move to Review; close the issue;",
    );
    // A card GitHub won't show keeps its reference.
    expect(text).toContain("• acme/app#8: move to Todo;");
  });
});

describe("doing what someone asks", () => {
  it("comments, labels and assigns for a signed-in person with write access", async () => {
    const s = await setup();
    expect(
      await s.use("comment", { item: "acme/app#7", body: "On it." }),
    ).toMatchObject({ commented: "acme/app#7" });
    await s.use("update_issue", {
      item: "acme/app#7",
      add_labels: ["bug"],
      remove_labels: ["triage"],
      add_assignees: ["kay"],
    });
    expect(s.done).toEqual([
      'POST acme/app/issues/7/comments {"body":"On it."}',
      'POST acme/app/issues/7/labels {"labels":["bug"]}',
      "DELETE acme/app/issues/7/labels/triage null",
      'POST acme/app/issues/7/assignees {"assignees":["kay"]}',
    ]);
    // Someone without write access, or nobody signed in, is refused.
    expect(
      await s.use("comment", { item: "acme/app#7", body: "x" }, "kay"),
    ).toEqual({ refused: "kay needs write access to acme/app for that" });
    expect(await s.use("comment", { item: "other/app#7", body: "x" })).toEqual({
      refused: "other isn't one of this workspace's organizations",
    });
  });

  it("opens a linked issue straight away, and never closes one", async () => {
    const s = await setup();
    const opened = asObject(
      await s.use("create_issue", {
        repository: "acme/app",
        title: "Fix the Gadgets side",
        body: "The core half of #7.",
        assignees: ["kay"],
        related: ["acme/app#7"],
      }),
    );
    expect(z.string().parse(opened.done)).toContain("acme/app#42");
    expect(s.done).toContain("create acme/app Fix the Gadgets side");
    expect(s.done).toContain(
      'POST acme/app/issues/7/comments {"body":"Follow-up opened in acme/app#42."}',
    );
    expect(s.posted).toEqual([]);
    expect(
      await s.use("move_card", {
        board: "Acme board",
        item: "acme/app#7",
        column: "Review",
      }),
    ).toMatchObject({ done: "Changed 1 card(s)." });
  });

  it("starts an issue it opens for itself from the terminal, unless told not to", async () => {
    const started: Array<unknown> = [];
    let held = false;
    const s = await setup({
      startIssue: async (args) => {
        started.push(args);
        return held ? { held: true } : { taskId: "tsk_1" };
      },
    });
    const issue = {
      repository: "acme/app",
      title: "Fix the Gadgets side",
      body: "The core half of #7.",
      assignees: ["kado-bot"],
    };
    expect(await s.use("create_issue", issue, "alice", "cli")).toMatchObject({
      started: expect.stringContaining("on it"),
    });
    expect(started).toEqual([
      { repository: "acme/app", number: 42, requestedBy: "alice" },
    ]);

    // Not ready yet: held, and it says so.
    held = true;
    expect(await s.use("create_issue", issue, "alice", "cli")).toMatchObject({
      started: expect.stringContaining("Not ready"),
    });
    expect(started).toHaveLength(2);

    // "Don't start", not assigned to Kado, or from Slack: left alone.
    await s.use("create_issue", { ...issue, start: false }, "alice", "cli");
    await s.use(
      "create_issue",
      { ...issue, assignees: ["kay"] },
      "alice",
      "cli",
    );
    await s.use("create_issue", issue);
    expect(started).toHaveLength(2);

    // Nobody signed in: refused before anything is opened or started.
    expect(await s.use("create_issue", issue, "", "cli")).toMatchObject({
      refused: expect.stringContaining("signed-in"),
    });
    expect(started).toHaveLength(2);
  });

  it("matches Kado's login however it is written, from the real terminal context", async () => {
    const started: Array<unknown> = [];
    const s = await setup({
      kadoLogin: "ohi-kado[bot]",
      startIssue: async (args) => {
        started.push(args);
        return { taskId: "tsk_1" };
      },
    });
    const tool = s.tools.find((t) => t.spec.name === "create_issue")!;
    // The context `kado chat` builds, not one written by hand.
    const chat = new CliChat({
      chats: s.coordinator,
      orgs: {
        list: async () => [],
        resolve: async (ref: string) => ({
          ...orgOfOne(ref),
          seeded: true,
          githubOrgs: ["acme"],
        }),
      },
      role: async () => "member",
      answer: async ({ context }) => {
        await tool.run(
          {
            repository: "acme/app",
            title: "Self-filed",
            body: "x",
            assignees: ["@Ohi-Kado"],
          },
          context,
        );
        return { kind: "answered", text: "ok" };
      },
      proposals: s.proposals,
    });
    await chat.chat("alice", { org: "acme", message: "file it" });
    expect(started).toEqual([
      { repository: "acme/app", number: 42, requestedBy: "alice" },
    ]);
  });

  it("never puts a new card on a board without a column", async () => {
    const s = await setup();
    // Nobody named a column and Kado isn't taking it: ask, open nothing.
    expect(
      await s.use("create_issue", {
        repository: "acme/app",
        title: "Fix the Gadgets side",
        body: "The core half of #7.",
        board: "acme/1",
      }),
    ).toEqual({
      refused:
        "Say which column of acme/1 the card goes in: Todo, Doing, Review. Nothing was opened.",
    });
    expect(s.done.some((d) => d.startsWith("create "))).toBe(false);

    // Assigned to Kado: the board's start column.
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({ ready: ["Todo"] }),
      { projectId: "P1", title: "Acme board", fieldId: "F1", options: {} },
    );
    await s.use("create_issue", {
      repository: "acme/app",
      title: "Fix the Gadgets side",
      body: "The core half of #7.",
      board: "acme/1",
      assignees: ["kado-bot"],
    });
    expect(s.done).toContain("column Todo");

    // A column asked for wins.
    await s.use("create_issue", {
      repository: "acme/app",
      title: "Fix the Gadgets side again",
      body: "The other half of #7.",
      board: "acme/1",
      column: "Review",
      assignees: ["kado-bot"],
    });
    expect(s.done).toContain("column Review");
  });

  it("comments on an open issue for the same problem instead of filing another", async () => {
    const s = await setup();
    const opened = asObject(
      await s.use("create_issue", {
        repository: "acme/app",
        title: "The worker lock spec fails",
        body: "worker-lock.spec.ts repeats a name@version",
      }),
    );
    expect(z.string().parse(opened.done)).toContain("acme/app#30");
    expect(s.done.some((d) => d.startsWith("create "))).toBe(false);
    expect(s.done.at(-1)).toContain("POST acme/app/issues/30/comments");
  });

  it("links an open PR for the same change instead of starting a second", async () => {
    const s = await setup();
    expect(await s.use("start_work", { item: "acme/app#9" })).toMatchObject({
      already: expect.stringContaining("acme/app#60"),
    });
    expect(s.done.at(-1)).toContain("POST acme/app/issues/9/comments");
    expect(s.done.join("\n")).not.toContain("assignees");
  });

  it("takes an issue by assigning Kado, and the thread hears how it goes", async () => {
    const s = await setup();
    expect(await s.use("start_work", { item: "acme/app#7" })).toMatchObject({
      assigned: "acme/app#7",
    });
    expect(s.done.at(-1)).toBe(
      'POST acme/app/issues/7/assignees {"assignees":["kado-bot"]}',
    );
    expect(await s.coordinator.issueWatchers("I_7")).toEqual([
      { team: "T1", channel: "C1", threadTs: "100.1" },
    ]);
  });

  it("starts the work itself, with the thread's images, since the assignment's webhook comes from Kado", async () => {
    const started: Array<unknown> = [];
    const shot: FoundImage = {
      name: "shot.png",
      from: "the Slack conversation",
      fetch: async () => new Response("png"),
    };
    let held = false;
    let taskId = "";
    const s = await setup({
      threadImages: async (c) => (c.threadTs === "100.1" ? [shot] : []),
      startIssue: async (args) => {
        started.push(args);
        return held ? { held: true } : { taskId };
      },
    });
    ({ taskId } = await s.coordinator.createTask({
      source: { kind: "github", deliveryId: "d-start" },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "acme/app",
    }));
    expect(await s.use("start_work", { item: "acme/app#7" })).toMatchObject({
      started: "acme/app#7",
    });
    expect(started).toEqual([
      {
        repository: "acme/app",
        number: 7,
        requestedBy: "alice",
        images: [shot],
      },
    ]);
    // Replies in this thread reach the work from now on.
    expect(
      (await s.coordinator.taskForConversation("slack:T1:C1:100.1"))?.taskId,
    ).toBe(taskId);
    held = true;
    expect(await s.use("start_work", { item: "acme/app#7" })).toMatchObject({
      assigned: "acme/app#7",
      waiting: expect.stringContaining("move_card"),
    });
  });

  it("puts the change on an open PR when asked, never a fork's or another repository's", async () => {
    const started: Array<unknown> = [];
    const s = await setup({
      startIssue: async (args) => {
        started.push(args);
        return { held: true };
      },
    });
    await s.use("start_work", {
      item: "acme/app#7",
      pull_request: "acme/app#21",
    });
    expect(started).toEqual([
      expect.objectContaining({
        onto: { pullNumber: 21, headRef: "develop" },
      }),
    ]);
    expect(
      await s.use("start_work", {
        item: "acme/app#7",
        pull_request: "acme/app#22",
      }),
    ).toMatchObject({ refused: expect.stringContaining("fork") });
    expect(
      await s.use("start_work", {
        item: "acme/app#7",
        pull_request: "acme/other#21",
      }),
    ).toMatchObject({ refused: expect.stringContaining("another repository") });
    expect(started).toHaveLength(1);
  });

  it("merges a ready PR when asked, the repository's way, and never forces one", async () => {
    const s = await setup();
    expect(await s.use("merge", { pull: "acme/app#30" })).toMatchObject({
      merged: "acme/app#30",
      into: "main",
    });
    expect(s.done).toContain(
      'PUT acme/app/pulls/30/merge {"sha":"abc","merge_method":"squash"}',
    );
    expect(await s.use("merge", { pull: "acme/app#31" })).toMatchObject({
      refused: expect.stringContaining("required checks or reviews"),
    });
    expect(s.done.filter((d) => d.startsWith("PUT"))).toHaveLength(1);
  });

  it("validates repository settings before destructive actions and implicit releases", async () => {
    const malformedSettings: JsonValue[] = [
      {},
      { default_branch: "" },
      { default_branch: "  " },
      { default_branch: "main " },
      { default_branch: "release..candidate" },
      { default_branch: 12 },
    ];
    for (const malformed of malformedSettings) {
      const s = await setup({ repositorySettings: malformed });
      expect(
        await s.use("close_pr", { pull: "acme/app#40", delete_branch: true }),
      ).toEqual({ refused: "GitHub returned invalid repository settings" });
      expect(await s.use("merge", { pull: "acme/app#30" })).toEqual({
        refused: "GitHub returned invalid repository settings",
      });
      expect(await s.use("draft_release", { repository: "acme/app" })).toEqual({
        refused: "GitHub returned invalid repository settings",
      });
      expect(
        s.done.filter((entry) => /^(PATCH|DELETE|PUT|POST) /.test(entry)),
      ).toEqual([]);
    }

    const invalidMergeFlag = await setup({
      repositorySettings: {
        default_branch: "main",
        allow_merge_commit: "false",
        unrelated_setting: true,
      },
    });
    expect(
      await invalidMergeFlag.use("merge", { pull: "acme/app#30" }),
    ).toEqual({ refused: "GitHub returned invalid repository settings" });
    expect(
      invalidMergeFlag.done.filter((entry) =>
        /^(PATCH|DELETE|PUT|POST) /.test(entry),
      ),
    ).toEqual([]);
  });

  it("keeps PRs moving: updates a branch, reruns failures, closes and deletes branches", async () => {
    const s = await setup();
    expect(await s.use("update_branch", { pull: "acme/app#30" })).toMatchObject(
      {
        updating: "acme/app#30",
      },
    );
    expect(s.done).toContain(
      'PUT acme/app/pulls/30/update-branch {"expected_head_sha":"abc"}',
    );
    expect(await s.use("rerun_checks", { pull: "acme/app#30" })).toMatchObject({
      rerunning: ["ci"],
    });
    expect(s.done).toContain(
      "POST acme/app/actions/runs/9/rerun-failed-jobs null",
    );
    expect(
      await s.use("close_pr", { pull: "acme/app#40", delete_branch: true }),
    ).toMatchObject({ deleted_branch: "kado/fix" });
    expect(s.done).toContain("DELETE acme/app/git/refs/heads/kado%2Ffix null");
    expect(
      await s.use("close_pr", { pull: "acme/app#41", delete_branch: true }),
    ).toEqual({
      refused: "main is the default branch; I won't delete it",
    });
    // The valid default branch matches #41's head, so it is never deleted or closed.
    expect(s.done).not.toContain("DELETE acme/app/git/refs/heads/main null");
    expect(s.done).not.toContain('PATCH acme/app/pulls/41 {"state":"closed"}');
  });

  it("closes, reopens and marks duplicates only through update_issue", async () => {
    const s = await setup();
    await s.use("update_issue", {
      item: "acme/app#7",
      duplicate_of: "acme/app#3",
      related: ["acme/web#9"],
    });
    expect(s.done).toContain(
      'POST acme/app/issues/7/comments {"body":"Duplicate of #3\\nRelated to acme/web#9"}',
    );
    expect(s.done).toContain(
      'PATCH acme/app/issues/7 {"state":"closed","state_reason":"not_planned"}',
    );
    await s.use("update_issue", { item: "acme/app#7", state: "open" });
    expect(s.done).toContain('PATCH acme/app/issues/7 {"state":"open"}');
  });

  it("edits a title, description and milestone in one change", async () => {
    const s = await setup();
    expect(
      await s.use("update_issue", {
        item: "acme/app#7",
        title: "Fix the login page on Safari",
        body: "Steps:\n1. Open Safari",
        milestone: "beta",
      }),
    ).toEqual({ updated: "acme/app#7" });
    expect(s.done).toContain(
      'PATCH acme/app/issues/7 {"title":"Fix the login page on Safari","body":"Steps:\\n1. Open Safari","milestone":3}',
    );
    await s.use("update_issue", { item: "acme/app#7", milestone: "none" });
    expect(s.done).toContain('PATCH acme/app/issues/7 {"milestone":null}');
  });

  it("refuses a milestone that isn't there before changing anything", async () => {
    const s = await setup();
    expect(
      await s.use("update_issue", {
        item: "acme/app#7",
        title: "New title",
        milestone: "Someday",
      }),
    ).toEqual({
      refused:
        'acme/app has no open milestone "Someday"; it has "Beta", "Launch"',
    });
    expect(s.done.some((d) => d.startsWith("PATCH"))).toBe(false);
  });

  it("links parents and sub-issues by GitHub's issue ids", async () => {
    const s = await setup();
    await s.use("update_issue", {
      item: "acme/app#7",
      parent: "acme/app#2",
      add_sub_issues: ["acme/app#8"],
      remove_sub_issues: ["acme/app#9"],
    });
    expect(s.done).toEqual(
      expect.arrayContaining([
        'POST acme/app/issues/2/sub_issues {"sub_issue_id":1007,"replace_parent":true}',
        'POST acme/app/issues/7/sub_issues {"sub_issue_id":1008}',
        'DELETE acme/app/issues/7/sub_issue {"sub_issue_id":1009}',
      ]),
    );
    await s.use("update_issue", { item: "acme/app#7", parent: "none" });
    expect(s.done).toContain(
      'DELETE acme/app/issues/5/sub_issue {"sub_issue_id":1007}',
    );
    // The parent needs write access too.
    expect(
      await s.use("update_issue", {
        item: "acme/app#7",
        parent: "other/app#2",
      }),
    ).toEqual({ refused: "other isn't one of this workspace's organizations" });
  });

  it("marks a PR ready, back to draft, and moves its base", async () => {
    const s = await setup();
    await s.use("update_issue", {
      item: "acme/app#50",
      draft: false,
      base: "develop",
    });
    expect(s.done).toContain('PATCH acme/app/pulls/50 {"base":"develop"}');
    expect(s.done).toContain(
      "graphql acme markPullRequestReadyForReview PR_50",
    );
    // Already a draft: nothing to change.
    s.done.length = 0;
    await s.use("update_issue", { item: "acme/app#50", draft: true });
    expect(s.done.some((d) => d.startsWith("graphql"))).toBe(false);
    // An issue has no draft state or base.
    expect(
      await s.use("update_issue", { item: "acme/app#7", base: "develop" }),
    ).toMatchObject({ refused: "acme/app#7 isn't a PR" });
  });

  it("says why checks failed and whether a merged PR is live", async () => {
    const s = await setup();
    expect(await s.use("ci_logs", { pull: "acme/app#30" })).toMatchObject({
      failing: [
        {
          name: "test",
          log: expect.stringContaining("Error: expected 2 to be 3"),
        },
        { name: "AWS Amplify", summary: "Build failed" },
      ],
    });
    expect(await s.use("deploy_status", { item: "acme/app#40" })).toMatchObject(
      {
        pull: "merged",
        environments: [
          {
            environment: "production",
            url: "https://app.example",
            has_this_pr: true,
          },
        ],
      },
    );
  });

  it("drafts a release with the next patch version unless told to publish", async () => {
    const s = await setup();
    expect(
      await s.use("draft_release", { repository: "acme/app" }),
    ).toMatchObject({ drafted: "v1.2.4", since: "v1.2.3" });
    expect(
      s.done.find((d) => d.startsWith("POST acme/app/releases {")),
    ).toContain('"draft":true');
  });

  it("uses an explicit release target without fetching repository settings", async () => {
    const s = await setup({ repositorySettings: {} });
    expect(
      await s.use("draft_release", {
        repository: "acme/app",
        target: "release/1",
      }),
    ).toMatchObject({ drafted: "v1.2.4" });
    expect(s.done).not.toContain("GET acme/app null");
    expect(
      s.done.some((entry) => entry.includes('"target_commitish":"release/1"')),
    ).toBe(true);
  });

  it("never substitutes the default branch for a malformed publish target", async () => {
    const s = await setup();
    for (const target of [{}, false, "", null]) {
      expect(
        await s.use("draft_release", {
          repository: "acme/app",
          target,
          publish: true,
        }),
      ).toEqual({ refused: "Specify a branch or commit to release" });
    }
    expect(s.done.some((entry) => entry.startsWith("POST "))).toBe(false);
  });

  it("handles the work a thread is about: status, answers and cancel", async () => {
    const s = await setup();
    expect(await s.use("work_status", {})).toEqual({
      refused: "this conversation isn't about any of Kado's work",
    });
    const { taskId, assignmentId } = await s.coordinator.createTask({
      source: {
        kind: "slack",
        deliveryId: "d-work",
        context: {
          owner: "acme",
          repo: "app",
          slackUser: "U9",
          requestedBy: "alice",
        },
      },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "acme/app",
    });
    const tool = (name: string) => s.tools.find((t) => t.spec.name === name)!;
    const about = { ...s.context("alice"), taskId };
    expect(await tool("work_status").run({}, about)).toMatchObject({
      task: "Fix it",
      running: true,
    });
    await s.coordinator.requestCancel(assignmentId);
    await s.coordinator.setTaskWaiting(taskId, {
      assignmentId,
      question: "Which color?",
      hasSession: false,
    });
    expect(
      await tool("answer_question").run({ answer: "blue" }, about),
    ).toEqual({ answered: true, how: "resumed" });
    const next = (await s.coordinator.getTask(taskId))!.assignmentIds.at(-1)!;
    expect(
      (await s.coordinator.getAssignment(next))?.source.context?.answeredBy,
    ).toBe("alice");
    expect(await tool("cancel_work").run({}, about)).toEqual({
      canceling: "Fix it",
    });
  });
});

describe("mentioning people in Slack", () => {
  it("mentions signed-in people in their own workspace, and people someone named", async () => {
    const s = await setup();
    await s.coordinator.putSlackUser("U1", "alice", "T1");
    await s.coordinator.putSlackUser("U9", "alice", "T2");
    // An older sign-in that didn't keep its workspace, and the only one.
    await s.coordinator.putSlackUser("U5", "lee");
    expect(
      await s.use("slack_mentions", { logins: ["@Alice", "lee", "kay"] }),
    ).toEqual({
      people: [
        { login: "Alice", mention: "<@U1>" },
        { login: "lee", mention: "<@U5>" },
        { login: "kay", mention: null },
      ],
      next: expect.stringContaining("link_person"),
    });

    expect(
      await s.use("link_person", { login: "kay", slack: "<@U7|kay>" }),
    ).toEqual({ linked: { login: "kay", mention: "<@U7>" } });
    // The newest word wins.
    await s.use("link_person", { login: "kay", slack: "<@U8>" });
    expect(await s.use("slack_mentions", { logins: ["kay"] })).toEqual({
      people: [{ login: "kay", mention: "<@U8>" }],
    });
    // Not in another workspace.
    expect(
      (await s.coordinator.slackMentions("T2", ["kay", "alice"])).get("kay"),
    ).toBeUndefined();
    expect(
      (await s.coordinator.slackMentions("T2", ["alice"])).get("alice")?.user,
    ).toBe("U9");
  });

  it("won't relink someone who signed in, guess at a name, or link from a check-in", async () => {
    const s = await setup();
    await s.coordinator.putSlackUser("U1", "alice", "T1");
    expect(
      await s.use("link_person", { login: "alice", slack: "<@U2>" }),
    ).toEqual({
      refused: "alice signed in to Kado as <@U1>, so that's who they are",
    });
    expect(
      await s.use("link_person", { login: "kay", slack: "Kay" }),
    ).toMatchObject({ refused: expect.stringContaining("like <@U123>") });
    const tool = s.tools.find((t) => t.spec.name === "link_person")!;
    await expect(
      tool.run(
        { login: "kay", slack: "<@U7>" },
        { ...s.context("alice"), checkin: "acme/1" },
      ),
    ).rejects.toThrow("only a signed-in person");
  });

  it("asks for a ticket first when someone asks for work, under the board's rules", async () => {
    const s = await setup();
    await s.coordinator.putBoard(
      "acme/1",
      BoardSettings.parse({
        ready: ["Drinking"],
        issues: { labels: "required" },
      }),
      { projectId: "P1", title: "Acme board", fieldId: "F1", options: {} },
    );
    const prompt = await systemPrompt(s.coordinator)({
      ...s.context("alice"),
      work: { repository: "acme/app" },
      images: 2,
    });
    expect(prompt).toContain(
      "This message asks you to do code work in acme/app, and there's no ticket for it yet.",
    );
    expect(prompt).toContain("Open a ticket with create_issue in acme/app");
    expect(prompt).toContain("screenshots are in the Slack thread");
    expect(prompt).toContain("Start it with start_work on the new issue.");
    expect(prompt).toContain(
      "- Acme board (acme/1): work starts in Drinking (whatever the name sounds like, a card there is ready, not held); labels required, issue type optional.",
    );
    const named = await systemPrompt(s.coordinator)({
      ...s.context("alice"),
      work: { repository: "acme/app", issue: 7 },
    });
    expect(named).toContain("Start it now with start_work on acme/app#7");
    expect(named).not.toContain("create_issue in acme/app:");
  });

  it("tells the assistant how mentions work and who it's talking to", async () => {
    const s = await setup();
    const prompt = await systemPrompt(s.coordinator)(s.context("alice"));
    expect(prompt).toContain("alice (<@U1> in Slack, GitHub alice)");
    expect(prompt).toContain("never write @login in Slack");
    expect(prompt).toContain("say how many there are in all");
  });

  it("keeps other people's mentions in a message, without Kado's", () => {
    expect(withoutKado("<@UBOT> unkaren is  <@U7|karen>", "UBOT")).toBe(
      "unkaren is <@U7>",
    );
  });

  it("keeps Kado's name when a mention is part of the sentence", () => {
    expect(withoutKado("What is <@UBOT>?", "UBOT")).toBe("What is Kado?");
    expect(withoutKado("<@UBOT>: what is <@UBOT|kado>?", "UBOT")).toBe(
      "what is Kado?",
    );
    expect(withoutKado("<@U7> <@UBOT> look at #12", "UBOT")).toBe(
      "<@U7> look at #12",
    );
    expect(withoutKado("thanks <@UBOT>, that worked", "UBOT")).toBe(
      "thanks Kado, that worked",
    );
  });
});

const answering = (text: string): ChatModel => ({
  converse: async () => ({
    message: { role: "assistant", content: [{ text }] },
    stopReason: "end_turn",
  }),
});

describe("the router", () => {
  it("reads the model's intent and tier, and caps the tier", async () => {
    expect(
      await route(
        answering('{"intent":"work","tier":"large"}'),
        "rewrite the auth module",
      ),
    ).toEqual({ intent: "work", tier: "large", machine: false });
    expect(
      await route(
        answering('```json\n{"intent":"talk","tier":"small"}\n```'),
        "hi",
      ),
    ).toEqual({ intent: "talk", tier: "small", machine: false });
    expect(
      await route(answering('{"intent":"work","tier":"large"}'), "big change", {
        cap: "medium",
      }),
    ).toEqual({ intent: "work", tier: "medium", machine: false });
  });

  it("says whether a turn needs a machine: never for Kado's own tools", async () => {
    // What the router model is asked, and its answers for two turns.
    const asked: Array<string> = [];
    const routerFor = (answers: Record<string, string>): ChatModel => ({
      modelId: "us.anthropic.claude-haiku-5-5",
      converse: async (request) => {
        asked.push(request.system);
        const said = JSON.stringify(request.messages);
        const text =
          Object.entries(answers).find(([k]) => said.includes(k))?.[1] ?? "{}";
        return {
          message: { role: "assistant", content: [{ text }] },
          stopReason: "end_turn",
          usage: { inputTokens: 1_000, outputTokens: 20 },
        };
      },
    });
    const router = routerFor({
      Fridge: '{"intent":"talk","tier":"small","machine":false}',
      "test fail": '{"intent":"talk","tier":"medium","machine":true}',
    });
    const card = await route(router, "create a card in the Fridge for X");
    expect(card).toMatchObject({ intent: "talk", machine: false });
    expect(
      await route(router, "why does this test fail on main?"),
    ).toMatchObject({ intent: "talk", machine: true });
    expect(asked[0]).toContain("machine is whether answering needs");
    // Unsure, or no answer: no machine. Work is opened and started from
    // here; its change runs on a machine of its own.
    expect(await route(routerFor({}), "hmm")).toMatchObject({
      machine: false,
    });
    expect(
      await route(
        routerFor({
          fix: '{"intent":"work","tier":"medium","machine":true}',
        }),
        "fix the login bug in acme/app",
      ),
    ).toMatchObject({ intent: "work", machine: false });
  });

  it("tells an answer to a waiting question from other talk", async () => {
    const question = { question: "Which color?", optional: true };
    expect(
      await route(
        answering(
          '{"intent":"talk","tier":"small","answers":true,"needed":true}',
        ),
        "blue",
        question,
      ),
    ).toMatchObject({ intent: "answer" });
    expect(
      await route(
        answering(
          '{"intent":"talk","tier":"small","answers":false,"needed":false}',
        ),
        "lunch?",
        question,
      ),
    ).toMatchObject({ intent: "none" });
    // No router: a reply to a waiting question is its answer.
    expect(await route(undefined, "blue", question)).toMatchObject({
      intent: "answer",
    });
  });

  it("passes on a reaction that fits, and drops one that isn't an emoji name", async () => {
    expect(
      await route(
        answering('{"intent":"talk","tier":"small","reaction":":wave:"}'),
        "hi",
      ),
    ).toEqual({
      intent: "talk",
      tier: "small",
      machine: false,
      reaction: "wave",
    });
    expect(
      await route(
        answering('{"intent":"talk","tier":"small","reaction":"<script>"}'),
        "hi",
      ),
    ).toEqual({ intent: "talk", tier: "small", machine: false });
    expect(
      await route(
        answering('{"intent":"talk","tier":"small","reaction":""}'),
        "hi",
      ),
    ).toEqual({ intent: "talk", tier: "small", machine: false });
  });

  it("lets a person name a size or a model, and leaves agent names alone", async () => {
    const small = answering('{"intent":"work","tier":"small"}');
    expect(await route(small, "fix it with opus")).toMatchObject({
      tier: "large",
    });
    expect(await route(small, "fix it using gpt-5.5")).toMatchObject({
      tier: "small",
      model: "gpt-5.5",
    });
    expect(namedModel("do it with codex")).toBeUndefined();
    expect(namedModel("with haiku please")).toEqual({ tier: "small" });
  });

  it("lets people in a thread talk among themselves when Kado isn't needed", async () => {
    const seen: Array<string> = [];
    const model: ChatModel = {
      converse: async (request) => {
        seen.push(
          `${request.system}\n${JSON.stringify(request.messages[0].content)}`,
        );
        return {
          message: {
            role: "assistant",
            content: [
              { text: '{"intent":"talk","tier":"small","needed":false}' },
            ],
          },
          stopReason: "end_turn",
        };
      },
    };
    expect(
      await route(model, "thanks, I'll ask Kay", {
        replying: true,
        optional: true,
        recent: ["alice: what's on the board?", "Kado: Three cards."],
      }),
    ).toMatchObject({ intent: "none" });
    expect(seen[0]).toContain('"needed": false');
    expect(seen[0]).toContain("Kado: Three cards.");
    // Mentioned, Kado always answers, whatever the model says.
    expect(await route(model, "thanks")).toMatchObject({ intent: "talk" });
  });

  it("talks at the medium size when the router can't be reached", async () => {
    const broken: ChatModel = {
      converse: async () => {
        throw new Error("down");
      },
    };
    expect(await route(broken, "anything")).toEqual({
      intent: "talk",
      tier: "medium",
      machine: false,
    });
    expect(await route(undefined, "anything")).toEqual({
      intent: "talk",
      tier: "medium",
      machine: false,
    });
  });

  it("calls any OpenAI-compatible server, local ones included", async () => {
    const seen: Array<{
      url: string;
      body: Record<string, unknown>;
      auth?: string;
    }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        seen.push({
          url: request.url,
          body: z.record(z.string(), z.unknown()).parse(await request.json()),
          auth: request.headers.get("authorization") ?? undefined,
        });
        return Response.json({
          choices: [
            { message: { content: '{"intent":"talk","tier":"small"}' } },
          ],
        });
      },
    });
    const baseUrl = new URL("/v1/", server.url).href;
    try {
      const model = new OpenAIChatModel("qwen3", undefined, baseUrl);
      expect(await route(model, "hello")).toEqual({
        intent: "talk",
        tier: "small",
        machine: false,
      });
    } finally {
      await server.stop(true);
    }
    expect(seen[0].url).toBe(`${baseUrl}chat/completions`);
    expect(seen[0].auth).toBeUndefined();
    expect(seen[0].body).toMatchObject({ model: "qwen3" });
  });
});

describe("pieces", () => {
  it("finds the running sprint and the next", () => {
    const iterations = [
      { id: "a", title: "S1", startDate: "2026-10-05", duration: 14 },
      { id: "b", title: "S2", startDate: "2026-10-19", duration: 14 },
      { id: "c", title: "S3", startDate: "2026-11-02", duration: 14 },
    ];
    expect(sprintsOn(iterations, "2026-10-27")).toMatchObject({
      current: { id: "b" },
      next: { id: "c" },
    });
  });

  it("searches only the workspace's organizations", async () => {
    const searched: Array<string> = [];
    const { app, github, access } = await assistantFixture();
    access.permission = async () => "read";
    Object.assign(app, {
      installationFor: async () => 1,
      request: async (_i: number, _m: string, path: string) => {
        searched.push(decodeURIComponent(path));
        return { items: [] };
      },
    });
    await github.searchIssues(
      "login bug org:secret repo:secret/x",
      ["acme"],
      "alice",
    );
    expect(searched).toHaveLength(1);
    expect(searched[0]).toContain("org:acme");
    expect(searched[0]).toContain("login bug");
    expect(searched[0]).not.toContain("secret");
  });

  it("searches only a code run's own repositories when given its scope", async () => {
    const searched: Array<string> = [];
    const { app, github, access } = await assistantFixture();
    access.permission = async () => "read";
    Object.assign(app, {
      installationFor: async () => 1,
      request: async (_i: number, _m: string, path: string) => {
        searched.push(decodeURIComponent(path));
        // GitHub can still answer with something else; it's dropped.
        return {
          items: [
            {
              number: 1,
              title: "ours",
              html_url: "u",
              state: "open",
              updated_at: "t",
              repository_url: "https://api.github.com/repos/acme/app",
            },
            {
              number: 2,
              title: "private elsewhere",
              html_url: "u",
              state: "open",
              updated_at: "t",
              repository_url: "https://api.github.com/repos/acme/secrets",
            },
          ],
        };
      },
    });
    const found = await github.searchIssues("bug", ["acme", "other"], "alice", [
      "acme/app",
      "acme/docs",
    ]);
    expect(searched).toHaveLength(1);
    expect(searched[0]).toContain("repo:acme/app repo:acme/docs");
    expect(searched[0]).not.toContain("org:");
    expect(found.map((f) => f.issue)).toEqual(["acme/app#1"]);
  });

  it("hands Bedrock only objects as tool results", () => {
    expect(asObject([{ board: "acme/1" }])).toEqual({
      result: [{ board: "acme/1" }],
    });
    expect(asObject("text")).toEqual({ result: "text" });
    expect(asObject(undefined)).toEqual({ result: null });
    expect(asObject({ a: 1 })).toEqual({ a: 1 });
  });

  it("trims a conversation to start at something a person said", () => {
    const messages: Array<ChatMessage> = [];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: "user", content: [{ text: `q${i}` }] });
      messages.push({
        role: "assistant",
        content: [{ toolUse: { toolUseId: `t${i}`, name: "x", input: {} } }],
      });
      messages.push({
        role: "user",
        content: [
          { toolResult: { toolUseId: `t${i}`, content: [{ text: "r" }] } },
        ],
      });
    }
    const kept = trim(messages);
    expect(kept.length).toBeLessThanOrEqual(40);
    expect("text" in kept[0].content[0]).toBe(true);
  });
});

/** A model that plays its replies in order, and keeps what it was sent. */
const scripted = (
  replies: Array<
    { text: string } | { tool: string; input: Record<string, unknown> }
  >,
  modelId = "us.anthropic.claude-sonnet-5-5",
) => {
  const sent: Array<ReadonlyArray<ChatMessage>> = [];
  let n = 0;
  const model: ChatModel = {
    modelId,
    converse: async (request) => {
      sent.push(request.messages);
      const step = replies[Math.min(n++, replies.length - 1)];
      return "text" in step
        ? {
            message: { role: "assistant", content: [{ text: step.text }] },
            stopReason: "end_turn",
            usage: { inputTokens: 10_000, outputTokens: 200 },
          }
        : {
            message: {
              role: "assistant",
              content: [
                {
                  toolUse: {
                    toolUseId: `t${n}`,
                    name: step.tool,
                    input: step.input,
                  },
                },
              ],
            },
            stopReason: "tool_use",
            usage: { inputTokens: 10_000, outputTokens: 200 },
          };
    },
  };
  return { model, sent };
};
const ask = (text: string): Array<ChatMessage> => [
  { role: "user", content: [{ text: "alice: earlier" }] },
  // Kept lines from the same side join into one message.
  { role: "user", content: [{ text: `alice: ${text}` }] },
];
const lastResult = (messages: ReadonlyArray<ChatMessage>) =>
  JSON.stringify(messages.at(-1)!.content);

describe("turns answered in the coordinator", () => {
  it("calls a tool, answers, and counts the turn toward its organization's spend", async () => {
    const s = await setup();
    const { model, sent } = scripted([
      {
        tool: "create_issue",
        input: { repository: "acme/app", title: "Fix X" },
      },
      { text: "Opened acme/app#42, *Fix X*." },
    ]);
    const tiers: Array<string> = [];
    const turns = new CoordinatorTurns({
      coordinator: s.coordinator,
      tools: s.tools,
      model: async (tier) => {
        tiers.push(tier);
        return model;
      },
      system: async (c) => `You are Kado, talking with ${c.userName}.`,
    });
    const outcome = await turns.answer({
      context: s.context("alice"),
      owner: "acme",
      messages: ask("create a card in the Fridge for X"),
      turnId: "turn:Ev1",
    });
    expect(outcome).toMatchObject({
      kind: "answered",
      text: "Opened acme/app#42, *Fix X*.",
    });
    expect(tiers).toEqual(["medium"]);
    expect(s.done).toContain("create acme/app Fix X");
    // One user message to start, then the tool's result went back.
    expect(sent[0]).toHaveLength(1);
    expect(lastResult(sent[1])).toContain("acme/app#42");
    // Two Sonnet calls at the provider's rates.
    const spend = await s.coordinator.orgSpend("acme");
    expect(spend.runs).toBe(1);
    expect(spend.costUsd).toBeCloseTo(2 * (0.03 + 0.003), 4);
    // Counted once, however often it's retried.
    expect(
      await s.coordinator.countTurnSpend("acme", { costUsd: 1 }, "turn:Ev1"),
    ).toBe(false);
    expect((await s.coordinator.orgSpend("acme")).runs).toBe(1);
  });

  it("shows the conversation's images to the model with the newest message", async () => {
    const s = await setup();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const [shot] = await s.coordinator.keepImages([
      {
        name: "staging.png",
        from: "the Slack thread",
        mimeType: "image/png",
        fetch: async () => new Response(png),
      },
    ]);
    const tooBig = { ...shot, name: "huge.png", size: 4_000_000 };
    const { model, sent } = scripted([{ text: "Athena has patients." }]);
    let system = "";
    const turns = new CoordinatorTurns({
      coordinator: s.coordinator,
      tools: s.tools,
      model: async () => ({
        ...model,
        converse: async (request) => {
          system = request.system;
          return model.converse(request);
        },
      }),
      system: async () => "You are Kado.",
    });
    const outcome = await turns.answer({
      context: { ...s.context("alice"), images: 2 },
      owner: "acme",
      messages: ask("see my screenshot, there are Athena patients"),
      turnId: "turn:EvImg",
      images: [shot, tooBig],
    });
    expect(outcome).toMatchObject({ kind: "answered" });
    const content = sent[0].at(-1)!.content;
    // What the person said, then the one image that fits, after its line.
    expect(JSON.stringify(content.at(-3))).toContain("screenshot");
    expect(content.at(-2)).toEqual({
      text: "Image staging.png, shared in the Slack thread:",
    });
    expect(content.at(-1)).toEqual({
      image: { format: "png", source: { bytes: new Uint8Array(png) } },
    });
    expect(system).toContain("image is attached to the newest message");
    expect(system).toContain("never say you can't see it");
    expect(system).toContain(
      "1 more shared in the conversation couldn't be shown",
    );
  });

  it("keeps the tools' guards: nobody signed in, or no write access, is refused", async () => {
    const s = await setup();
    for (const { login, refusal } of [
      { login: undefined, refusal: "only a signed-in person" },
      { login: "kay", refusal: "kay needs write access to acme/app" },
    ]) {
      const { model, sent } = scripted([
        {
          tool: "create_issue",
          input: { repository: "acme/app", title: "Fix X" },
        },
        { text: "I can't open that for you." },
      ]);
      const outcome = await runTurn({
        model,
        system: "You are Kado.",
        messages: ask("open an issue for X"),
        tools: s.tools,
        context: s.context(login),
      });
      expect(outcome).toMatchObject({ kind: "answered" });
      expect(lastResult(sent[1])).toContain(refusal);
    }
    expect(s.done).toEqual([]);
  });

  it("hands a turn that needs a checkout to a machine, saying what it already did", async () => {
    const s = await setup();
    const { model } = scripted([
      { tool: "ci_logs", input: { pr: "acme/app#41" } },
      {
        tool: "needs_machine",
        input: { reason: "the failure is in the test code itself" },
      },
    ]);
    const turns = new CoordinatorTurns({
      coordinator: s.coordinator,
      tools: s.tools,
      model: async () => model,
      system: async () => "You are Kado.",
    });
    const outcome = await turns.answer({
      context: s.context("alice"),
      owner: "acme",
      messages: ask("why does this test fail on main?"),
      turnId: "turn:Ev2",
    });
    expect(outcome).toMatchObject({
      kind: "machine",
      reason: "the failure is in the test code itself",
    });
    expect(outcome.kind === "machine" && outcome.done[0]).toStartWith(
      'ci_logs {"pr":"acme/app#41"}',
    );
    // What it used counts; the run is the machine's.
    const spend = await s.coordinator.orgSpend("acme");
    expect(spend.costUsd).toBeGreaterThan(0);
    expect(spend.runs).toBe(0);
  });

  it("stops at its round limit with a reply saying so", async () => {
    const s = await setup();
    const { model, sent } = scripted([
      { tool: "list_boards", input: { org: "acme" } },
    ]);
    const outcome = await runTurn({
      model,
      system: "You are Kado.",
      messages: ask("tidy every board"),
      tools: s.tools,
      context: s.context("alice"),
    });
    expect(sent).toHaveLength(TURN_LIMITS.rounds);
    expect(outcome).toMatchObject({ kind: "answered", stopped: "rounds" });
    expect(outcome.kind === "answered" && outcome.text).toContain(
      "I stopped before finishing",
    );
    expect(outcome.kind === "answered" && outcome.text).toContain(
      "So far I used list_boards.",
    );
  });

  it("answers on the small model once the organization is over its cap, and leaves a turn it has no time for to a machine", async () => {
    const s = await setup();
    await s.coordinator.setMonthlyCap("acme", 0);
    const { model } = scripted([{ text: "Hi." }]);
    const tiers: Array<string> = [];
    const turns = new CoordinatorTurns({
      coordinator: s.coordinator,
      tools: s.tools,
      model: async (tier) => {
        tiers.push(tier);
        return model;
      },
      system: async () => "You are Kado.",
    });
    const turn = {
      context: s.context("alice"),
      owner: "acme",
      messages: ask("hi"),
    };
    expect(await turns.answer({ ...turn, turnId: "turn:a" })).toMatchObject({
      kind: "answered",
    });
    expect(tiers).toEqual(["small"]);
    expect(
      await turns.answer({
        ...turn,
        turnId: "turn:b",
        deadline: Date.now() + 25_000,
      }),
    ).toMatchObject({ kind: "machine" });
    expect(tiers).toEqual(["small"]);
  });
});

/** QA as the tools start it, keeping what each run was asked for. */
const qaStarter = (asked: Array<unknown>) => ({
  task: async (
    args: Parameters<QaStarter["task"]>[0],
  ): Promise<CreateTaskInput> => {
    asked.push(args);
    return {
      kind: "qa",
      requiredCapabilities: ["qa"],
      source: {
        kind: "github",
        deliveryId: args.deliveryId,
        link: `https://github.com/${args.owner}/${args.repo}/pull/${args.number}`,
        context: {
          owner: args.owner,
          repo: args.repo,
          qa: 1,
          qaNodeId: `PR_${args.number}`,
        },
      },
      title: `QA ${args.owner}/${args.repo}#${args.number}`,
      instructions: "QA it.",
      repository: `${args.owner}/${args.repo}`,
      ...(args.plan && { qaPlan: args.plan }),
    };
  },
});

describe("QA steps, feedback to any of the work's PRs, and status", () => {
  it("runs QA with the person's steps and notes, and the thread finds the run", async () => {
    const asked: Array<unknown> = [];
    const s = await setup({ qa: qaStarter(asked) });
    const out = await s.use("qa", {
      item: "acme/app#12",
      steps: ["Open the Default workspace", "  Search for 'flu'  ", ""],
      notes: "Use the Default workspace. Retry an empty search once.",
    });
    expect(out).toMatchObject({ testing: "acme/app#12", steps: 2 });
    expect(asked).toEqual([
      expect.objectContaining({
        plan: {
          steps: ["Open the Default workspace", "Search for 'flu'"],
          notes: "Use the Default workspace. Retry an empty search once.",
        },
      }),
    ]);
    // The thread wasn't about other work: it's about this run now, and
    // the run is found from its PR too.
    const task = await s.coordinator.taskForConversation("slack:T1:C1:100.1");
    const { title, taskId, assignmentIds } = task!;
    expect(title).toBe("QA acme/app#12");
    expect(
      (await s.coordinator.taskForConversation("qa:slack:T1:C1:100.1"))?.taskId,
    ).toBe(taskId);
    expect(
      (await s.coordinator.taskForConversation("qa:github:PR_12"))?.taskId,
    ).toBe(taskId);
    const assignment = await s.coordinator.getAssignment(assignmentIds[0]);
    expect(assignment?.qaPlan?.steps).toHaveLength(2);
    expect(await s.use("work_status", {})).toMatchObject({
      qa: { task: "QA acme/app#12", state: "queued", steps: 2 },
    });

    // Without steps, nothing changes: no plan is sent.
    await s.use("qa", { item: "acme/app#13" });
    expect(asked.at(-1)).not.toHaveProperty("plan");
  });

  it("keeps a thread about other work pointed at it, and work_status shows the QA run and each PR's base", async () => {
    const asked: Array<unknown> = [];
    const s = await setup({ qa: qaStarter(asked) });
    const { taskId } = await s.coordinator.createTask({
      source: {
        kind: "slack",
        deliveryId: "d-work-qa",
        context: { owner: "acme", repo: "app", requestedBy: "alice" },
      },
      title: "Fix search",
      instructions: "Fix it.",
      repository: "acme/app",
    });
    await s.coordinator.setTaskReply(
      taskId,
      "pullRequestUrl",
      "https://github.com/acme/app/pull/50",
      { pullRequestNumber: 50 },
    );
    await s.coordinator.addWorkspacePullRequests(taskId, [
      "https://github.com/acme/lib/pull/40",
    ]);
    await s.coordinator.putConversation("slack:T1:C1:100.1", taskId);
    const about = { ...s.context("alice"), taskId };
    const tool = (name: string) => s.tools.find((t) => t.spec.name === name)!;
    await tool("qa").run({ item: "acme/app#12" }, about);
    expect(
      (await s.coordinator.taskForConversation("slack:T1:C1:100.1"))?.taskId,
    ).toBe(taskId);
    expect(await tool("work_status").run({}, about)).toMatchObject({
      task: "Fix search",
      prs: [
        { pr: "acme/app#50", base: "main", state: "draft" },
        { pr: "acme/lib#40", base: "main", state: "merged" },
      ],
      qa: { task: "QA acme/app#12", state: "queued" },
    });
  });

  it("sends feedback to the work's own PR, one it opened in another repository, or one Kado opened for it, and refuses any other", async () => {
    const queued: Array<string> = [];
    const followUps = {
      onFeedback: async (repository: string, number: number) => {
        queued.push(`${repository}#${number}`);
        return true;
      },
    };
    const s = await setup({ followUps });
    const { taskId } = await s.coordinator.createTask({
      source: {
        kind: "slack",
        deliveryId: "d-work-fb",
        context: { owner: "acme", repo: "app", requestedBy: "alice" },
      },
      title: "Fix search",
      instructions: "Fix it.",
      repository: "acme/app",
    });
    await s.coordinator.setTaskReply(
      taskId,
      "pullRequestUrl",
      "https://github.com/acme/app/pull/50",
      { pullRequestNumber: 50 },
    );
    await s.coordinator.addWorkspacePullRequests(taskId, [
      "https://github.com/acme/lib/pull/40",
    ]);
    await s.coordinator.putPullRequest({
      repository: "acme/web",
      number: 5,
      taskId,
    });
    const about = { ...s.context("alice"), taskId };
    const feedback = s.tools.find((t) => t.spec.name === "send_feedback")!;
    expect(feedback.spec.description).toContain("pass it as pr");
    const send = (input: Record<string, unknown>) =>
      feedback
        .run({ feedback: "Rename it.", ...input }, about)
        .catch((error: unknown) => {
          if (error instanceof Refused) {
            return { refused: error.message };
          }
          throw error;
        });
    expect(await send({})).toMatchObject({ queued: "acme/app#50" });
    expect(await send({ pr: "acme/lib#40" })).toMatchObject({
      queued: "acme/lib#40",
    });
    expect(await send({ pr: "acme/web#5" })).toMatchObject({
      queued: "acme/web#5",
    });
    expect(await send({ pr: "acme/app#99" })).toEqual({
      refused: expect.stringContaining("isn't one of this work's PRs"),
    });
    expect(queued).toEqual(["acme/app#50", "acme/lib#40", "acme/web#5"]);
  });

  it("tells the turn that results post here on their own, and how to take steps and corrections", async () => {
    const lines = turnHereLines().join("\n");
    expect(lines).toContain("posted in this conversation automatically");
    expect(lines).toContain("Never say you can't follow up");
    const s = await setup();
    const prompt = await systemPrompt(s.coordinator)(s.context("alice"));
    expect(prompt).toContain("pass them to qa as steps, verbatim");
    expect(prompt).toContain("send_feedback's pr");
    expect(prompt).toContain("When someone corrects a fact about a repository");
  });

  it("has propose_repository_settings, described for corrections, when a person corrects a repository fact", async () => {
    const s = await setup();
    const { model, sent } = scripted([
      {
        tool: "propose_repository_settings",
        input: {
          repository: "acme/app",
          settings: {
            base: "develop",
            notes: "PRs target develop; main is release-only.",
          },
        },
      },
      { text: "Noted. I proposed setting PRs to target develop here." },
    ]);
    let tools: ReadonlyArray<{ name: string; description: string }> = [];
    const outcome = await runTurn({
      model: {
        ...model,
        converse: async (request) => {
          if (!tools.length) {
            tools = request.tools;
          }
          return model.converse(request);
        },
      },
      system: await systemPrompt(s.coordinator)(s.context("alice")),
      messages: [
        {
          role: "user",
          content: [
            {
              text: "alice: that's wrong, PRs in acme/app target develop, not main",
            },
          ],
        },
      ],
      tools: s.tools,
      context: s.context("alice"),
    });
    expect(outcome).toMatchObject({ kind: "answered" });
    const propose = tools.find((t) => t.name === "propose_repository_settings");
    expect(propose?.description).toContain("corrects a fact");
    expect(propose?.description).toContain("related?");
    expect(lastResult(sent[1])).toContain("proposed");
    expect(s.posted.at(-1)?.text).toContain("PRs target: develop");
  });

  it("lists what it finished, with links, when the step limit stops it", async () => {
    const s = await setup();
    const { model } = scripted([
      {
        tool: "create_issue",
        input: { repository: "acme/app", title: "Fix X" },
      },
    ]);
    const outcome = await runTurn({
      model,
      system: "You are Kado.",
      messages: [
        {
          role: "user",
          content: [{ text: "alice: open an issue, two PRs and rerun QA" }],
        },
      ],
      tools: s.tools,
      context: s.context("alice"),
      limits: { ...TURN_LIMITS, rounds: 2 },
    });
    expect(outcome).toMatchObject({ kind: "answered", stopped: "rounds" });
    const text = z.string().parse(asObject(outcome).text);
    expect(text).toContain("this is done:");
    expect(text).toContain(
      "• create issue: https://github.com/acme/app/issues/42",
    );
    expect(text).not.toContain("Tell me what's left");
    expect(TURN_LIMITS.rounds).toBe(12);
  });

  it("propose Figma writes: checked, summarized, applied, and refused for a non-owner", async () => {
    const s = await setup();
    await s.coordinator.kadoOrgs.create({ id: "acme-co", name: "Acme Co" });
    await s.coordinator.connectKadoOrg(
      "acme-co",
      { provider: "github", accountId: "acme" },
      "admin",
    );
    await s.coordinator.connectKadoOrg(
      "acme-co",
      { provider: "figma", accountId: "figma", hasSecret: true },
      "admin",
    );
    const input = { org: "acme-co", files: ["AbCdEfGhIjKlMn"], mode: "add" };
    // Checked up front: a scope that names nothing is refused.
    expect(
      await s.use("propose_figma_write", { org: "acme-co" }),
    ).toMatchObject({ refused: expect.any(String) });
    expect(await s.use("propose_figma_write", input, "sam")).toMatchObject({
      refused: expect.stringContaining("only an owner"),
    });

    await s.use("propose_figma_write", input);
    expect(s.posted.at(-1)!.text).toContain(
      "*Let Kado's Designer write to acme-co's Figma*, adding new pages and frames only",
    );
    expect(s.posted.at(-1)!.text).toContain("• Files: AbCdEfGhIjKlMn");
    // Pressed by a non-owner: not done.
    expect(
      (
        await s.proposals.apply(s.button(), {
          team: "T1",
          login: "sam",
          owners: ["acme"],
        })
      )?.result,
    ).toContain("Not done");
    expect(
      (
        await s.proposals.apply(s.button(), {
          team: "T1",
          login: "alice",
          owners: ["acme"],
        })
      )?.result,
    ).toContain("may write to the Figma files");
    const connection = (
      await s.coordinator.kadoOrgs.connections("acme-co")
    ).find((c) => c.provider === "figma");
    expect(connection?.figmaWrite).toMatchObject({
      files: ["AbCdEfGhIjKlMn"],
      mode: "add",
    });
  });
});
