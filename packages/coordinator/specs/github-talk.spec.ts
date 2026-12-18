import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, PoolSettings } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  GitHubDeliveryTarget,
  GitHubIntegration,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
  type ChatModel,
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

const routerSaying = (intent: string): ChatModel => ({
  converse: async () => ({
    message: {
      role: "assistant",
      content: [{ text: JSON.stringify({ intent, tier: "small" }) }],
    },
    stopReason: "end_turn",
  }),
});

const setup = async (intent: string) => {
  const tableName = `kado-github-talk-${++tables}`;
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
  await coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
  await coordinator.linkOrg("acme", "T1", "dana");
  await coordinator.pools.put(
    "acme",
    PoolSettings.parse({ mode: "on-demand" }),
  );
  await coordinator.pools.assignOwner("acme", "acme");
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const app = {
    accountLogin: "kado",
    botLogin: "kado-test[bot]",
    serves: () => true,
    servesRepository: () => true,
    status: async () => 204,
    request: async (
      _id: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      requests.push({ method, path, body });
      if (
        method === "GET" &&
        /\/(reviews|pulls\/\d+\/comments|commits)\?/.test(path)
      ) {
        return [];
      }
      if (method === "GET" && path.includes("/comments?per_page=100")) {
        return [
          { user: { login: "dana" }, body: "Is this still broken?" },
          { user: { login: "kado-test[bot]" }, body: "I'll look." },
        ];
      }
      if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
        return {
          title: "Tidy up",
          html_url: "https://github.com/acme/app/pull/5",
          head: { sha: "c".repeat(40), ref: "tidy" },
          base: { ref: "main" },
        };
      }
      if (method === "GET" && path.includes("/files?")) return [];
      if (method === "GET" && path === "/repos/acme/app") {
        return {
          id: 1,
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        };
      }
      if (method === "GET" && path === "/repos/acme/app/issues/9") {
        return {
          node_id: "I_9",
          number: 9,
          title: "Login is broken",
          body: "It 500s.",
          html_url: "https://github.com/acme/app/issues/9",
          state: "open",
        };
      }
      return { id: 1 };
    },
    graphql: async () => ({ repository: { pullRequest: null } }),
    installationFor: async () => 1,
    requestRendered: async (_id: number, path: string) =>
      path.endsWith("/comments?per_page=100")
        ? []
        : {
            body_html:
              '<img src="https://private-user-images.githubusercontent.com/1/500.png?jwt=t">',
          },
  } as unknown as GitHubApp;
  const prompts: Array<string> = [];
  const feedback: Array<string> = [];
  const integration = new GitHubIntegration(
    app,
    "s",
    () => {},
    undefined,
    {
      onEvent: async () => {},
      followUps: {
        // Kado's own PRs take feedback; others don't.
        onFeedback: async (
          repository: string,
          number: number,
          _i: number,
          f: { body: string },
        ) => {
          if (!(await coordinator.getPullRequest(repository, number))) {
            return false;
          }
          feedback.push(f.body);
          return true;
        },
      },
    } as never,
    undefined,
    undefined,
    coordinator,
    {
      router: async () => routerSaying(intent),
      instructions: async (_context, history, text) => {
        const prompt = [
          ...history.map((m) => JSON.stringify(m.content)),
          text,
        ].join("\n");
        prompts.push(prompt);
        return prompt;
      },
    },
  );
  const mention = (body: string, extra: Record<string, unknown> = {}) => ({
    source: "github",
    deliveryId: `d-${Math.random()}`,
    receivedAt: "t",
    payload: {
      event: "issue_comment",
      body: {
        action: "created",
        installation: { id: 1 },
        repository: {
          id: 1,
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        },
        sender: { login: "dana", type: "User" },
        issue: {
          node_id: "I_9",
          number: 9,
          title: "Login is broken",
          body: "It 500s.",
          html_url: "https://github.com/acme/app/issues/9",
          state: "open",
          ...extra,
        },
        comment: { id: 77, body },
      },
    },
  });
  /** A new issue whose body says `body`. */
  const opened = (body: string, extra: Record<string, unknown> = {}) => {
    const event = mention("", extra);
    const payload = event.payload as unknown as {
      event: string;
      body: Record<string, unknown>;
    };
    payload.event = "issues";
    payload.body.action = "opened";
    delete payload.body.comment;
    payload.body.issue = { ...(payload.body.issue as object), body };
    return event;
  };
  return {
    coordinator,
    integration,
    requests,
    prompts,
    mention,
    opened,
    app,
    feedback,
  };
};

