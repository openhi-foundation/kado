import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PoolSettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  namedIssue,
  RepositoryAccess,
  SlackAdmin,
  SlackIntegration,
  SlackOnboarding,
  SlackReplies,
  startDynamoDbLocal,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubUserSignIn,
  type IngressEnvelope,
  type SlackApi,
  type SlackAssistant,
  type SlackInstall,
  connectWaitingWorkspaces,
  SlackDeliveryTarget,
  type ChatModel,
  type Proposals,
  GitHubError,
  conversationOf,
  CoordinatorTurns,
  type Tool,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const TEAM = "T0OHI";
const NOW = Date.parse("2026-10-27T20:00:00.000Z");

const setup = async (
  opts: {
    linkedOrgs?: Array<string>;
    pooled?: boolean;
    helper?: (coordinator: Coordinator) => SlackAssistant;
  } = {},
) => {
  const tableName = `kado-people-${++tableCount}`;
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
  for (const org of opts.linkedOrgs ?? []) {
    await coordinator.linkOrg(org, TEAM, "someone");
    // As a cloud admin would, unless the test is about having no machines.
    if (opts.pooled !== false) {
      await coordinator.pools.put(
        "beta",
        PoolSettings.parse({ mode: "on-demand" }),
      );
      await coordinator.pools.assignOwner(org, "beta");
    }
  }

  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const users: Record<string, Record<string, unknown>> = {
    U1: { id: "U1", team_id: TEAM, profile: { display_name: "alice" } },
    UEXT: {
      id: "UEXT",
      team_id: "TMERCURY1",
      profile: { display_name: "kay" },
    },
    UGUEST: { id: "UGUEST", team_id: TEAM, is_restricted: true },
  };
  let ts = 0;
  const api = {
    call: async (
      method: string,
      _token: unknown,
      args: Record<string, unknown>,
    ) => {
      calls.push({ method, args });
      if (method === "users.info") return { user: users[String(args.user)] };
      if (method === "chat.postMessage") return { ts: `1.${++ts}` };
      if (method === "conversations.open") return { channel: { id: "D1" } };
      // A thread whose first message had a screenshot.
      if (method === "conversations.replies" && args.ts === "99.1") {
        return {
          messages: [
            {
              files: [
                {
                  name: "earlier.png",
                  mimetype: "image/png",
                  size: 3,
                  url_private: "https://files.slack.com/earlier.png",
                },
              ],
            },
            { text: "and now it 500s" },
          ],
        };
      }
      // The channel before a new thread: newest first, one with a thread.
      if (method === "conversations.history" && args.latest) {
        return {
          messages: [
            { ts: "90.2", user: "U1", text: "ok signed in" },
            {
              ts: "90.1",
              user: "U1",
              text: "<@UBOT> can you double the height of the video?",
              reply_count: 1,
            },
          ],
        };
      }
      if (method === "conversations.replies" && args.ts === "90.1") {
        return {
          messages: [
            { ts: "90.1", user: "U1", text: "can you double the height?" },
            {
              ts: "90.3",
              bot_profile: { name: "Kado" },
              text: "Sign in with GitHub first.",
            },
          ],
        };
      }
      if (method === "chat.getPermalink") {
        return { permalink: `https://slack/${String(args.message_ts)}` };
      }
      if (method === "oauth.v2.access") {
        return {
          access_token: "xoxb-new",
          bot_user_id: "UBOT",
          app_id: "A1",
          team: { id: String(args.code), name: "New Co" },
          authed_user: { id: "U1" },
        };
      }
      return {};
    },
  } as unknown as SlackApi;

  // GitHub as the App sees it: which orgs have it installed, who owns
  // what, and who can write where.
  const installedOn = new Set(["acme", "other"]);
  const admins = new Set(["acme/alice", "newco/alice"]);
  const permissions: Record<string, string> = {
    "acme/app/alice": "write",
    "acme/app/kay": "write",
    "acme/secret/alice": "none",
    "acme/app/reader": "read",
  };
  const linked = new Set<string>();
  const github = {
    webUrl: "https://github.com",
    slug: "kado-bot",
    // The App's own account, where it isn't installed (as in prod).
    accountLogin: "kado-bot",
    serveLinked: (owners: Iterable<string>) => {
      for (const o of owners) linked.add(o);
    },
    servesRepository: (owner: string) =>
      installedOn.has(owner) || linked.has(owner),
    installationFor: async (owner: string) => {
      if (!installedOn.has(owner)) throw new GitHubError(404, "Not Found");
      return 42;
    },
    // Organizations, and people's own accounts.
    accountType: async (login: string) => {
      // GitHub can't be asked yet, as on a brand-new App.
      if (login === "brandnew") throw new GitHubError(503, "no installation");
      return ["acme", "newco", "other"].includes(login)
        ? "Organization"
        : ["alice", "kay"].includes(login)
          ? "User"
          : undefined;
    },
    appRequest: async (_m: string, path: string) =>
      path.startsWith("/app/installations?")
        ? [{ id: 42 }]
        : {
            account: { login: path.endsWith("/77") ? "newco" : "elsewhere" },
          },
    request: async (_id: number, _m: string, path: string) => {
      const account = /^\/users\/([^/]+)$/.exec(path);
      if (account) {
        if (!["acme", "newco", "other"].includes(account[1])) {
          throw new GitHubError(404, "Not Found");
        }
        return { type: "Organization" };
      }
      const membership = /\/orgs\/([^/]+)\/memberships\/([^/]+)/.exec(path);
      if (membership) {
        return admins.has(`${membership[1]}/${membership[2]}`)
          ? { role: "admin", state: "active" }
          : { role: "member", state: "active" };
      }
      const perm =
        /\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission/.exec(
          path,
        );
      if (perm) {
        const p = permissions[`${perm[1]}/${perm[2]}/${perm[3]}`];
        if (!p) throw new Error("404");
        return { permission: p };
      }
      const issue = /\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(path);
      if (issue) {
        return {
          number: Number(issue[3]),
          node_id: `I_${issue[3]}`,
          title: "Fix the login page",
          body: "It breaks on Safari.",
          html_url: `https://github.com/${issue[1]}/${issue[2]}/issues/${issue[3]}`,
        };
      }
      return { default_branch: "main" };
    },
  } as unknown as GitHubApp;
  const signIn = {
    url: (state: string) => `https://github.com/login?state=${state}`,
    login: async (code: string) => code,
  } as unknown as GitHubUserSignIn;

  const installs = new Map<string, SlackInstall>([
    [
      TEAM,
      { team: TEAM, botToken: "xoxb-1", botUserId: "UBOT", installedAt: "x" },
    ],
  ]);
  const store = {
    get: async (team: string) => installs.get(team),
    put: async (install: SlackInstall) =>
      void installs.set(install.team, install),
  };
  await coordinator.putSlackAdmin(TEAM, "CADMIN");
  const admin = new SlackAdmin(coordinator, store, api, () => undefined);
  const onboarding = new SlackOnboarding(
    coordinator,
    api,
    github,
    signIn,
    "state-key",
    () => undefined,
    () => NOW,
    admin,
  );
  const slack = new SlackIntegration(
    { signingSecret: "s", clientId: "c", clientSecret: "s" },
    store,
    coordinator,
    new SlackReplies(coordinator, store, api),
    github,
    api,
    () => undefined,
    () => new Date(NOW),
    { onboarding, access: new RepositoryAccess(github, 0) },
    admin,
    opts.helper?.(coordinator),
  );

  let n = 0;
  const event = (
    text: string,
    extra: Record<string, unknown> = {},
    team = TEAM,
  ): IngressEnvelope => ({
    source: "slack",
    deliveryId: `Ev${++n}`,
    receivedAt: `2026-10-27T20:00:0${n}.000Z`,
    payload: {
      type: "event_callback",
      event_id: `Ev${n}`,
      team_id: team,
      event: {
        type: "app_mention",
        user: "U1",
        text: `<@UBOT> ${text}`,
        channel: "C1",
        ts: `100.${n}`,
        ...extra,
      },
    },
  });
  const dm = (text: string, user = "U1") =>
    event(text, { type: "message", channel_type: "im", channel: "D1", user });
  const said = () =>
    calls
      .filter((c) =>
        ["chat.postMessage", "chat.postEphemeral"].includes(c.method),
      )
      .map((c) => String(c.args.text));
  /** Follow the last link Kado posted back through GitHub. */
  const follow = (extra: Record<string, string>) => {
    const text = said()
      .filter((t) => t.includes("state="))
      .at(-1)!;
    const state = decodeURIComponent(/state=([^|>&]+)/.exec(text)![1]);
    return slack.oauth({ state, ...extra });
  };
  return {
    coordinator,
    slack,
    calls,
    said,
    event,
    dm,
    follow,
    installs,
    linked,
    installedOn,
    admins,
    store,
    api,
  };
};

