import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, PoolSettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  forSlack,
  linkRefs,
  refsToFix,
  unlinkedRefs,
  loginMentions,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  IntegrationRegistry,
  LOCAL_AWS_CONFIG,
  namedRepositories,
  Router,
  SlackDeliveryTarget,
  SlackIntegration,
  SlackReplies,
  slackSignature,
  startDynamoDbLocal,
  verifySlackSignature,
  type DynamoDbLocal,
  type GitHubApp,
  type GitHubCheckFixes,
  type GitHubPublisher,
  type IngressEnvelope,
  type SlackApi,
  type SlackInstall,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const SECRET = "signing-secret";
const NOW = Date.parse("2026-10-27T20:00:00.000Z");
const TEAM = "T0OHI";

const signed = (body: string, at = NOW / 1000) => ({
  "x-slack-request-timestamp": String(Math.floor(at)),
  "x-slack-signature": slackSignature(SECRET, String(Math.floor(at)), body),
});

describe("assistant messages for Slack", () => {
  it("links titles that hold brackets, with or without Slack's angle brackets", () => {
    expect(
      forSlack(
        "See [[Alpha] Prepare the release](<https://github.com/a/b/issues/1>) and [[Demo] Script](https://github.com/a/b/issues/2).",
      ),
    ).toBe(
      "See <https://github.com/a/b/issues/1|[Alpha] Prepare the release> and <https://github.com/a/b/issues/2|[Demo] Script>.",
    );
  });

  it("mentions a GitHub login written as a Slack mention, or names it plainly", () => {
    const text = "<@drake>'s cards and <@lena>'s, with <@UKAREN001|Karen>.";
    expect(loginMentions(text)).toEqual(["drake", "lena"]);
    expect(forSlack(text, new Map([["drake", "UDRAKE001"]]))).toBe(
      "<@UDRAKE001>'s cards and lena's, with <@UKAREN001|Karen>.",
    );
  });

  it("links issue and PR references", () => {
    expect(forSlack("Karen, mercuryco/mercury#31 is green.")).toBe(
      "Karen, <https://github.com/mercuryco/mercury/issues/31|mercuryco/mercury#31> is green.",
    );
    // A bare number links only when the repository is known.
    expect(linkRefs("PR #31 and #12.", "acme/app")).toBe(
      "PR <https://github.com/acme/app/issues/31|#31> and <https://github.com/acme/app/issues/12|#12>.",
    );
    expect(linkRefs("PR #31.")).toBe("PR #31.");
    // Links, URLs, code and channels stay as they are.
    for (const kept of [
      "<https://github.com/acme/app/pull/5|acme/app#5>",
      "https://github.com/acme/app/issues/5#issuecomment-1",
      "run `git log acme/app#5`",
      "see #general and &#123;",
    ]) {
      expect(linkRefs(kept, "acme/app")).toBe(kept);
    }
    expect(
      forSlack("[Fix it](https://github.com/acme/app/issues/5) (acme/app#5)"),
    ).toBe(
      "<https://github.com/acme/app/issues/5|Fix it> (<https://github.com/acme/app/issues/5|acme/app#5>)",
    );
  });

  it("links repo#N for one workspace repository, not an unknown or ambiguous one", () => {
    const repositories = ["acme/web", "acme/api", "other/api"];
    const link = (text: string) => forSlack(text, new Map(), { repositories });
    expect(link("see web#9 and Web#10")).toBe(
      "see <https://github.com/acme/web/issues/9|acme/web#9> and <https://github.com/acme/web/issues/10|acme/web#10>",
    );
    expect(link("see api#9 and gadgets#38")).toBe("see api#9 and gadgets#38");
    expect(
      forSlack("#5 and acme/web#6", new Map(), { repository: "acme/web" }),
    ).toBe(
      "<https://github.com/acme/web/issues/5|#5> and <https://github.com/acme/web/issues/6|acme/web#6>",
    );
  });

  it("finds references that are still plain text, once per conversation", () => {
    expect(
      unlinkedRefs(
        "#101, api#9 and <https://x/1|a/b#1> `#5` https://github.com/a/b/issues/2#x &#123;",
      ),
    ).toEqual(["#101", "api#9"]);
    expect(refsToFix("k", "PR #1")).toEqual(["#1"]);
    expect(refsToFix("k", "PR #1")).toEqual([]);
    expect(refsToFix("k", "PR #1")).toEqual(["#1"]);
    expect(refsToFix("k", "all linked")).toEqual([]);
  });

  it("uses one bullet style and Slack bold", () => {
    expect(forSlack("- **Done.** All good\n  - nested\n• already")).toBe(
      "• *Done.* All good\n  • nested\n• already",
    );
  });
});