describe("talking on GitHub", () => {
  it("answers a question in a comment instead of starting work", async () => {
    const s = await setup("talk");
    const task = await s.integration.normalize(
      s.mention("@kado did you see my reply above?") as never,
    );
    expect(task).toMatchObject({
      kind: "converse",
      repository: "acme/_conversation",
      source: {
        context: { surface: "github", issueNumber: 9, requestedBy: "dana" },
      },
    });
    // Seen, the way a person shows it.
    expect(s.requests).toContainEqual({
      method: "POST",
      path: "/repos/acme/app/issues/comments/77/reactions",
      body: { content: "eyes" },
    });
    // A conversation never takes over the issue's pointer to its work.
    expect(
      (task as { source: { context: Record<string, unknown> } }).source.context
        .issueNodeId,
    ).toBeUndefined();
    expect(s.prompts[0]).toContain("Is this still broken?");
    expect(s.prompts[0]).toContain("@dana: @kado did you see my reply above?");
  });

  it("answers a question in a new issue, and starts work on a request", async () => {
    const talk = await setup("talk");
    expect(
      await talk.integration.normalize(
        talk.opened("@kado is this a known bug?") as never,
      ),
    ).toMatchObject({ kind: "converse", repository: "acme/_conversation" });
    expect(talk.requests).toContainEqual({
      method: "POST",
      path: "/repos/acme/app/issues/9/reactions",
      body: { content: "eyes" },
    });
    expect(talk.prompts[0]).toContain("@dana: @kado is this a known bug?");
    const work = await setup("work");
    expect(
      await work.integration.normalize(
        work.opened("@kado please fix the login") as never,
      ),
    ).toMatchObject({ repository: "acme/app", title: "Login is broken" });
  });

  it("starts work when it's plainly asked for, and only talks on PRs", async () => {
    const work = await setup("work");
    expect(
      await work.integration.normalize(
        work.mention("@kado please fix this") as never,
      ),
    ).toMatchObject({ repository: "acme/app", title: "Login is broken" });
    const pr = await setup("work");
    expect(
      await pr.integration.normalize(
        pr.mention("@kado fix this", { pull_request: {} }) as never,
      ),
    ).toMatchObject({ kind: "converse" });
  });

  it("talks on Kado's own PR, unless it's waiting for an answer there", async () => {
    const s = await setup("talk");
    const { taskId } = await s.coordinator.createTask({
      source: { kind: "github", deliveryId: "d-work" },
      title: "Fix it",
      instructions: "Fix it.",
      repository: "acme/app",
    });
    await s.coordinator.putPullRequest({
      repository: "acme/app",
      number: 9,
      taskId,
      installationId: 1,
    });
    const onPr = (body: string) => s.mention(body, { pull_request: {} });
    expect(
      await s.integration.normalize(onPr("@kado why this approach?") as never),
    ).toMatchObject({ kind: "converse" });
    await s.coordinator.updatePullRequest("acme/app", 9, {
      followUp: { pending: [], runs: 1, waiting: true },
    });
    // Waiting: the reply is the answer, so it isn't taken as talk.
    expect(
      await s.integration.normalize(
        onPr("@kado use tailspin/gadgets") as never,
      ),
    ).toBeUndefined();
    expect(s.feedback).toEqual(["@kado use tailspin/gadgets"]);
  });

  it("starts an issue's work for start_work, with the issue's images and the thread's", async () => {
    const s = await setup("work");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("png", {
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;
    try {
      const started = await s.integration.workOnIssue({
        repository: "acme/app",
        number: 9,
        requestedBy: "dana",
        images: [
          {
            name: "thread.png",
            from: "the Slack conversation",
            fetch: async () =>
              new Response("png", {
                headers: { "content-type": "image/png" },
              }),
          },
        ],
      });
      const { taskId } = started as { taskId: string };
      expect(taskId).toStartWith("tsk_");
      const task = (await s.coordinator.getTask(taskId))!;
      expect(task.source.context).toMatchObject({
        issueNumber: 9,
        issueNodeId: "I_9",
        requestedBy: "dana",
      });
      const assignment = (await s.coordinator.getAssignment(
        task.assignmentIds[0],
      ))!;
      expect(assignment.attachments?.map((a) => [a.name, a.from])).toEqual([
        ["thread.png", "the Slack conversation"],
        ["500.png", "acme/app#9"],
      ]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("passes a member's message to the run that's going, and says so", async () => {
    const s = await setup("work");
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app", // not a pool's, so a laptop takes it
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
      steering: true,
    });

    expect(
      await s.integration.normalize(
        s.mention("@kado use the existing helper") as never,
      ),
    ).toBeUndefined();
    const beat = await s.coordinator.heartbeat(
      worker,
      task.assignmentId,
      lease,
    );
    expect(beat.steering).toEqual([
      expect.objectContaining({
        author: "dana",
        body: "use the existing helper",
      }),
    ]);
    expect(JSON.stringify(s.requests)).toContain("passed on");

    // An agent without hooks queues it, and the reply says so.
    const second = await setup("work");
    const queued = await second.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run-2",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app", // not a pool's, so a laptop takes it
    });
    const w2 = await second.coordinator.authenticateWorker(
      (
        await second.coordinator.enroll({
          grant: (await second.coordinator.createGrant()).code,
          machineName: "box",
          platform: "linux",
          versions: {
            protocol: PROTOCOL_VERSION,
            worker: "0.1.0",
            adapters: {},
          },
        })
      ).token,
    );
    const c2 = await second.coordinator.claim(w2, {
      capabilities: [],
      profiles: [],
      repositories: [],
      anyRepository: true,
    });
    await second.coordinator.start(w2, queued.assignmentId, {
      attemptId: c2.lease!.attemptId,
      generation: c2.lease!.generation,
    });
    await second.integration.normalize(
      second.mention("@kado skip the docs", {}) as never,
    );
    expect(JSON.stringify(second.requests)).toContain("kept it as feedback");
  });

  it("takes a member's message to a run still in the queue", async () => {
    const s = await setup("work");
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run-q",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app",
    });
    expect(
      await s.integration.normalize(
        s.mention("@kado the card changed: use the helper") as never,
      ),
    ).toBeUndefined();
    expect(
      (await s.coordinator.getAssignment(task.assignmentId))?.steering,
    ).toEqual([
      expect.objectContaining({ body: "the card changed: use the helper" }),
    ]);
    const text = JSON.stringify(s.requests);
    expect(text).toContain("passed on");
    expect(text).toContain("when the run starts");
    expect(text).not.toContain("can't take changes");
    expect(text).not.toContain("cancel");
  });

  it("says what the run is doing for a bare mention, and keeps nothing", async () => {
    const s = await setup("work");
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run-bare",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app",
    });
    await s.integration.normalize(s.mention("@kado") as never);
    const text = JSON.stringify(s.requests);
    expect(text).toContain("queued");
    expect(text).not.toContain("has finished");
    expect(
      (await s.coordinator.getAssignment(task.assignmentId))?.steering,
    ).toBeUndefined();
  });

  it("keeps a message over the limit as feedback and says so", async () => {
    const s = await setup("work");
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run-over",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app",
    });
    for (let i = 0; i < 20; i++) {
      await s.coordinator.steer(task.assignmentId, {
        id: `m${i}`,
        author: "dana",
        body: "x",
      });
    }
    await s.integration.normalize(s.mention("@kado one more thing") as never);
    const text = JSON.stringify(s.requests);
    expect(text).toContain("kept it as feedback");
    expect(text).not.toContain("can't take");
  });

  it("refuses a message from someone who isn't a member", async () => {
    const s = await setup("work");
    const task = await s.coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "g-run-3",
        context: { conversation: "github:I_9", issueNodeId: "I_9" },
      },
      title: "Login is broken",
      instructions: "x",
      repository: "elsewhere/app", // not a pool's, so a laptop takes it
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
    await s.coordinator.start(worker, task.assignmentId, {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
      steering: true,
    });
    // The run is going, so a member's message would reach it; this sender
    // isn't one.
    (s.app as unknown as { status: () => Promise<number> }).status = async () =>
      404;
    expect(
      await s.integration.normalize(s.mention("@kado skip the docs") as never),
    ).toBeUndefined();
    expect(
      (await s.coordinator.getAssignment(task.assignmentId))?.steering,
    ).toBeUndefined();
    expect(JSON.stringify(s.requests)).not.toContain("passed on");
  });

  it("leaves Kado's own assignment alone: start_work already started it", async () => {
    const s = await setup("work");
    const assigned = (login: string) => ({
      source: "github",
      deliveryId: `d-assigned-${login}`,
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
          sender: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
          assignee: { login: "kado" },
          issue: {
            node_id: "I_9",
            number: 9,
            title: "Login is broken",
            html_url: "https://github.com/acme/app/issues/9",
            state: "open",
          },
        },
      },
    });
    expect(
      await s.integration.normalize(assigned("kado-test[bot]") as never),
    ).toBeUndefined();
    // A person assigning Kado still starts it.
    expect(
      await s.integration.normalize(assigned("dana") as never),
    ).toMatchObject({ repository: "acme/app", title: "Login is broken" });
  });

  it("reviews when the App itself is requested as a reviewer", async () => {
    const s = await setup("none");
    const requested = (login: string) => ({
      source: "github",
      deliveryId: `d-${login}`,
      receivedAt: "t",
      payload: {
        event: "pull_request",
        body: {
          action: "review_requested",
          installation: { id: 1 },
          repository: {
            id: 1,
            name: "app",
            full_name: "acme/app",
            default_branch: "main",
            owner: { login: "acme", type: "Organization" },
          },
          sender: { login: "dana", type: "User" },
          requested_reviewer: { login },
          pull_request: { number: 5 },
        },
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("png", {
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;
    try {
      for (const login of ["kado", "kado-test[bot]"]) {
        const review = await s.integration.normalize(requested(login) as never);
        expect(review).toMatchObject({
          kind: "review",
          repository: "acme/app",
        });
        // The PR's screenshots come along.
        expect(review?.attachments?.map((a) => a.name)).toEqual(["500.png"]);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(
      await s.integration.normalize(requested("someone") as never),
    ).toBeUndefined();
  });

  it("posts the turn's answer once as a comment", async () => {
    const s = await setup("talk");
    const { assignmentId, taskId } = await s.coordinator.createTask(
      (await s.integration.normalize(
        s.mention("@kado what's left?") as never,
      ))!,
    );
    const posted: Array<{ path: string; body: unknown }> = [];
    const target = new GitHubDeliveryTarget(
      {
        ...s.app,
        servesRepository: () => true,
        request: async (
          _i: number,
          method: string,
          path: string,
          body?: unknown,
        ) => {
          if (method === "POST") posted.push({ path, body });
          return {};
        },
      } as unknown as GitHubApp,
      {
        ...s.coordinator,
        getAssignment: async () => ({
          ...(await s.coordinator.getAssignment(assignmentId))!,
          state: "succeeded",
          currentAttemptId: "att_1",
        }),
        getAttempt: async () => ({
          result: {
            kind: "no_changes",
            summary: "Two cards are left: #3 and #4.",
          },
        }),
        claimEvent: (a: string, b: string) => s.coordinator.claimEvent(a, b),
      } as unknown as Coordinator,
      new FileArtifactStore(await mkdtemp(join(tmpdir(), "kado-art-"))),
    );
    const record = {
      outboxId: "o1",
      taskId,
      assignmentId,
      state: "succeeded",
      source: (await s.coordinator.getAssignment(assignmentId))!.source,
    } as never;
    await target.deliver(record);
    await target.deliver(record);
    expect(posted).toEqual([
      {
        path: "/repos/acme/app/issues/9/comments",
        body: { body: "Two cards are left: #3 and #4." },
      },
    ]);
  });
});