describe("people on GitHub", () => {
  it("holds a first request until the sender signs in, then picks it up", async () => {
    const { slack, coordinator, event, said, follow } = await setup({
      linkedOrgs: ["acme"],
    });
    expect(await slack.normalize(event("fix acme/app"))).toBeUndefined();
    expect(said().at(-1)).toContain("sign in to GitHub");
    expect(said().at(-1)).toContain("I'll pick this request up");

    const page = await follow({ code: "alice" });
    expect(String(page.body)).toContain("Signed in as alice");
    expect(await coordinator.getSlackUser("U1")).toMatchObject({
      login: "alice",
    });
    const tasks = await coordinator.listAssignments();
    expect(tasks.map((a) => a.repository)).toEqual(["acme/app"]);
    expect(tasks[0].source.context).toMatchObject({ requestedBy: "alice" });
  });

  it("lets a Slack Connect collaborator work, and refuses anyone without write access", async () => {
    const { slack, coordinator, event, said } = await setup({
      linkedOrgs: ["acme"],
    });
    await coordinator.putSlackUser("UEXT", "kay");
    await coordinator.putSlackUser("U1", "alice");
    expect(
      (await slack.normalize(event("fix acme/app", { user: "UEXT" })))
        ?.repository,
    ).toBe("acme/app");
    expect(await slack.normalize(event("fix acme/secret"))).toBeUndefined();
    expect(said().at(-1)).toBe(
      "You don't have write access to acme/secret on GitHub, so I can't work on it for you.",
    );
    expect(
      await slack.normalize(event("fix acme/app", { user: "UGUEST" })),
    ).toBeUndefined();
  });

  it("shows only work on repositories the asker can see", async () => {
    const { slack, coordinator, event, said } = await setup({
      linkedOrgs: ["acme"],
    });
    await coordinator.putSlackUser("U1", "alice");
    for (const [repository, title] of [
      ["acme/app", "Visible"],
      ["acme/secret", "Hidden"],
    ]) {
      await coordinator.createTask({
        source: { kind: "operator", deliveryId: title },
        title,
        instructions: "x",
        repository,
      });
    }
    await slack.normalize(event("what are you working on?"));
    expect(said().at(-1)).toBe("• *acme/app*: Visible (queued)");
  });

  it("sets a channel's default for someone who can write to it", async () => {
    const { slack, coordinator, event, said } = await setup({
      linkedOrgs: ["acme"],
    });
    await coordinator.putSlackUser("U1", "alice");
    await slack.normalize(event("use acme/app here"));
    expect(said().at(-1)).toBe(
      "Requests in this channel go to acme/app unless they name another repository.",
    );
    expect(await coordinator.getSlackChannel(TEAM, "C1")).toMatchObject({
      repository: "acme/app",
    });
    await slack.normalize(event("use acme/secret here"));
    expect(said().at(-1)).toContain("you can't make it this channel's default");
  });
});