describe("Slack signatures", () => {
  const body = '{"type":"event_callback"}';
  it("accepts a fresh, correct signature", () => {
    expect(() =>
      verifySlackSignature(SECRET, signed(body), body, NOW / 1000),
    ).not.toThrow();
  });
  it("refuses a stale or tampered request", () => {
    expect(() =>
      verifySlackSignature(
        SECRET,
        signed(body, NOW / 1000 - 600),
        body,
        NOW / 1000,
      ),
    ).toThrow("stale");
    expect(() =>
      verifySlackSignature(SECRET, signed(body), body + " ", NOW / 1000),
    ).toThrow("bad Slack signature");
    expect(() =>
      verifySlackSignature(
        SECRET,
        {
          "x-slack-request-timestamp": "not-a-number",
          "x-slack-signature": "v0=deadbeef",
        },
        body,
        NOW / 1000,
      ),
    ).toThrow("stale");
  });
});

describe("repositories a request names", () => {
  it("finds links and bare owner/repo, but not paths with dots", () => {
    expect(
      namedRepositories(
        "fix <https://github.com/acme/app|acme/app> and also widgets/site.",
      ).map((r) => `${r.owner}/${r.repo}:${r.linked}`),
    ).toEqual(["acme/app:true", "acme/app:false", "widgets/site:false"]);
  });
});

interface Call {
  method: string;
  args: Record<string, unknown>;
}

