import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrgSettings, PoolSettings, RepositorySettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  AssistantGitHub as AssistantGitHubClass,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  GitHubIntegration,
  LOCAL_AWS_CONFIG,
  OrgMemory,
  Proposals,
  Refused,
  startDynamoDbLocal,
  type AssistantContext,
  type AssistantGitHub,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubBoards,
} from "../src";

/**
 * A developer starts on their own GitHub account and later moves their
 * repositories into an organization: Kado's settings and work follow.
 */

let dynamo: DynamoDbLocal;
let tables = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const setup = async () => {
  const tableName = `kado-personal-${++tables}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const coordinator = new Coordinator({
    client,
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
  });
  const memory = new OrgMemory(client, tableName);
  await coordinator.putSlackWorkspace("T1", { owners: [] });
  await coordinator.linkOrg("alice", "T1", "alice");
  return { coordinator, memory };
};

const settings = (extra: Record<string, unknown> = {}) =>
  RepositorySettings.parse({ notes: "", ...extra });

describe("a repository that moved", () => {
  it("takes its settings, links, PRs, channel default and open work along", async () => {
    const { coordinator } = await setup();
    await coordinator.linkOrg("acme", "T1", "alice");
    await coordinator.putRepository("alice/app", settings({ base: "main" }));
    await coordinator.putRepository(
      "alice/web",
      settings({ related: [{ repository: "alice/app", note: "the API" }] }),
    );
    await coordinator.putSlackChannel("T1", "C1", {
      repository: "alice/app",
    } as never);
    const open = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "d-open",
        context: { owner: "alice", repo: "app", issueNumber: 3 },
      },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "alice/app",
    });
    await coordinator.putPullRequest({
      repository: "alice/app",
      number: 5,
      taskId: open.taskId,
      installationId: 1,
    });

    expect(await coordinator.moveRepository("alice/app", "acme/app")).toBe(5);
    expect(await coordinator.getRepository("alice/app")).toBeUndefined();
    expect((await coordinator.getRepository("acme/app"))?.settings.base).toBe(
      "main",
    );
    expect(
      (await coordinator.getRepository("alice/web"))?.settings.related,
    ).toEqual([{ repository: "acme/app", note: "the API" }]);
    expect(await coordinator.getPullRequest("alice/app", 5)).toBeUndefined();
    expect(await coordinator.getPullRequest("acme/app", 5)).toMatchObject({
      taskId: open.taskId,
    });
    expect((await coordinator.getSlackChannel("T1", "C1"))?.repository).toBe(
      "acme/app",
    );
    expect(await coordinator.getAssignment(open.assignmentId)).toMatchObject({
      repository: "acme/app",
      source: { context: { owner: "acme", repo: "app" } },
    });
    expect(
      (await coordinator.getTask(open.taskId))?.source.context,
    ).toMatchObject({ owner: "acme", repo: "app", issueNumber: 3 });
    // Again changes nothing.
    expect(await coordinator.moveRepository("alice/app", "acme/app")).toBe(0);
  });

  it("follows GitHub's transfer and rename events", async () => {
    const { coordinator } = await setup();
    await coordinator.putRepository("alice/app", settings());
    const integration = new GitHubIntegration(
      { serves: () => true } as unknown as GitHubApp,
      "s",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      coordinator,
    );
    const event = (action: string, full: string, changes: unknown) => ({
      source: "github",
      deliveryId: `d-${action}`,
      receivedAt: "t",
      payload: {
        event: "repository",
        body: {
          action,
          installation: { id: 1 },
          repository: {
            id: 1,
            name: full.split("/")[1],
            full_name: full,
            default_branch: "main",
            owner: { login: full.split("/")[0], type: "Organization" },
          },
          sender: { login: "alice", type: "User" },
          changes,
        },
      },
    });
    await integration.normalize(
      event("transferred", "acme/app", {
        owner: { from: { user: { login: "alice" } } },
      }) as never,
    );
    expect(await coordinator.getRepository("acme/app")).toBeDefined();
    await integration.normalize(
      event("renamed", "acme/api", {
        repository: { name: { from: "app" } },
      }) as never,
    );
    expect(await coordinator.getRepository("acme/app")).toBeUndefined();
    expect(await coordinator.getRepository("acme/api")).toBeDefined();
  });

  it("never rewrites Slack channels for workspaces that do not own the destination owner", async () => {
    const { coordinator } = await setup();
    await coordinator.putSlackWorkspace("T2", { owners: ["alice", "acme"] });
    await coordinator.putRepository("alice/app", settings());
    await coordinator.putSlackChannel("T1", "C1", {
      repository: "alice/app",
    });
    await coordinator.putSlackChannel("T2", "C2", {
      repository: "alice/app",
    });

    expect(await coordinator.moveRepository("alice/app", "acme/app")).toBe(2);
    expect((await coordinator.getSlackChannel("T1", "C1"))?.repository).toBe(
      "alice/app",
    );
    expect((await coordinator.getSlackChannel("T2", "C2"))?.repository).toBe(
      "acme/app",
    );
  });

  it("never rewrites related repositories across Kado orgs or unseeded owners", async () => {
    const { coordinator } = await setup();
    await coordinator.putSlackWorkspace("T2", { owners: [] });
    await coordinator.linkOrg("mallory", "T2", "mallory");

    await coordinator.putRepository("alice/app", settings());
    await coordinator.putRepository(
      "alice/web",
      settings({ related: [{ repository: "alice/app", note: "same org" }] }),
    );
    await coordinator.putRepository(
      "mallory/spy",
      settings({ related: [{ repository: "alice/app", note: "other org" }] }),
    );

    // Moving alice/app -> mallory/app crosses tenants: alice/web stays untouched,
    // mallory/spy matches the destination org.
    await coordinator.moveRepository("alice/app", "mallory/app");
    expect(
      (await coordinator.getRepository("alice/web"))?.settings.related,
    ).toEqual([{ repository: "alice/app", note: "same org" }]);
    expect(
      (await coordinator.getRepository("mallory/spy"))?.settings.related,
    ).toEqual([{ repository: "mallory/app", note: "other org" }]);

    // Unseeded owners only rewrite their own owner and never collide with a seeded org id.
    await coordinator.kadoOrgs.create({ id: "bob", name: "Bob Corp" });
    await coordinator.connectKadoOrg(
      "bob",
      { provider: "github", accountId: "bob-gh" },
      "bob-admin",
    );
    await coordinator.putRepository("bob/app", settings());
    await coordinator.putRepository(
      "bob/web",
      settings({ related: [{ repository: "bob/app", note: "unseeded" }] }),
    );
    await coordinator.putRepository(
      "carol/web",
      settings({
        related: [{ repository: "bob/app", note: "other unseeded" }],
      }),
    );
    await coordinator.putRepository(
      "bob-gh/web",
      settings({
        related: [{ repository: "bob/app", note: "seeded collision" }],
      }),
    );

    await coordinator.moveRepository("bob/app", "bob/api");
    expect(
      (await coordinator.getRepository("bob/web"))?.settings.related,
    ).toEqual([{ repository: "bob/api", note: "unseeded" }]);
    expect(
      (await coordinator.getRepository("carol/web"))?.settings.related,
    ).toEqual([{ repository: "bob/app", note: "other unseeded" }]);
    expect(
      (await coordinator.getRepository("bob-gh/web"))?.settings.related,
    ).toEqual([{ repository: "bob/app", note: "seeded collision" }]);
  });
});

describe("an account that moved", () => {
  it("hands its machines, hours and notes to the new one, which keeps its own", async () => {
    const { coordinator, memory } = await setup();
    await coordinator.pools.put("p", PoolSettings.parse({ mode: "on-demand" }));
    await coordinator.pools.assignOwner("alice", "p");
    await coordinator.putOrgSettings(
      "alice",
      OrgSettings.parse({ timeZone: "Europe/Lisbon" }),
    );
    await memory.learn("alice", {
      kind: "flaky",
      repository: "app",
      subject: "e2e",
      ref: "alice/app#5@abc",
    });
    await expect(
      coordinator.moveOwner("alice", "acme", "T1"),
    ).rejects.toMatchObject({ code: "bad_request" });

    await coordinator.linkOrg("acme", "T1", "alice");
    await coordinator.putOrgSettings(
      "acme",
      OrgSettings.parse({ timeZone: "America/New_York" }),
    );
    await coordinator.moveOwner("alice", "acme", "T1");
    expect(await coordinator.pools.forOwner("acme")).toBe("p");
    expect(await coordinator.pools.forOwner("alice")).toBeUndefined();
    expect((await coordinator.getOrgSettings("acme")).timeZone).toBe(
      "America/New_York",
    );
    expect((await memory.list("acme")).map((n) => n.subject)).toEqual(["e2e"]);
    expect(await memory.list("alice")).toEqual([]);
    expect(await coordinator.getOrgLink("alice")).toBeUndefined();
    expect((await coordinator.getSlackWorkspace("T1"))?.owners).toEqual([
      "acme",
    ]);
  });
});

describe("moving from Slack", () => {
  const github = (where: Record<string, string>) =>
    ({
      visibleOwner: () => {},
      requireOrgOwner: async (org: string, login?: string) => {
        if (login !== "alice") throw new Refused(`only an owner of ${org}`);
      },
      requireInstalled: async (owner: string) => {
        if (owner !== "acme") throw new Refused(`not installed on ${owner}`);
      },
      requireOrgBoards: async () => {},
      currentName: async (name: string) => where[name],
      serveLinked: () => {},
      boardsNote: async () => "",
    }) as unknown as AssistantGitHub;

  const propose = async (proposals: Proposals, login = "alice") => {
    let posted = "";
    let id = "";
    await proposals.propose("move_account", { from: "alice", to: "acme" }, {
      team: "T1",
      channel: "C1",
      threadTs: "1.1",
      user: "U1",
      userName: "Alice",
      login,
      owners: ["alice"],
      post: async (text: string, blocks?: ReadonlyArray<unknown>) => {
        posted = text;
        id = (blocks as Array<{ elements?: Array<{ value: string }> }>)[1]
          .elements![0].value;
      },
    } as AssistantContext);
    return { posted, id };
  };

  it("moves what moved, and lets the old account go once nothing's left", async () => {
    const { coordinator } = await setup();
    await coordinator.putRepository("alice/app", settings());
    await coordinator.putRepository("alice/site", settings());
    const where = { "alice/app": "acme/app", "alice/site": "alice/site" };
    const proposals = new Proposals(
      coordinator,
      github(where),
      {} as GitHubBoards,
    );
    const first = await propose(proposals);
    expect(first.posted).toContain("*Move Kado from alice to acme*");
    expect(first.posted).toContain("alice/app → acme/app");
    expect(first.posted).toContain("Still on alice");
    const done = await proposals.apply(first.id, {
      team: "T1",
      login: "alice",
      owners: ["alice"],
    });
    expect(done?.result).toContain("alice/site is still on alice");
    expect(await coordinator.getRepository("acme/app")).toBeDefined();
    expect(await coordinator.getOrgLink("alice")).toBeDefined();
    expect(await coordinator.getOrgLink("acme")).toBeDefined();

    // The last one moves too: now alice can go.
    where["alice/site"] = "acme/site";
    const second = await propose(proposals);
    const finished = await proposals.apply(second.id, {
      team: "T1",
      login: "alice",
      owners: ["alice", "acme"],
    });
    expect(finished?.result).toContain("Kado works on acme now");
    expect(await coordinator.getOrgLink("alice")).toBeUndefined();
    expect((await coordinator.getSlackWorkspace("T1"))?.owners).toEqual([
      "acme",
    ]);
  });

  it("never moves into another workspace's account, and counts every record left behind", async () => {
    const { coordinator } = await setup();
    await coordinator.putSlackWorkspace("T2", { owners: [] });
    await coordinator.linkOrg("acme", "T2", "someone");
    await coordinator.putRepository("alice/app", settings());
    const proposals = new Proposals(
      coordinator,
      github({ "alice/app": "acme/app" }),
      {} as GitHubBoards,
    );
    await expect(propose(proposals)).rejects.toThrow(
      "acme belongs to another Slack workspace",
    );
    expect(await coordinator.getRepository("alice/app")).toBeDefined();

    // Only a channel default and a finished PR left on alice: still there.
    const { coordinator: c2 } = await setup();
    await c2.putSlackChannel("T1", "C9", { repository: "alice/old" } as never);
    await c2.putPullRequest({
      repository: "alice/done",
      number: 1,
      taskId: "tsk_x",
      done: true,
    } as never);
    expect(await c2.repositoriesOf("alice")).toEqual([
      "alice/done",
      "alice/old",
    ]);
  });

  it("is for someone who owns both", async () => {
    const { coordinator } = await setup();
    const proposals = new Proposals(
      coordinator,
      github({}),
      {} as GitHubBoards,
    );
    await expect(propose(proposals, "mallory")).rejects.toThrow(
      "only an owner of alice",
    );
  });
});

describe("a personal account's settings", () => {
  const github = (type: "User" | "Organization") =>
    new AssistantGitHubClass(
      {
        accountType: async () => type,
        installationFor: async () => 1,
        request: async () => {
          throw new Error("not an organization");
        },
      } as unknown as GitHubApp,
      {} as never,
      {} as never,
      {} as never,
    );

  it("belong to the person, and leave boards to an organization", async () => {
    const mine = github("User");
    expect(await mine.isOrgOwner("alice", "alice")).toBe(true);
    expect(await mine.isOrgOwner("alice", "mallory")).toBe(false);
    await expect(mine.requireOrgBoards("alice")).rejects.toThrow(
      "GitHub apps can't reach project boards on personal accounts",
    );
    await expect(
      github("Organization").requireOrgBoards("acme"),
    ).resolves.toBeUndefined();
  });
});