describe("onboarding in Slack", () => {
  it("installs, signs in, links organizations, waits for machines, and finishes", async () => {
    const s = await setup();
    const { slack, coordinator, dm, said, follow, linked, admins } = s;
    const installed = await slack.oauth({ code: "T0NEW" });
    expect(installed.status).toBe(302);
    expect(await coordinator.getSlackWorkspace("T0NEW")).toMatchObject({
      owners: [],
    });
    expect(said().at(-1)).toContain("sign in to GitHub");

    await follow({ code: "alice" });
    expect(said().at(-1)).toContain(
      "Which GitHub accounts is this workspace for?",
    );

    const reply = dm("acme, newco");
    (reply.payload as { team_id: string }).team_id = "T0NEW";
    expect(await slack.normalize(reply)).toBeUndefined();
    const lines = said().at(-1)!;
    expect(lines).toContain("*acme* is linked to this workspace.");
    expect(lines).toContain("install Kado on newco");
    expect(await coordinator.getOrgLink("acme")).toMatchObject({
      team: "T0NEW",
      linkedBy: "alice",
    });
    expect(linked.has("acme")).toBe(true);
    // Private beta: no machines until the Kado team assigns a pool.
    expect(await coordinator.pools.listOwners()).toEqual([]);
    expect(
      said().some(
        (t) =>
          t.includes("linked *acme* (by alice)") &&
          t.includes("It has no pool yet"),
      ),
    ).toBe(true);

    // An install on the wrong organization is refused.
    await expect(follow({ installation_id: "5" })).rejects.toThrow(
      "installed on elsewhere, not newco",
    );
    // A non-owner of the organization cannot link its installation.
    admins.delete("newco/alice");
    await expect(
      follow({ installation_id: "77", setup_action: "install" }),
    ).rejects.toThrow("only an owner of newco can link it");
    admins.add("newco/alice");
    const page = await follow({
      installation_id: "77",
      setup_action: "install",
    });
    expect(String(page.body)).toContain("installed on newco");
    expect(await coordinator.getOrgLink("newco")).toMatchObject({
      team: "T0NEW",
    });
    // Linked: machines come next, before anything else.
    const steps = said().find((t) =>
      t.includes("Kado needs machines to work on"),
    );
    expect(steps).toContain("kado worker set --conversations acme");
    expect(
      said().some((t) =>
        t.includes("needs machines. Give it a pool with `kado pool assign"),
      ),
    ).toBe(true);
    expect(await coordinator.getOnboarding("T0NEW")).toMatchObject({
      step: "runtime",
    });

    // A cloud admin gives it a pool; the backstop moves onboarding on.
    expect(await connectWaitingWorkspaces(coordinator, s.store, s.api)).toBe(0);
    await coordinator.pools.put(
      "beta",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await coordinator.pools.assignOwner("acme", "beta");
    expect(await connectWaitingWorkspaces(coordinator, s.store, s.api)).toBe(1);
    expect(said().at(-1)).toContain("You're connected.");
    expect(await coordinator.getOnboarding("T0NEW")).toMatchObject({
      step: "done",
      pending: [],
    });
    expect(await connectWaitingWorkspaces(coordinator, s.store, s.api)).toBe(0);
  });

  it("reads a sentence as a question, not organizations, and signs in again on request", async () => {
    const { slack, coordinator, dm, said, follow } = await setup();
    await slack.oauth({ code: "T0NEW" });
    await follow({ code: "kay" });
    const send = async (text: string) => {
      const reply = dm(text);
      (reply.payload as { team_id: string }).team_id = "T0NEW";
      await slack.normalize(reply);
      return said().at(-1)!;
    };

    const sentence = await send("what do I put here");
    expect(sentence).toContain(
      "I'm waiting for the GitHub organizations or personal account",
    );
    expect(sentence).not.toContain("install Kado");

    const again = await send(
      "Wait I signed into the wrong thing, can you give me the link again?",
    );
    expect(again).toContain("You're signed in as *kay*");
    expect(again).toContain("sign in again");
    expect(again).not.toContain("install Kado");
    expect(await coordinator.getOnboarding("T0NEW")).toMatchObject({
      step: "link",
    });
    await follow({ code: "alice" });
    expect(said().at(-1)).toContain(
      "Which GitHub accounts is this workspace for?",
    );
    expect(await coordinator.getSlackUser("U1")).toMatchObject({
      login: "alice",
    });

    // An organization that already has machines: the team hears which.
    await coordinator.pools.put(
      "beta",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await coordinator.pools.assignOwner("acme", "beta");
    await send("acme and nosuchorg");
    expect(
      said().some(
        (t) =>
          t.includes("linked *acme* (by alice)") &&
          t.includes("It runs on the *beta* pool."),
      ),
    ).toBe(true);
    const lines = said().find((t) => t.includes("nosuchorg"))!;
    expect(lines).toContain("*acme* is linked to this workspace.");
    expect(lines).toContain(
      "I can't find a GitHub organization or account called *nosuchorg*.",
    );
    expect(lines).not.toContain("install Kado on nosuchorg");
  });

  it("links a person's own account, and only theirs", async () => {
    const { slack, dm, said, follow, installedOn } = await setup();
    installedOn.add("alice");
    await slack.oauth({ code: "T0NEW" });
    await follow({ code: "alice" });
    const reply = dm("alice, kay, brandnew");
    (reply.payload as { team_id: string }).team_id = "T0NEW";
    await slack.normalize(reply);
    const lines = said().find((t) =>
      t.includes("is linked to this workspace"),
    )!;
    expect(lines).toContain("*alice* is linked to this workspace.");
    expect(lines).toContain(
      "*alice* is a personal account. To assign issues to Kado, invite *kado-bot* as a collaborator",
    );
    expect(lines).toContain(
      "card moves and board check-ins come with an organization",
    );
    expect(lines).toContain(
      "*kay* is someone's personal account; only kay can link it.",
    );
    // Unsure counts as an organization: its install link still works.
    expect(lines).toContain("install Kado on brandnew");
  });

  it("refuses an organization another workspace has, or that its non-owners name", async () => {
    const { slack, coordinator, dm, said, follow } = await setup();
    await coordinator.putSlackWorkspace("T0OTHER", { owners: [] });
    await coordinator.linkOrg("other", "T0OTHER", "them");
    await slack.oauth({ code: "T0NEW" });
    await follow({ code: "kay" });
    const reply = dm("other, acme");
    (reply.payload as { team_id: string }).team_id = "T0NEW";
    await slack.normalize(reply);
    const lines = said().at(-1)!;
    expect(lines).toContain("*other* belongs to another workspace already.");
    expect(lines).toContain("only one of its owners can link it");
    expect(lines).toContain(
      "Name another organization or account when you're ready.",
    );
    expect(await coordinator.getOnboarding("T0NEW")).toMatchObject({
      step: "orgs",
    });
    await expect(coordinator.linkOrg("other", "T0NEW", "kay")).rejects.toThrow(
      "belongs to another workspace",
    );
  });
});

describe("cancel", () => {
  const started = async () => {
    const s = await setup({ linkedOrgs: ["acme"] });
    await s.coordinator.putSlackUser("U1", "alice");
    await s.coordinator.putSlackUser("UEXT", "kay");
    const request = s.event("fix acme/app");
    const task = (await s.slack.normalize(request))!;
    const { taskId, assignmentId } = await s.coordinator.createTask(task);
    const ts = (request.payload as { event: { ts: string } }).event.ts;
    return { ...s, taskId, assignmentId, ts };
  };

  it("stops the work when the requester says cancel in its thread, and says so", async () => {
    const { slack, coordinator, event, said, assignmentId, ts } =
      await started();
    await slack.normalize(event("cancel", { thread_ts: ts }));
    expect(said().at(-1)).toBe("Stopping.");
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "canceled",
    );
    const outbox = await coordinator.pendingOutbox();
    expect(
      outbox.filter((o) => o.assignmentId === assignmentId).map((o) => o.state),
    ).toContain("canceled");
    await slack.normalize(event("cancel", { thread_ts: ts }));
    expect(said().at(-1)).toBe("Nothing of mine is running here.");
  });

  it("leaves a top-level stop alone: it isn't a reply in any task's thread", async () => {
    const { slack, event, said } = await started();
    await slack.normalize(event("stop"));
    expect(said()).not.toContain("Nothing of mine is running here.");
  });

  it("lets someone else with write access cancel, and nobody without", async () => {
    const s = await started();
    await s.coordinator.putSlackUser("U1", "reader");
    await s.slack.normalize(s.event("cancel", { thread_ts: s.ts, user: "U1" }));
    // U1 asked for it, so they may cancel even after their login changed.
    expect(s.said().at(-1)).toBe("Stopping.");

    const t = await started();
    await t.coordinator.putSlackUser("UEXT", "reader");
    await t.slack.normalize(
      t.event("cancel", { thread_ts: t.ts, user: "UEXT" }),
    );
    expect(t.said().at(-1)).toBe(
      "Only whoever asked for this, or someone who can write to the repository, can stop it.",
    );
  });

  it("cancels from the status message's button", async () => {
    const { slack, coordinator, taskId, assignmentId } = await started();
    const body = `payload=${encodeURIComponent(
      JSON.stringify({
        type: "block_actions",
        trigger_id: "trig1",
        team: { id: TEAM },
        user: { id: "U1" },
        actions: [{ action_id: "kado_cancel", value: taskId }],
      }),
    )}`;
    const { slackSignature } = await import("../src");
    const at = String(Math.floor(NOW / 1000));
    const verified = await new SlackIntegration(
      { signingSecret: "s", clientId: "c", clientSecret: "s" },
      { get: async () => undefined, put: async () => undefined },
      coordinator,
      {} as SlackReplies,
      undefined,
      undefined,
      () => undefined,
      () => new Date(NOW),
    ).verify({
      headers: {
        "x-slack-request-timestamp": at,
        "x-slack-signature": slackSignature("s", at, body),
      },
      body,
    });
    expect("payload" in verified).toBe(true);
    await slack.normalize(verified as IngressEnvelope);
    expect((await coordinator.getAssignment(assignmentId))?.state).toBe(
      "canceled",
    );
  });
});

describe("App Home", () => {
  const opened = (user: string): IngressEnvelope => ({
    source: "slack",
    deliveryId: `home-${user}`,
    receivedAt: "now",
    payload: {
      type: "event_callback",
      event_id: `home-${user}`,
      team_id: TEAM,
      event: { type: "app_home_opened", user, tab: "home" },
    },
  });
  const published = (
    calls: Array<{ method: string; args: Record<string, unknown> }>,
  ) =>
    JSON.stringify(
      calls.filter((c) => c.method === "views.publish").at(-1)?.args.view,
    );

  it("shows a person the work they can see, or asks them to sign in", async () => {
    const { slack, coordinator, calls } = await setup({ linkedOrgs: ["acme"] });
    for (const [repository, title] of [
      ["acme/app", "Visible"],
      ["acme/secret", "Hidden"],
    ]) {
      await coordinator.createTask({
        source: { kind: "operator", deliveryId: title },
        title,
        instructions: "x",
        repository,
      });
    }
    await slack.normalize(opened("U1"));
    expect(published(calls)).toContain("Sign in to GitHub");

    await coordinator.putSlackUser("U1", "alice");
    await slack.normalize(opened("U1"));
    const view = published(calls);
    expect(view).toContain("Visible");
    expect(view).not.toContain("Hidden");
  });
});

describe("Slack and GitHub as one task", () => {
  it("finds the issue a request names", () => {
    expect(
      namedIssue("fix https://github.com/acme/app/issues/12", "acme", "app"),
    ).toBe(12);
    expect(namedIssue("fix acme/app#7 please", "acme", "app")).toBe(7);
    expect(namedIssue("fix #3", "acme", "app")).toBe(3);
    expect(namedIssue("fix other/app#7", "acme", "app")).toBeUndefined();
  });

  it("works on a named issue as that issue, and a second request joins it", async () => {
    const { slack, coordinator, event, said } = await setup({
      linkedOrgs: ["acme"],
    });
    await coordinator.putSlackUser("U1", "alice");
    const task = (await slack.normalize(event("please take acme/app#5")))!;
    expect(task.title).toBe("Fix the login page");
    expect(task.instructions).toContain(
      "GitHub issue acme/app#5: Fix the login page",
    );
    expect(task.instructions).toContain("It breaks on Safari.");
    expect(task.source.context).toMatchObject({
      issueNumber: 5,
      issueNodeId: "I_5",
    });
    const { taskId } = await coordinator.createTask(task);
    expect((await coordinator.openTask("github:I_5"))?.task.taskId).toBe(
      taskId,
    );

    const again = event("can you do acme/app#5?");
    expect(await slack.normalize(again)).toBeUndefined();
    expect(said().at(-1)).toContain(
      "I'm already working on <https://github.com/acme/app/issues/5|acme/app#5>",
    );
    const ts = (again.payload as { event: { ts: string } }).event.ts;
    expect(
      (await coordinator.taskForConversation(`slack:${TEAM}:C1:${ts}`))?.taskId,
    ).toBe(taskId);
  });
});

describe("questions in a thread", () => {
  it("takes a reply in a waiting thread as the answer, and ignores other chatter", async () => {
    const s = await setup({ linkedOrgs: ["acme"] });
    await s.coordinator.putSlackUser("U1", "alice");
    const request = s.event("fix acme/app");
    const { taskId, assignmentId } = await s.coordinator.createTask(
      (await s.slack.normalize(request))!,
    );
    const ts = (request.payload as { event: { ts: string } }).event.ts;
    const reply = (text: string) =>
      s.event(text, {
        type: "message",
        channel_type: "channel",
        thread_ts: ts,
        text,
      });

    // Not waiting: a thread reply without a mention is nobody's business.
    const before = s.calls.length;
    expect(await s.slack.normalize(reply("looks good"))).toBeUndefined();
    expect(s.calls.length).toBe(before);

    // The run stopped to ask and nobody answered in time.
    await s.coordinator.requestCancel(assignmentId);
    await s.coordinator.setTaskWaiting(taskId, {
      assignmentId,
      question: "Which color?",
      hasSession: false,
    });
    expect(await s.slack.normalize(reply("blue"))).toBeUndefined();
    expect(s.said().at(-1)).toBe("Thanks. Picking the work back up.");
    const task = (await s.coordinator.getTask(taskId))!;
    expect(task.waiting).toBeUndefined();
    const next = (await s.coordinator.getAssignment(
      task.assignmentIds.at(-1)!,
    ))!;
    expect(next.resume).toMatchObject({
      question: "Which color?",
      answer: "blue",
    });
  });
});

describe("private beta and the Kado team", () => {
  it("is plain software until there are machines, and tells the team once a day", async () => {
    let routed = 0;
    const { slack, coordinator, event, said, calls } = await setup({
      linkedOrgs: ["acme"],
      pooled: false,
      helper: () => ({
        proposals: {} as Proposals,
        router: async () => {
          routed++;
          return undefined;
        },
        instructions: async () => "",
      }),
    });
    await coordinator.putSlackUser("U1", "alice");
    const toAdmin = () =>
      calls.filter(
        (c) => c.method === "chat.postMessage" && c.args.channel === "CADMIN",
      );
    expect(await slack.normalize(event("fix acme/app"))).toBeUndefined();
    expect(said().at(-1)).toContain(
      "Kado isn't connected to any machines for acme yet",
    );
    expect(said().at(-1)).toContain("Say `help`");
    expect(routed).toBe(0);
    expect(toAdmin()).toHaveLength(1);
    expect(String(toAdmin()[0].args.text)).toContain(
      "kado pool assign acme <pool>",
    );

    await slack.normalize(event("what about now"));
    expect(toAdmin()).toHaveLength(1);
    // The plain parts still work.
    await slack.normalize(event("help"));
    expect(said().at(-1)).toBe(
      "I've let the Kado team know; someone will reply in this thread.",
    );

    await coordinator.pools.put(
      "acme-pool",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await coordinator.pools.assignOwner("acme", "acme-pool");
    expect((await slack.normalize(event("fix acme/app now")))?.kind).toBe(
      "converse",
    );
  });

  it("passes help to the team, and their reply back to the thread", async () => {
    const { slack, coordinator, event, said, calls } = await setup({
      linkedOrgs: ["acme"],
    });
    await coordinator.putSlackUser("U1", "alice");
    const ask = event("help");
    await slack.normalize(ask);
    expect(said().at(-1)).toBe(
      "I've let the Kado team know; someone will reply in this thread.",
    );
    const post = calls
      .filter(
        (c) => c.method === "chat.postMessage" && c.args.channel === "CADMIN",
      )
      .at(-1)!;
    expect(String(post.args.text)).toContain("*alice (GitHub alice)*");
    expect(String(post.args.text)).toContain("<https://slack/");

    // Someone on the team replies in the admin post's thread.
    const adminTs =
      calls.filter((c) => c.method === "chat.postMessage").indexOf(post) + 1;
    const reply = event("Taking a look now.", {
      type: "message",
      channel: "CADMIN",
      channel_type: "channel",
      thread_ts: `1.${adminTs}`,
    });
    expect(await slack.normalize(reply)).toBeUndefined();
    const relayed = calls
      .filter((c) => c.method === "chat.postMessage")
      .at(-1)!;
    expect(relayed.args).toMatchObject({
      channel: "C1",
      thread_ts: (ask.payload as { event: { ts: string } }).event.ts,
      text: "From the Kado team: Taking a look now.",
    });

    // The person answers in their thread: it goes to the team, and Kado
    // doesn't answer it itself, even when it mentions Kado.
    const askTs = (ask.payload as { event: { ts: string } }).event.ts;
    for (const [text, extra] of [
      [
        "I need some help on something",
        { type: "message", channel_type: "channel" },
      ],
      ["@Kado are you there?", {}],
    ] as const) {
      expect(
        await slack.normalize(event(text, { ...extra, thread_ts: askTs })),
      ).toBeUndefined();
      const forwarded = calls
        .filter((c) => c.method === "chat.postMessage")
        .at(-1)!;
      expect(forwarded.args).toMatchObject({
        channel: "CADMIN",
        thread_ts: `1.${adminTs}`,
      });
      expect(String(forwarded.args.text)).toStartWith("*alice:*");
    }
    expect(await coordinator.listAssignments()).toEqual([]);
  });
});

describe("talking with Kado", () => {
  const helper =
    (reply: string) =>
    (
      seen: Array<{
        history: number;
        text: string;
        work?: unknown;
        images?: number;
      }>,
    ) =>
    (): SlackAssistant => ({
      proposals: {} as Proposals,
      router: async (): Promise<ChatModel> => ({
        converse: async () => ({
          message: { role: "assistant", content: [{ text: reply }] },
          stopReason: "end_turn",
        }),
      }),
      instructions: async (context, history, text) => {
        seen.push({
          history: history.length,
          text,
          ...(context.work ? { work: context.work } : {}),
          ...(context.images ? { images: context.images } : {}),
        });
        return `answer: ${text}`;
      },
    });

  it("sends talk to an agent on the workspace's machines, shows it's thinking, and posts the answer", async () => {
    const seen: Array<{ history: number; text: string }> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: helper('{"intent":"talk","tier":"small","reaction":"mag"}')(seen),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    const ask = s.event("can you tidy up our board");
    const turn = (await s.slack.normalize(ask))!;
    const ts = (ask.payload as { event: { ts: string } }).event.ts;
    expect(turn).toMatchObject({
      kind: "converse",
      repository: "acme/_conversation",
      tier: "small",
      instructions: "answer: can you tidy up our board",
      source: {
        context: {
          team: TEAM,
          channel: "C1",
          threadTs: ts,
          messageTs: ts,
          requestedBy: "alice",
        },
      },
    });
    // The router picked a reaction, and a working line goes in the thread.
    expect(
      s.calls.find((c) => c.method === "reactions.add")?.args,
    ).toMatchObject({ channel: "C1", timestamp: ts, name: "mag" });
    const working = s.calls.find(
      (c) =>
        c.method === "chat.postMessage" && /^_.+…_$/.test(String(c.args.text)),
    )!;
    expect(working.args).toMatchObject({ channel: "C1", thread_ts: ts });
    expect(turn.source.context).toMatchObject({ placeholderTs: "1.1" });

    // The run finishes: the answer goes in the thread and the eyes come off.
    const { assignmentId, taskId } = await s.coordinator.createTask(turn);
    const finished = Object.create(s.coordinator) as Coordinator;
    finished.getAssignment = async (id: string) => ({
      ...(await s.coordinator.getAssignment(id))!,
      state: "succeeded",
      currentAttemptId: "att_1",
    });
    finished.getAttempt = async () =>
      ({
        result: { kind: "no_changes", summary: "Which board, **acme/1**?" },
      }) as never;
    const delivery = new SlackDeliveryTarget(
      finished,
      new SlackReplies(s.coordinator, s.store, s.api),
    );
    const record = {
      outboxId: "o1",
      taskId,
      assignmentId,
      state: "succeeded",
      source: turn.source,
      createdAt: "now",
    } as never;
    await delivery.deliver(record);
    await delivery.deliver(record);
    // The working line becomes the answer, once.
    const answers = s.calls.filter(
      (c) => c.args.text === "Which board, *acme/1*?",
    );
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      method: "chat.update",
      args: { channel: "C1", ts: "1.1" },
    });

    // A plain reply in that thread is the next turn, with the conversation so far.
    const next = await s.slack.normalize(
      s.event("acme/1", {
        type: "message",
        channel_type: "channel",
        thread_ts: ts,
        text: "acme/1",
      }),
    );
    expect(next?.kind).toBe("converse");
    // The channel's earlier messages, the question and its answer.
    expect(seen.at(-1)).toEqual({ history: 3, text: "acme/1" });
  });

  it("starts a new thread from what the channel just said", async () => {
    const histories: Array<ReadonlyArray<unknown>> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: () => ({
        proposals: {} as Proposals,
        router: async (): Promise<ChatModel> => ({
          converse: async () => ({
            message: {
              role: "assistant",
              content: [{ text: '{"intent":"talk","tier":"small"}' }],
            },
            stopReason: "end_turn",
          }),
        }),
        instructions: async (_context, history, text) => {
          histories.push(history);
          return text;
        },
      }),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    await s.slack.normalize(s.event("try again"));
    const earlier = JSON.stringify(histories[0]);
    expect(earlier).toContain(
      "alice: <@UBOT> can you double the height of the video?",
    );
    expect(earlier).toContain(
      "in its thread, You (Kado): Sign in with GitHub first.",
    );
    expect(earlier.indexOf("double the height")).toBeLessThan(
      earlier.indexOf("ok signed in"),
    );
  });

  it("stays out of a thread when people are talking to each other", async () => {
    const seen: Array<{ history: number; text: string }> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: helper('{"intent":"talk","tier":"small","needed":false}')(seen),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    const ask = s.event("what's on the board?");
    expect((await s.slack.normalize(ask))?.kind).toBe("converse");
    const ts = (ask.payload as { event: { ts: string } }).event.ts;

    // Not mentioned, and the router says it's not for Kado: no turn.
    const aside = s.event("Kay, can you look at the second one?", {
      type: "message",
      channel_type: "channel",
      thread_ts: ts,
      text: "Kay, can you look at the second one?",
    });
    expect(await s.slack.normalize(aside)).toBeUndefined();
    // Mentioned, it always answers, and knows what was said.
    const mention = await s.slack.normalize(
      s.event("@Kado which one is oldest?", { thread_ts: ts }),
    );
    expect(mention?.kind).toBe("converse");
    // The channel before, the first question and the aside: the aside was kept.
    expect(seen.at(-1)).toEqual({
      history: 3,
      text: "@Kado which one is oldest?",
    });
  });

  it("answers a mention in a followed thread once, though Slack sends it twice", async () => {
    // The router would let a reply nobody addressed to Kado go by.
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: helper('{"intent":"talk","tier":"small","needed":false}')([]),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    const first = s.event("can you tidy up our board");
    const root = (first.payload as { event: { ts: string } }).event.ts;
    expect(await s.slack.normalize(first)).toMatchObject({ kind: "converse" });
    // One reply, as a thread message and as an app_mention.
    const reply = { thread_ts: root, ts: "200.1" };
    const asMessage = s.event("and the labels too", {
      ...reply,
      type: "message",
      channel_type: "channel",
    });
    const asMention = s.event("and the labels too", reply);
    expect(await s.slack.normalize(asMessage)).toMatchObject({
      kind: "converse",
    });
    expect(await s.slack.normalize(asMention)).toBeUndefined();
    // The same event delivered again still goes through.
    expect(await s.slack.normalize(asMessage)).toMatchObject({
      kind: "converse",
    });
  });

  it("shows the agent the conversation's screenshots", async () => {
    const seen: Array<{ history: number; text: string; images?: number }> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: helper('{"intent":"talk","tier":"small"}')(seen),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    const fetched: Array<string> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return new Response("png", { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    try {
      const shot = {
        name: "now.png",
        mimetype: "image/png",
        size: 3,
        url_private: "https://files.slack.com/now.png",
      };
      const own = await s.slack.normalize(
        s.event("what's wrong here?", { files: [shot] }),
      );
      expect(own?.attachments?.map((a) => a.name)).toEqual(["now.png"]);
      expect(seen.at(-1)?.images).toBe(1);
      // In a thread, the thread's images too, newest first.
      const threaded = await s.slack.normalize(
        s.event("still broken", { thread_ts: "99.1", files: [] }),
      );
      expect(threaded?.attachments?.map((a) => a.name)).toEqual([
        "earlier.png",
      ]);
      expect(fetched).toEqual([
        "https://files.slack.com/now.png",
        "https://files.slack.com/earlier.png",
      ]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("takes on work through a ticket, at the routed tier", async () => {
    const seen: Array<{ history: number; text: string; work?: unknown }> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: helper('{"intent":"work","tier":"large"}')(seen),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    // The turn opens the ticket and starts it, with Kado's tools.
    expect(
      await s.slack.normalize(s.event("rewrite login in acme/app")),
    ).toMatchObject({
      kind: "converse",
      repository: "acme/_conversation",
      tier: "large",
    });
    expect(seen.at(-1)).toMatchObject({
      text: "rewrite login in acme/app",
      work: { repository: "acme/app" },
    });
    expect(
      await s.slack.normalize(s.event("fix acme/app with haiku")),
    ).toMatchObject({
      kind: "converse",
      tier: "small",
    });
  });

  /**
   * An assistant that answers turns here: the router says whether a turn
   * needs a machine, and a scripted model works Kado's (fake) tools.
   */
  const answeringHere =
    (opened: Array<string>, called: Array<string>) =>
    (coordinator: Coordinator): SlackAssistant => {
      const tools: Array<Tool> = [
        {
          spec: {
            name: "create_issue",
            description: "open an issue",
            inputSchema: { type: "object" },
          },
          run: async (input, context) => {
            opened.push(`${String(input.title)} for ${context.login}`);
            return { done: "Opened acme/app#42" };
          },
        },
      ];
      let step = 0;
      const model: ChatModel = {
        modelId: "us.anthropic.claude-sonnet-5-5",
        converse: async (request) => {
          const said = JSON.stringify(request.messages);
          called.push(said);
          if (said.includes("test fail")) {
            return {
              message: {
                role: "assistant",
                content: [
                  {
                    toolUse: {
                      toolUseId: "m1",
                      name: "needs_machine",
                      input: { reason: "it means running the tests" },
                    },
                  },
                ],
              },
              stopReason: "tool_use",
              usage: { inputTokens: 1_000, outputTokens: 10 },
            };
          }
          return step++ % 2 === 0
            ? {
                message: {
                  role: "assistant",
                  content: [
                    {
                      toolUse: {
                        toolUseId: "c1",
                        name: "create_issue",
                        input: { repository: "acme/app", title: "X" },
                      },
                    },
                  ],
                },
                stopReason: "tool_use",
                usage: { inputTokens: 1_000, outputTokens: 10 },
              }
            : {
                message: {
                  role: "assistant",
                  content: [
                    { text: "Done: **acme/app#42** is in the Fridge." },
                  ],
                },
                stopReason: "end_turn",
                usage: { inputTokens: 1_000, outputTokens: 10 },
              };
        },
      };
      const turns = new CoordinatorTurns({
        coordinator,
        tools,
        model: async () => model,
        system: async () => "You are Kado.",
      });
      return {
        proposals: {} as Proposals,
        router: async (): Promise<ChatModel> => ({
          converse: async (request) => ({
            message: {
              role: "assistant",
              content: [
                {
                  text: JSON.stringify(request.messages).includes("logs")
                    ? '{"intent":"talk","tier":"medium","machine":true}'
                    : '{"intent":"talk","tier":"small","machine":false}',
                },
              ],
            },
            stopReason: "end_turn",
          }),
        }),
        instructions: async (_context, _history, text) => `answer: ${text}`,
        answer: (args) => turns.answer(args),
      };
    };

  it("answers a turn that needs only Kado's tools here, with no machine", async () => {
    const opened: Array<string> = [];
    const called: Array<string> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: answeringHere(opened, called),
    });
    await s.coordinator.putSlackUser("U1", "alice");
    const ask = s.event("create a card in the Fridge for X");
    const ts = (ask.payload as { event: { ts: string } }).event.ts;
    expect(await s.slack.normalize(ask)).toBeUndefined();
    // No work for a machine; the tool ran as the person who asked.
    expect(await s.coordinator.listAssignments()).toEqual([]);
    expect(opened).toEqual(["X for alice"]);
    // The working line becomes the answer, in Slack's markdown.
    expect(s.calls.find((c) => c.method === "chat.update")?.args).toMatchObject(
      {
        channel: "C1",
        ts: "1.1",
        text: "Done: *<https://github.com/acme/app/issues/42|acme/app#42>* is in the Fridge.",
      },
    );
    expect(s.said().join("\n")).not.toContain("Starting a machine");
    // The conversation keeps it, so the next turn sees it.
    const chat = await s.coordinator.getChat(
      conversationOf({ team: TEAM, channel: "C1", threadTs: ts }),
    );
    expect(chat?.messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ text: "Done: **acme/app#42** is in the Fridge." }],
    });
    expect((await s.coordinator.orgSpend("acme")).runs).toBe(1);

    // The same event again doesn't run the turn twice.
    expect(await s.slack.normalize(ask)).toBeUndefined();
    expect(opened).toHaveLength(1);

    // A reply the model finds needs a checkout goes to a machine, with why.
    const handed = await s.slack.normalize(
      s.event("why does this test fail on main?", { thread_ts: ts }),
    );
    expect(handed).toMatchObject({
      kind: "converse",
      repository: "acme/_conversation",
      source: { context: { machineReason: "it means running the tests" } },
    });
    expect(handed?.instructions).toContain(
      "handed it to you because it means running the tests",
    );
    // The model saw the conversation so far, the answer included.
    expect(called.at(-1)).toContain("is in the Fridge");

    // One the router says needs a machine never runs here.
    const before = called.length;
    expect(
      await s.slack.normalize(
        s.event("read the build logs and fix it", { thread_ts: ts }),
      ),
    ).toMatchObject({ kind: "converse" });
    expect(called).toHaveLength(before);
  });

  it("answers nobody who hasn't signed in, here or on a machine", async () => {
    const opened: Array<string> = [];
    const called: Array<string> = [];
    const s = await setup({
      linkedOrgs: ["acme"],
      helper: answeringHere(opened, called),
    });
    expect(
      await s.slack.normalize(s.event("create a card in the Fridge for X")),
    ).toBeUndefined();
    expect(called).toEqual([]);
    expect(opened).toEqual([]);
    expect(s.said().at(-1)).toContain("sign in to GitHub");
  });
});