const setup = async () => {
  const tableName = `kado-slack-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  let now = new Date(NOW);
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    ),
    now: () => now,
  });
  await coordinator.putSlackWorkspace(TEAM, { owners: ["acme"] });
  // Machines to work on; without them Kado only gives plain replies.
  await coordinator.pools.put(
    "acme",
    PoolSettings.parse({ mode: "on-demand" }),
  );
  await coordinator.pools.assignOwner("acme", "acme");

  const calls: Array<Call> = [];
  const users: Record<string, Record<string, unknown>> = {
    U1: { id: "U1", team_id: TEAM, profile: { display_name: "alice" } },
    UGUEST: { id: "UGUEST", team_id: TEAM, is_restricted: true },
    UOTHER: { id: "UOTHER", team_id: "T0OTHER" },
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
      if (method === "conversations.info") {
        // C9 is shared with T0OTHER, which hosts it; Kado is in it on both sides.
        return args.channel === "C9"
          ? {
              channel: {
                is_member: true,
                is_ext_shared: true,
                conversation_host_id: "T0OTHER",
              },
            }
          : { channel: { is_member: true } };
      }
      if (method === "chat.postMessage") return { ts: `1.${++ts}` };
      if (method === "oauth.v2.access") {
        return {
          access_token: "xoxb-new",
          bot_user_id: "UBOT",
          app_id: "A1",
          team: { id: String(args.code), name: "Somewhere" },
        };
      }
      return {};
    },
  } as unknown as SlackApi;

  const installs = new Map<string, SlackInstall>([
    [
      TEAM,
      {
        team: TEAM,
        botToken: "xoxb-1",
        botUserId: "UBOT",
        installedAt: "2026-10-27",
      },
    ],
  ]);
  const store = {
    get: async (team: string) => installs.get(team),
    put: async (install: SlackInstall) => {
      installs.set(install.team, install);
    },
  };
  const github = {
    servesRepository: (owner: string) =>
      ["acme", "other"].includes(owner.toLowerCase()),
    installationFor: async () => 42,
    request: async () => ({ default_branch: "main" }),
  } as unknown as GitHubApp;
  const replies = new SlackReplies(coordinator, store, api);
  const slack = new SlackIntegration(
    { signingSecret: SECRET, clientId: "c", clientSecret: "s" },
    store,
    coordinator,
    replies,
    github,
    api,
    () => undefined,
    () => new Date(NOW),
  );
  let n = 0;
  const event = (
    text: string,
    extra: Record<string, unknown> = {},
  ): IngressEnvelope => ({
    source: "slack",
    deliveryId: `Ev${++n}`,
    receivedAt: "now",
    payload: {
      type: "event_callback",
      event_id: `Ev${n}`,
      team_id: TEAM,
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
  const posts = () =>
    calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args);
  return {
    coordinator,
    slack,
    replies,
    calls,
    posts,
    event,
    installs,
    api,
    store,
    users,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
};

describe("Slack requests", () => {
  it("answers Slack's URL check and queues events with a 200", async () => {
    const { slack, coordinator } = await setup();
    const queued: Array<IngressEnvelope> = [];
    const router = new Router({
      coordinator,
      adminToken: async () => "x",
      integrations: new IntegrationRegistry([slack]),
      ingressQueue: { send: async (e) => void queued.push(e) },
    });
    const check = '{"type":"url_verification","challenge":"abc"}';
    expect(
      await router.handle({
        method: "POST",
        path: "/v1/ingress/slack",
        headers: signed(check),
        body: check,
      }),
    ).toEqual({ status: 200, body: { challenge: "abc" } });
    const ev = '{"type":"event_callback","event_id":"Ev9","team_id":"T0OHI"}';
    expect(
      (
        await router.handle({
          method: "POST",
          path: "/v1/ingress/slack",
          headers: signed(ev),
          body: ev,
        })
      ).status,
    ).toBe(200);
    expect(queued.map((e) => e.deliveryId)).toEqual(["Ev9"]);
  });

  it("turns a mention naming a repository into a task in its thread", async () => {
    const { slack, coordinator, event } = await setup();
    const task = await slack.normalize(
      event("fix the README in acme/app with codex"),
    );
    expect(task).toMatchObject({
      repository: "acme/app",
      baseRef: "main",
      agentProfile: "codex",
      title: "fix the README in acme/app with codex",
      source: {
        kind: "slack",
        context: {
          team: TEAM,
          channel: "C1",
          slackUser: "U1",
          requestedIn: "in Slack by alice",
          installationId: 42,
          owner: "acme",
          repo: "app",
          defaultBranch: "main",
        },
      },
    });
    expect(task!.instructions).toContain(
      "Slack request for acme/app from alice",
    );
    expect(task!.instructions).toContain("PR title:");
    // Slack retries the same event; the task is made once.
    const first = await coordinator.createTask(task!);
    const again = await coordinator.createTask(task!);
    expect(again).toMatchObject({ duplicate: true, taskId: first.taskId });
  });

  it("uses the channel's default, and DMs count too", async () => {
    const { slack, coordinator, event } = await setup();
    await coordinator.putSlackChannel(TEAM, "C1", { repository: "acme/site" });
    expect((await slack.normalize(event("tidy the footer")))?.repository).toBe(
      "acme/site",
    );
    const dm = event("tidy the header", {
      type: "message",
      channel_type: "im",
      channel: "D1",
    });
    await coordinator.putSlackChannel(TEAM, "D1", { repository: "acme/site" });
    expect((await slack.normalize(dm))?.repository).toBe("acme/site");
  });

  it("ignores bots, guests, other workspaces' people and workspaces it doesn't serve", async () => {
    const { slack, event, posts } = await setup();
    expect(
      await slack.normalize(event("x acme/app", { bot_id: "B1" })),
    ).toBeUndefined();
    expect(
      await slack.normalize(event("x acme/app", { user: "UGUEST" })),
    ).toBeUndefined();
    expect(
      await slack.normalize(event("x acme/app", { user: "UOTHER" })),
    ).toBeUndefined();
    const elsewhere = event("x acme/app");
    (elsewhere.payload as { team_id: string }).team_id = "T0NOPE";
    expect(await slack.normalize(elsewhere)).toBeUndefined();
    expect(posts()).toEqual([]);
  });

  it("answers in a shared channel for the workspace that hosts it, whoever's install got the message", async () => {
    const { slack, coordinator, event, installs } = await setup();
    await coordinator.putSlackWorkspace("T0OTHER", { owners: ["other"] });
    await coordinator.pools.put(
      "other",
      PoolSettings.parse({ mode: "on-demand" }),
    );
    await coordinator.pools.assignOwner("other", "other");
    installs.set("T0OTHER", {
      team: "T0OTHER",
      botToken: "xoxb-2",
      botUserId: "UBOT2",
      installedAt: "2026-10-27",
    });
    // Slack delivered it through TEAM's install, from T0OTHER's person, in
    // T0OTHER's channel.
    const task = await slack.normalize(
      event("fix the README in other/app", { user: "UOTHER", channel: "C9" }),
    );
    expect(task).toMatchObject({
      repository: "other/app",
      source: { context: { team: "T0OTHER", channel: "C9" } },
    });
    // An unshared channel stays with the install that got it.
    expect(
      (await slack.normalize(event("fix the README in acme/app")))?.source
        .context,
    ).toMatchObject({ team: TEAM, channel: "C1" });
  });

  it("won't work on another owner's repository, and asks when none is named", async () => {
    const { slack, event, posts } = await setup();
    const other = event("fix https://github.com/other/app please");
    expect(await slack.normalize(other)).toBeUndefined();
    expect(await slack.normalize(other)).toBeUndefined();
    expect(await slack.normalize(event("fix the build"))).toBeUndefined();
    expect(posts().map((p) => p.text)).toEqual([
      "I can't work on other/app from here.",
      "Which repository? Name it as owner/repo, or ask whoever runs Kado to set a default for this channel.",
    ]);
    expect(posts()[0]).toMatchObject({ channel: "C1", thread_ts: "100.1" });
  });

  it("lists only this workspace's work when asked", async () => {
    const { slack, coordinator, event, posts } = await setup();
    const task = (repository: string, title: string) =>
      coordinator.createTask({
        source: { kind: "operator", deliveryId: title },
        title,
        instructions: "x",
        repository,
      });
    await task("acme/app", "Mine");
    await task("other/app", "Theirs");
    expect(
      await slack.normalize(event("what are you working on?")),
    ).toBeUndefined();
    expect(posts().at(-1)?.text).toBe("• *acme/app*: Mine (queued)");
  });
});

describe("Slack installs", () => {
  it("keeps a served workspace's token and refuses others", async () => {
    const { slack, installs } = await setup();
    const refused = await slack.oauth({ code: "T0NOPE" });
    expect(refused.status).toBe(403);
    expect(String(refused.body)).toContain("isn't set up for Somewhere");
    expect(installs.has("T0NOPE")).toBe(false);

    installs.delete(TEAM);
    const ok = await slack.oauth({ code: TEAM });
    expect(ok).toMatchObject({
      status: 302,
      headers: {
        location: `https://slack.com/app_redirect?app=A1&team=${TEAM}`,
      },
    });
    expect(installs.get(TEAM)?.botToken).toBe("xoxb-new");
  });
});

describe("Slack status", () => {
  it("posts one status in the thread, edits it, and links the PR", async () => {
    const { slack, coordinator, event, calls, replies } = await setup();
    const input = (await slack.normalize(event("fix acme/app")))!;
    const { taskId, assignmentId } = await coordinator.createTask(input);
    let published = 0;
    const github = {
      app: { servesRepository: () => true } as unknown as GitHubApp,
      publisher: {
        withBrowserSecrets: async <T>(
          _o: string,
          _a: unknown,
          work: () => Promise<T>,
        ) => work(),
        settleSteering: async () => undefined,
        publish: async () => {
          published++;
          await coordinator.setTaskReply(
            taskId,
            "pullRequestUrl",
            "https://github.com/acme/app/pull/7",
            { pullRequestNumber: 7 },
          );
          return { number: 7, html_url: "https://github.com/acme/app/pull/7" };
        },
      } as unknown as GitHubPublisher,
      fixes: {} as GitHubCheckFixes,
    };
    const target = new SlackDeliveryTarget(coordinator, replies, github);
    const record = (state: string) => ({
      outboxId: state,
      taskId,
      assignmentId,
      state,
      source: input.source,
      createdAt: "now",
      ...(state === "running" ? { detail: { machineName: "pool-1" } } : {}),
    });

    await target.deliver(record("queued") as never);
    await target.deliver(record("running") as never);
    const sent = calls.filter((c) =>
      ["chat.postMessage", "chat.update"].includes(c.method),
    );
    expect(sent.map((c) => c.method)).toEqual([
      "chat.postMessage",
      "chat.update",
    ]);
    expect(sent[0].args).toMatchObject({ channel: "C1", thread_ts: "100.1" });
    expect(sent[1].args.text).toBe("Working on this in acme/app on pool-1.");

    // Finished, as a worker would leave it, with changes.
    const finished = Object.create(coordinator) as typeof coordinator;
    finished.getAssignment = async (id: string) => ({
      ...(await coordinator.getAssignment(id))!,
      state: "succeeded",
      currentAttemptId: "att_1",
    });
    finished.getAttempt = async () =>
      ({
        assignmentId,
        attemptId: "att_1",
        changesRef: "ref",
        result: { kind: "changes", summary: "Fixed the README." },
      }) as never;
    const done = new SlackDeliveryTarget(finished, replies, github);
    await done.deliver(record("succeeded") as never);
    expect(published).toBe(1);
    const last = calls.filter((c) => c.method === "chat.update").at(-1)!;
    expect(String(last.args.text)).toStartWith(
      "Opened draft <https://github.com/acme/app/pull/7|PR #7>. *Not validated:*",
    );
    expect(String(last.args.text)).toContain("> Fixed the README.");

    // A later check result rewrites the first line and keeps the rest.
    const task = (await coordinator.getTask(taskId))!;
    expect(await replies.setStatusLine(task, "PR #7 is validated.")).toBe(true);
    const latest = calls.filter((c) => c.method === "chat.update").at(-1)!;
    expect(latest.args.text).toBe(
      "<https://github.com/acme/app/pull/7|PR #7> is validated.\n\n> Fixed the README.",
    );
  });
});

describe("Slack steering", () => {
  const running = async (steering: boolean) => {
    const s = await setup();
    const made = await s.slack.normalize(s.event("fix the README in acme/app"));
    // Not a pool's repository, so a laptop takes it.
    const task = await s.coordinator.createTask({
      ...made!,
      repository: "elsewhere/app",
    });
    const { code } = await s.coordinator.createGrant();
    const { token } = await s.coordinator.enroll({
      grant: code,
      machineName: "laptop",
      platform: "darwin",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    const worker = await s.coordinator.authenticateWorker(token);
    const claim = await s.coordinator.claim(worker, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: true,
    });
    const lease = {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
    };
    await s.coordinator.start(worker, task.assignmentId, {
      ...lease,
      ...(steering ? { steering } : {}),
    });
    const said = (text: string, user = "U1") =>
      s.slack.normalize(
        s.event(text, { thread_ts: "100.1", user, ts: `200.${text.length}` }),
      );
    return { ...s, task, worker, lease, said };
  };

  it("passes the asker's message to the running agent and says so", async () => {
    const s = await running(true);
    expect(await s.said("use the existing helper")).toBeUndefined();
    expect(s.posts().at(-1)?.text).toContain("Passed on");
    const beat = await s.coordinator.heartbeat(
      s.worker,
      s.task.assignmentId,
      s.lease,
    );
    expect(beat.steering).toEqual([
      expect.objectContaining({ body: "use the existing helper" }),
    ]);
  });

  it("queues it as feedback for an agent without hooks, and says so", async () => {
    const s = await running(false);
    await s.said("skip the docs");
    expect(s.posts().at(-1)?.text).toContain("kept it as feedback");
  });

  it("takes a message while the run is still queued, without telling anyone to cancel", async () => {
    const s = await setup();
    const made = await s.slack.normalize(s.event("fix the README in acme/app"));
    const task = await s.coordinator.createTask({
      ...made!,
      repository: "elsewhere/app",
    });
    await s.slack.normalize(
      s.event("use the existing helper", { thread_ts: "100.1", ts: "200.9" }),
    );
    expect(s.posts().at(-1)?.text).toContain("Passed on");
    expect(s.posts().at(-1)?.text).not.toContain("cancel");
    expect(
      (await s.coordinator.getAssignment(task.assignmentId))?.steering,
    ).toEqual([expect.objectContaining({ body: "use the existing helper" })]);
  });

  it("refuses someone who didn't ask for the work and can't write to its repository", async () => {
    const s = await running(true);
    s.users.U2 = { id: "U2", team_id: TEAM, profile: { display_name: "eve" } };
    await s.said("skip the docs", "U2");
    expect(s.posts().at(-1)?.text).toContain("Only whoever asked");
    expect(
      (await s.coordinator.getAssignment(s.task.assignmentId))?.steering,
    ).toBeUndefined();
  });

  it("posts a top-level channel notice when installed and returns false otherwise", async () => {
    const s = await setup();
    expect(
      await s.replies.notifyChannel(TEAM, "C_ENG", "Fix card opened"),
    ).toBe(true);
    expect(s.posts()).toEqual([{ channel: "C_ENG", text: "Fix card opened" }]);
    expect(await s.replies.notifyChannel("T_MISSING", "C_ENG", "ignored")).toBe(
      false,
    );
  });

  it("answers a reconciliation_required wait after lease expiry from the Slack thread", async () => {
    const s = await setup();
    const { code } = await s.coordinator.createGrant();
    const { token } = await s.coordinator.enroll({
      grant: code,
      machineName: "laptop",
      platform: "darwin",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.1.0", adapters: {} },
    });
    const w = await s.coordinator.authenticateWorker(token);
    const made = await s.slack.normalize(s.event("fix the README in acme/app"));
    const task = await s.coordinator.createTask({
      ...made!,
      repository: "elsewhere/app",
    });
    const claimed = await s.coordinator.claim(w, {
      capabilities: ["coding"],
      profiles: [],
      repositories: [],
      anyRepository: true,
    });
    const lease = {
      attemptId: claimed.lease!.attemptId,
      generation: claimed.lease!.generation,
    };
    await s.coordinator.start(w, task.assignmentId, lease);
    await s.coordinator.wait(w, task.assignmentId, {
      ...lease,
      question: "Which target?",
    });
    s.advance(10 * 60_000);
    await s.coordinator.expireLeases();

    s.users.U2 = { id: "U2", team_id: TEAM, profile: { display_name: "eve" } };
    await s.slack.normalize(
      s.event("staging", { user: "U2", thread_ts: "100.1", ts: "200.8" }),
    );
    expect(s.posts().at(-1)?.text).toContain("Only whoever asked");

    await s.slack.normalize(
      s.event("production", { thread_ts: "100.1", ts: "200.9" }),
    );
    expect(s.posts().at(-1)?.text).toContain("Thanks, carrying on.");
    expect((await s.coordinator.getAssignment(task.assignmentId))?.answer).toBe(
      "production",
    );
  });

  it("retains both concurrent keepLine messages when chat OCC retries on conflict", async () => {
    const tableName = `kado-slack-occ-${++tableCount}`;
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
    const conversation = `${TEAM}:C1:100.1`;
    await coordinator.putChat(
      conversation,
      [{ role: "user", content: [{ text: "alice: initial" }] }],
      "U1",
    );

    let firstReadCount = 0;
    const bothRead = Promise.withResolvers<void>();
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const res = await next(args);
        if (
          (context.commandName === "GetCommand" ||
            context.commandName === "GetItemCommand") &&
          JSON.stringify(args.input).includes(`CHAT#${conversation}`)
        ) {
          firstReadCount += 1;
          if (firstReadCount === 2) {
            bothRead.resolve();
          }
          if (firstReadCount <= 2) {
            await bothRead.promise;
          }
        }
        return res;
      },
      { step: "initialize", name: "sync-two-keepLine-reads" },
    );

    const keep = (name: string, text: string) =>
      coordinator.updateChat(
        conversation,
        (chat) =>
          chat
            ? [
                ...chat.messages,
                { role: "user", content: [{ text: `${name}: ${text}` }] },
              ]
            : undefined,
        "U1",
      );

    await Promise.all([keep("bob", "first"), keep("carol", "second")]);

    const saved = await coordinator.getChat(conversation);
    const texts = (saved?.messages ?? []).map((m) => {
      const block = m.content[0];
      return block && "text" in block ? block.text : undefined;
    });
    expect(texts).toContain("alice: initial");
    expect(texts).toContain("bob: first");
    expect(texts).toContain("carol: second");
    expect(texts).toHaveLength(3);
  });
});
