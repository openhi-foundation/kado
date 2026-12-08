import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  BoardSettings,
  MAX_SCREENSHOTS,
  OrgSettings,
  PROTOCOL_VERSION,
  RepositorySettings,
  type LeaseRef,
} from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  acceptanceCriteria,
  ADD_LOGIN_VIEW,
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  GitHubBoards,
  GitHubDeliveryTarget,
  imageType,
  LOCAL_AWS_CONFIG,
  MemorySecretValues,
  needsLogin,
  OrgMemory,
  publishScreenshots,
  QA,
  qaCommentBody,
  qaPlanOf,
  qaReportOf,
  QaStarter,
  qaTask,
  redactReport,
  Router,
  SecretStore,
  SlackLogins,
  startDynamoDbLocal,
  taskSize,
  type DynamoDbLocal,
  type GitHubApp,
  type ScreenshotHost,
  type SlackApi,
  type SlackInstallStore,
  type WorkerRecord,
} from "../src";

let dynamo: DynamoDbLocal;
let tableCount = 0;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.from("rest of a png"),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
]);

const setup = async () => {
  const tableName = `kado-qa-${++tableCount}`;
  await createTable(dynamo.endpoint, tableName);
  const client = createDocumentClient({
    ...LOCAL_AWS_CONFIG,
    endpoint: dynamo.endpoint,
  });
  const artifacts = new FileArtifactStore(
    await mkdtemp(join(tmpdir(), "kado-art-")),
  );
  const coordinator = new Coordinator({ client, tableName, artifacts });
  const memory = new OrgMemory(client, tableName);
  const values = new MemorySecretValues();
  const secrets = new SecretStore(client, tableName, values);
  return {
    client,
    tableName,
    artifacts,
    coordinator,
    memory,
    secrets,
    values,
  };
};

/** GitHub as a QA task reads it: the repository, an issue, its PRs. */
const issueGet = (paths: Array<string> = []) =>
  (async <T>(path: string) => {
    paths.push(path);
    if (path === "") return { default_branch: "main" } as T;
    if (path === "/issues/3") {
      return {
        node_id: "I_3",
        number: 3,
        title: "Sign-in page",
        body: "People sign in.\n\n## Acceptance criteria\n\n- The sign-in form shows\n- A bad password says so\n\n## Notes\n\nnothing",
        html_url: "https://github.com/acme/app/issues/3",
      } as T;
    }
    if (path.startsWith("/issues/3/timeline")) {
      return [
        {
          event: "cross-referenced",
          source: {
            issue: {
              number: 9,
              pull_request: { merged_at: "2026-11-01T00:00:00Z" },
              repository: { full_name: "acme/app" },
            },
          },
        },
        {
          event: "cross-referenced",
          source: {
            issue: {
              number: 10,
              pull_request: { merged_at: null },
              repository: { full_name: "acme/app" },
            },
          },
        },
      ] as T;
    }
    if (path === "/pulls/9") {
      return {
        number: 9,
        title: "Add sign-in",
        html_url: "https://github.com/acme/app/pull/9",
        merged_at: "2026-11-01T00:00:00Z",
        merge_commit_sha: "a".repeat(40),
      } as T;
    }
    if (path.startsWith("/pulls/9/files")) {
      return [{ filename: "src/sign-in.ts", additions: 40, deletions: 2 }] as T;
    }
    if (path.startsWith("/issues/3/comments")) {
      return [
        { user: { login: "dana" }, body: "Staging has it now." },
        { user: { login: "ci", type: "Bot" }, body: "deployed" },
        { user: { login: "kado" }, body: "<!-- kado:status -->\nDone" },
      ] as T;
    }
    throw new Error(`unexpected ${path}`);
  }) as <T>(path: string) => Promise<T>;

describe("QA tasks", () => {
  it("are asked for in plain words, without catching requests for work", () => {
    for (const yes of [
      " test this",
      "can you QA this?",
      "please qa it on staging",
      "could you test it",
      "QA",
    ]) {
      expect(QA.test(yes)).toBe(true);
    }
    for (const no of [
      "test the parser and fix it",
      "fix the failing test",
      "review this",
      "qualify this",
    ]) {
      expect(QA.test(no)).toBe(false);
    }
  });

  it("find an issue's acceptance criteria", () => {
    expect(
      acceptanceCriteria(
        "Intro\n\n### Acceptance Criteria\n- a\n- b\n\n### Other\nx",
      ),
    ).toBe("- a\n- b");
    expect(acceptanceCriteria("**Acceptance criteria**\n- a")).toBe("- a");
    expect(acceptanceCriteria("Just do it")).toBeUndefined();
  });

  it("carry the issue, its merged work, what people said, testing notes and login names", async () => {
    const asked: Array<string> = [];
    const task = await qaTask({
      get: issueGet(asked),
      installationId: 1,
      owner: "acme",
      repo: "app",
      number: 3,
      requestedBy: "dana",
      deliveryId: "d1",
      notes: ["- Testing staging: https://staging.example.com"],
      secrets: [
        {
          name: "staging-admin",
          description: "admin on staging",
          fields: ["password", "username"],
        },
      ],
      thread: { team: "T1", channel: "C1", threadTs: "1.2" },
    });
    expect(task).toMatchObject({
      kind: "qa",
      repository: "acme/app",
      baseRef: "main",
      requiredCapabilities: ["qa"],
      source: {
        kind: "github",
        context: {
          qa: 1,
          issueNumber: 3,
          qaNodeId: "I_3",
          requestedBy: "dana",
          defaultBranch: "main",
          team: "T1",
          channel: "C1",
          threadTs: "1.2",
        },
      },
    });
    // QA never takes over the issue's pointer to its work.
    expect(task.source.context?.issueNodeId).toBeUndefined();
    const text = task.instructions;
    expect(text).toContain(
      "- The sign-in form shows\n- A bad password says so",
    );
    expect(text).toContain(
      "[#9 Add sign-in](https://github.com/acme/app/pull/9)",
    );
    expect(text).toContain("src/sign-in.ts (+40 -2)");
    expect(text).not.toContain("#10");
    expect(text).toContain("@dana: Staging has it now.");
    expect(text).not.toContain("deployed");
    expect(text).not.toContain("kado:status");
    expect(text).toContain("- Testing staging: https://staging.example.com");
    expect(text).toContain(
      "- staging-admin: admin on staging (fields: password, username)",
    );
    expect(text).toContain("acme/app at main, the merged code");
    expect(text).toContain("@dana asked for this QA");
  });

  it("say when no logins or notes exist yet", async () => {
    const task = await qaTask({
      get: issueGet(),
      installationId: 1,
      owner: "acme",
      repo: "app",
      number: 3,
      requestedBy: "dana",
      deliveryId: "d2",
    });
    expect(task.instructions).toContain("None are set for this organization");
    expect(task.instructions).toContain("(None yet.");
  });

  it("carry the requester's steps and notes as the plan, and nothing without them", async () => {
    const base = {
      get: issueGet(),
      installationId: 1,
      owner: "acme",
      repo: "app",
      number: 3,
      requestedBy: "dana",
    };
    const planned = await qaTask({
      ...base,
      deliveryId: "d-plan",
      plan: { steps: ["Open the Default workspace"], notes: "Use test data." },
    });
    expect(planned.qaPlan).toEqual({
      steps: ["Open the Default workspace"],
      notes: "Use test data.",
    });
    expect(
      (await qaTask({ ...base, deliveryId: "d-none" })).qaPlan,
    ).toBeUndefined();
    expect(
      (await qaTask({ ...base, deliveryId: "d-empty", plan: { steps: [] } }))
        .qaPlan,
    ).toBeUndefined();
  });

  it("read numbered steps from a comment asking for QA", () => {
    expect(
      qaPlanOf(
        " qa this please\n\nUse the Default workspace.\n\n1. Open search\n2) Search for flu\n   and wait for results\n3. Save the search",
      ),
    ).toEqual({
      steps: [
        "Open search",
        "Search for flu and wait for results",
        "Save the search",
      ],
      notes: "Use the Default workspace.",
    });
    expect(qaPlanOf(" test this")).toBeUndefined();
  });

  it("are medium-sized, like reviews, and never count as a card's work", () => {
    expect(taskSize("qa", undefined)).toBe("medium");
  });
});

describe("QA reports", () => {
  const message = [
    "I tested on staging.",
    "```json",
    JSON.stringify({
      summary: "Sign-in works; the error message is missing.",
      steps: [
        {
          step: "Open the sign-in page",
          result: "pass",
          screenshot: "1-sign-in.png",
        },
        {
          step: "Enter a bad password",
          result: "FAIL",
          screenshot: "2-bad.png",
          note: "No message shows",
        },
        { step: "Check the audit log", result: "blocked" },
        { step: "Not a result", result: "maybe" },
      ],
      needs: ["An admin login for staging to check the audit log"],
      learned: [
        {
          subject: "staging",
          text: "https://staging.example.com, sign in with staging-admin",
        },
        { subject: "bad", text: "" },
        { subject: "docs", text: "see README", repository: "../etc" },
      ],
    }),
    "```",
  ].join("\n");

  it("are read from the agent's last JSON block", () => {
    const report = qaReportOf(message);
    expect(report.summary).toBe("Sign-in works; the error message is missing.");
    expect(report.steps.map((s) => s.result)).toEqual([
      "pass",
      "fail",
      "blocked",
    ]);
    expect(report.steps[1]).toEqual({
      step: "Enter a bad password",
      result: "fail",
      screenshot: "2-bad.png",
      note: "No message shows",
    });
    expect(report.needs).toEqual([
      "An admin login for staging to check the audit log",
    ]);
    expect(report.learned).toEqual([
      {
        subject: "staging",
        text: "https://staging.example.com, sign in with staging-admin",
      },
      { subject: "docs", text: "see README" },
    ]);
    expect(needsLogin(report)).toBe(true);
  });

  it("fall back to the whole message without a JSON block", () => {
    expect(qaReportOf("Couldn't reach it.")).toEqual({
      summary: "Couldn't reach it.",
      steps: [],
      needs: [],
      learned: [],
    });
    expect(needsLogin(qaReportOf("x"))).toBe(false);
  });

  it("have every secret value taken out", () => {
    const report = redactReport(
      {
        summary: "Signed in as qa-user with hunter22",
        steps: [{ step: "typed hunter22", result: "pass", note: "qa-user ok" }],
        needs: ["hunter22 expired"],
        learned: [{ subject: "staging", text: "use qa-user / hunter22" }],
      },
      ["hunter22", "qa-user"],
    );
    expect(JSON.stringify(report)).not.toContain("hunter22");
    expect(JSON.stringify(report)).not.toContain("qa-user");
    expect(report.summary).toBe("Signed in as [secret] with [secret]");
  });

  it("post as one comment with steps, screenshots inline, and what's needed", () => {
    const body = qaCommentBody({
      report: qaReportOf(message),
      screenshots: [
        {
          name: "1-sign-in.png",
          url: "https://d1.example.com/qa/abc/1-1-sign-in.png",
          contentType: "image/png",
          body: PNG,
        },
        {
          name: "2-bad.png",
          url: "https://d1.example.com/qa/abc/2-2-bad.png",
          contentType: "image/png",
          body: PNG,
        },
        {
          name: "3-extra.png",
          caption: "The audit page",
          url: "https://d1.example.com/qa/abc/3-3-extra.png",
          contentType: "image/png",
          body: PNG,
        },
      ],
      requestedBy: "dana",
    });
    expect(body).toStartWith(
      "<!-- kado:qa -->\n**QA report** (1 pass, 1 product failure, 1 blocker), for @dana",
    );
    expect(body).toContain("- **Pass**: Open the sign-in page");
    expect(body).toContain(
      "![Open the sign-in page](https://d1.example.com/qa/abc/1-1-sign-in.png)",
    );
    expect(body).toContain(
      "- **Product failure**: Enter a bad password. No message shows",
    );
    expect(body).toContain("- **Blocker**: Check the audit log");
    expect(body).toContain(
      "**More screenshots**\n\n![The audit page](https://d1.example.com/qa/abc/3-3-extra.png)",
    );
    expect(body).toContain(
      "**What I need**\n\n- An admin login for staging to check the audit log",
    );
    expect(body).toContain("People verify this and move the card");
  });
});

describe("QA screenshots", () => {
  it("are recognized by their bytes, not their names", () => {
    expect(imageType(PNG)).toBe("image/png");
    expect(imageType(JPEG)).toBe("image/jpeg");
    expect(imageType(WEBP)).toBe("image/webp");
    expect(imageType(Buffer.from("GIF89a..."))).toBeUndefined();
    expect(imageType(Buffer.from("<svg/>"))).toBeUndefined();
  });

  it("are published only from the run's own uploads, as images, within the limits", async () => {
    const artifacts = new FileArtifactStore(
      await mkdtemp(join(tmpdir(), "kado-art-")),
    );
    const put = (name: string, body: Buffer) =>
      artifacts.put(`uploads/asg_1/${name}`, body);
    const published: Array<{ key: string; type: string }> = [];
    const host: ScreenshotHost = {
      publish: async (key, _body, type) => {
        published.push({ key, type });
        return `https://d1.example.com/${key}`;
      },
    };
    const shots = [
      { name: "1-ok.png", ref: await put("a", PNG) },
      { name: "2-gif.png", ref: await put("b", Buffer.from("GIF89a")) },
      {
        name: "3-huge.png",
        ref: await put(
          "c",
          Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]),
        ),
      },
      {
        name: "4-other.png",
        ref: await artifacts.put("uploads/asg_2/d", PNG),
      },
      { name: "5-photo.jpg", caption: "Photo", ref: await put("e", JPEG) },
      ...Array.from({ length: MAX_SCREENSHOTS }, (_, i) => ({
        name: `x${i}.webp`,
        ref: "",
      })),
    ];
    for (const shot of shots.slice(5)) shot.ref = await put(shot.name, WEBP);
    const posted = await publishScreenshots({
      artifacts,
      host,
      assignmentId: "asg_1",
      screenshots: shots,
      random: () => "f".repeat(32),
    });
    // Twelve looked at, at most; the bad ones left out.
    expect(posted.map((p) => p.name)).toEqual([
      "1-ok.png",
      "5-photo.jpg",
      ...Array.from({ length: MAX_SCREENSHOTS - 5 }, (_, i) => `x${i}.webp`),
    ]);
    expect(published[0]).toEqual({
      key: `qa/${"f".repeat(32)}/1-1-ok.png`,
      type: "image/png",
    });
    expect(published[1].type).toBe("image/jpeg");
    expect(posted[1]).toMatchObject({
      caption: "Photo",
      url: `https://d1.example.com/qa/${"f".repeat(32)}/2-5-photo.jpg`,
    });
  });
});

describe("QA secrets", () => {
  it("keep values out of the table and give them only to a QA run's worker", async () => {
    const { client, tableName, coordinator, secrets, artifacts } =
      await setup();
    await expect(
      secrets.set("acme", "Staging Admin", {
        fields: { username: "u" },
        createdBy: "dana",
      }),
    ).rejects.toThrow("isn't a secret name");
    await expect(
      secrets.set("acme", "staging", { fields: {}, createdBy: "dana" }),
    ).rejects.toThrow("between 1 and");
    const saved = await secrets.set("Acme", "staging-admin", {
      description: "admin on staging",
      fields: { username: "qa@example.com", password: "example-pass-123" },
      createdBy: "dana",
    });
    expect(saved).toMatchObject({
      owner: "acme",
      name: "staging-admin",
      fields: ["password", "username"],
      createdBy: "dana",
    });
    const { Items = [] } = await client.send(
      new ScanCommand({ TableName: tableName }),
    );
    expect(JSON.stringify(Items)).not.toContain("example-pass-123");
    expect(JSON.stringify(Items)).not.toContain("qa@example.com");
    expect(await secrets.values("acme")).toEqual([
      {
        name: "staging-admin",
        fields: { username: "qa@example.com", password: "example-pass-123" },
      },
    ]);

    // The worker holding a QA run's lease gets them; nobody else does.
    const router = new Router({
      coordinator,
      adminToken: async () => "admin",
      secrets,
    });
    const call = async (
      method: string,
      path: string,
      token: string,
      body?: unknown,
    ) =>
      router.handle({
        method,
        path,
        headers: {
          authorization: `Bearer ${token}`,
          "kado-protocol-version": String(PROTOCOL_VERSION),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const grant = (await call("POST", "/v1/admin/grants", "admin", {}))
      .body as { code: string };
    const enroll = async () =>
      (
        await router.handle({
          method: "POST",
          path: "/v1/enroll",
          headers: { "kado-protocol-version": String(PROTOCOL_VERSION) },
          body: JSON.stringify({
            grant: (
              (await call("POST", "/v1/admin/grants", "admin", {})).body as {
                code: string;
              }
            ).code,
            machineName: "m",
            platform: "linux",
            versions: { protocol: PROTOCOL_VERSION, worker: "0.0.0" },
            kind: "cloud",
          }),
        })
      ).body as { token: string; workerId: string };
    expect(grant.code).toBeTruthy();
    const worker = await enroll();
    const other = await enroll();
    const { assignmentId: qaId } = await coordinator.createTask({
      kind: "qa",
      source: { kind: "operator", deliveryId: "q1" },
      title: "QA",
      instructions: "QA acme/app#3",
      repository: "acme/app",
      requiredCapabilities: ["qa"],
    });
    // A worker without a browser never claims QA.
    const none = (
      await call("POST", "/v1/claim", worker.token, {
        anyRepository: true,
        profiles: [{ id: "codex", agent: "codex", capabilities: ["coding"] }],
      })
    ).body as { assignment: unknown };
    expect(none.assignment).toBeNull();
    const claimed = (
      await call("POST", "/v1/claim", worker.token, {
        anyRepository: true,
        profiles: [
          { id: "claude", agent: "claude", capabilities: ["coding", "qa"] },
        ],
      })
    ).body as { assignment: { assignmentId: string } };
    expect(claimed.assignment.assignmentId).toBe(qaId);
    // A worker that only says it's in the cloud is someone's machine: no logins.
    expect(
      (await call("GET", `/v1/assignments/${qaId}/secrets`, worker.token))
        .status,
    ).toBe(403);
    // One of Kado's pool machines holding the lease may have them.
    const record = await coordinator.authenticateWorker(worker.token);
    expect(
      (await coordinator.leasedQa({ ...record, poolId: "acme" }, qaId))
        .assignmentId,
    ).toBe(qaId);
    expect(
      (await call("GET", `/v1/assignments/${qaId}/secrets`, other.token))
        .status,
    ).toBe(404);

    // Other kinds of work never get them.
    const { assignmentId: codeId } = await coordinator.createTask({
      source: { kind: "operator", deliveryId: "c1" },
      title: "Code",
      instructions: "x",
      repository: "acme/app",
    });
    await call("POST", "/v1/claim", other.token, {
      anyRepository: true,
      profiles: [{ id: "claude", agent: "claude", capabilities: ["coding"] }],
    });
    expect(
      (await call("GET", `/v1/assignments/${codeId}/secrets`, other.token))
        .status,
    ).toBe(403);

    // Operators list names and fields, and delete.
    const listed = await call("GET", "/v1/admin/orgs/acme/secrets", "admin");
    expect(JSON.stringify(listed.body)).not.toContain("example-pass-123");
    expect(
      (
        await call(
          "DELETE",
          "/v1/admin/orgs/acme/secrets/staging-admin",
          "admin",
        )
      ).body,
    ).toEqual({ removed: "staging-admin" });
    expect(await secrets.values("acme")).toEqual([]);
    expect(artifacts).toBeDefined();
  });

  it("are stored from Slack only for members who can write to the repository", async () => {
    const { coordinator, secrets } = await setup();
    await coordinator.putSlackWorkspace("T1", { owners: ["acme"] });
    await coordinator.putSlackUser("U_dana", "dana", "T1");
    await coordinator.putSlackUser("U_sam", "sam", "T1");
    const posted: Array<Record<string, unknown>> = [];
    const api = {
      call: async (
        method: string,
        _token: string,
        args: Record<string, unknown>,
      ) => {
        posted.push({ method, ...args });
        return { ok: true };
      },
    } as unknown as SlackApi;
    const installs: SlackInstallStore = {
      get: async () => ({
        team: "T1",
        botToken: "xoxb-example",
        botUserId: "UKADO",
        installedAt: "2026-11-01",
      }),
      put: async () => undefined,
    };
    const logs: Array<Record<string, unknown>> = [];
    const logins = new SlackLogins(
      coordinator,
      installs,
      api,
      secrets,
      async (_owner, _repo, login) => login === "dana",
      (line) => logs.push(line),
    );
    const metadata = JSON.stringify({
      owner: "acme",
      repo: "app",
      channel: "C1",
      threadTs: "1.2",
    });
    const submit = (
      user: string,
      values: Record<string, string>,
      team = "T1",
    ) =>
      logins.submit({
        type: "view_submission",
        team: { id: team },
        user: { id: user },
        view: {
          callback_id: ADD_LOGIN_VIEW,
          private_metadata: metadata,
          state: {
            values: Object.fromEntries(
              Object.entries(values).map(([k, v]) => [
                k,
                { value: { value: v } },
              ]),
            ),
          },
        },
      });
    const good = {
      name: "staging-admin",
      description: "admin on staging",
      url: "https://staging.example.com/login",
      username: "qa@example.com",
      password: "example-pass-123",
    };

    // Not allowed to write: refused in the modal, nothing kept.
    const refused = await submit("U_sam", good);
    expect(refused.body).toMatchObject({ response_action: "errors" });
    // Not signed in to Kado.
    expect((await submit("U_nobody", good)).body).toMatchObject({
      response_action: "errors",
      errors: { name: expect.stringContaining("Sign in") },
    });
    // A workspace that doesn't serve the organization.
    expect((await submit("U_dana", good, "T2")).body).toMatchObject({
      response_action: "errors",
    });
    // A bad name or a missing password goes back to the field.
    expect(
      (await submit("U_dana", { ...good, name: "Staging Admin!" })).body,
    ).toMatchObject({ errors: { name: expect.any(String) } });
    expect(
      (await submit("U_dana", { ...good, password: "" })).body,
    ).toMatchObject({ errors: { password: "Needed" } });
    expect(await secrets.list("acme")).toEqual([]);

    // Allowed: stored, and the thread hears its name only.
    expect((await submit("U_dana", good)).body).toEqual({});
    expect(await secrets.list("acme")).toEqual([
      expect.objectContaining({
        name: "staging-admin",
        description:
          "admin on staging, sign in at https://staging.example.com/login",
        fields: ["password", "username"],
        createdBy: "dana",
      }),
    ]);
    const said = posted.filter((p) => p.method === "chat.postMessage");
    expect(said).toHaveLength(1);
    expect(String(said[0].text)).toContain("staging-admin");
    for (const text of [JSON.stringify(posted), JSON.stringify(logs)]) {
      expect(text).not.toContain("example-pass-123");
      expect(text).not.toContain("qa@example.com");
    }
  });
});

describe("the deployment gate", () => {
  const SHA = "a".repeat(40);

  /** A card in Testing for issue 3, with a merged PR and the repository's QA origins. */
  const card = async (statuses: Array<string>, gated = true) => {
    const { coordinator, memory, secrets } = await setup();
    const base = qaApp();
    const asked: Array<string> = [];
    const app = {
      ...base.app,
      request: async (
        i: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        if (method === "GET" && path.includes("/deployments/1/statuses")) {
          return [{ state: statuses.shift() ?? "success" }];
        }
        if (method === "GET" && path.includes("/deployments?sha=")) {
          asked.push(path);
          return [{ id: 1, sha: SHA }];
        }
        return (base.app as unknown as { request: Function }).request(
          i,
          method,
          path,
          body,
        );
      },
    } as unknown as GitHubApp;
    await coordinator.putRepository(
      "acme/app",
      RepositorySettings.parse({
        qa: {
          origins: ["https://staging.example.com"],
          ...(gated ? { deployment: { environment: "dev" } } : {}),
        },
      }),
    );
    const work = await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "work",
        context: {
          installationId: 7,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          issueNodeId: "I_3",
          requestedBy: "dana",
          defaultBranch: "main",
        },
      },
      title: "Sign-in page",
      instructions: "x",
      repository: "acme/app",
    });
    await coordinator.putPullRequest({
      repository: "acme/app",
      number: 9,
      taskId: work.taskId,
    });
    const qa = new QaStarter(
      app,
      coordinator,
      memory,
      secrets,
      () => undefined,
      {
        timeoutMs: 30_000,
        intervalMs: 10_000,
        sleep: async () => undefined,
        now: (() => {
          let t = 0;
          return () => (t += 10_000);
        })(),
      },
    );
    const entry = { contentId: "I_3", board: "acme/1", entry: "e1" };
    return { coordinator, qa, entry, rest: base.rest, asked };
  };

  it("waits for a deployment in progress, then starts QA with the tested revision", async () => {
    const { coordinator, qa, entry, rest } = await card([
      "in_progress",
      "success",
    ]);
    expect(await qa.enteredTesting([entry])).toBe(1);
    const run = (await coordinator.listAssignments("queued")).find(
      (a) => a.kind === "qa",
    );
    expect(run?.instructions).toContain("## Deployment");
    expect(run?.instructions).toContain("aaaaaaa");
    expect(rest.some((r) => r.method === "POST")).toBe(false);
  });

  it("asks only for the configured environment's deployments", async () => {
    const { qa, entry, asked } = await card(["success"]);
    await qa.enteredTesting([entry]);
    expect(asked[0]).toContain("environment=dev");
  });

  it("does not gate a repository that sets no deployment environment", async () => {
    const { coordinator, qa, entry, asked, rest } = await card([], false);
    expect(await qa.enteredTesting([entry])).toBe(1);
    expect(asked).toHaveLength(0);
    expect(rest.some((r) => r.method === "POST")).toBe(false);
    expect(
      (await coordinator.listAssignments("queued")).some(
        (a) => a.kind === "qa",
      ),
    ).toBe(true);
  });

  it("starts nothing and posts a blocker when the deployment failed or never finishes", async () => {
    for (const statuses of [["failure"], Array(10).fill("in_progress")]) {
      const { coordinator, qa, entry, rest } = await card(statuses);
      expect(await qa.enteredTesting([entry])).toBe(0);
      expect(
        (await coordinator.listAssignments("queued")).filter(
          (a) => a.kind === "qa",
        ),
      ).toHaveLength(0);
      const posted = rest.find((r) => r.method === "POST");
      expect(JSON.stringify(posted?.body)).toContain("not a product failure");
    }
  });
});

/** The App as the Testing trigger and QA delivery use it. */
const qaApp = () => {
  const rest: Array<{ method: string; path: string; body?: unknown }> = [];
  const graphql: Array<string> = [];
  const get = issueGet();
  const app = {
    accountLogin: "kado",
    botLogin: "kado[bot]",
    servesRepository: () => true,
    serves: () => true,
    installationFor: async () => 7,
    graphql: async (_i: number, query: string) => {
      graphql.push(query);
      if (query.includes("fieldValueByName")) {
        return { node: { fieldValueByName: { name: "Review" } } };
      }
      return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } };
    },
    request: async (
      _i: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      rest.push({ method, path, body });
      if (method === "GET") {
        return get(path.replace(/^\/repos\/acme\/app/, ""));
      }
      return { id: 1 };
    },
  } as unknown as GitHubApp;
  return { app, rest, graphql };
};

const BOARD = BoardSettings.parse({
  columns: { review: "Review", testing: "Testing" },
});

describe("the Testing column", () => {
  it("starts one QA run when a card Kado worked on enters it, however often that's reported", async () => {
    const { coordinator, memory, secrets } = await setup();
    const { app } = qaApp();
    await coordinator.putBoard("acme/1", BOARD, {
      projectId: "P_1",
      fieldId: "F_status",
      options: { Review: "O_review", Testing: "O_testing" },
    });
    const boards = new GitHubBoards(app, coordinator, () => undefined);
    const qa = new QaStarter(
      app,
      coordinator,
      memory,
      secrets,
      () => undefined,
    );
    await memory.addTesting(
      "acme",
      {
        subject: "staging",
        text: "https://staging.example.com",
        repository: "app",
      },
      "asg_old:0",
    );
    // Kado worked on issue I_3.
    await coordinator.createTask({
      source: {
        kind: "github",
        deliveryId: "work",
        context: {
          installationId: 7,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          issueNodeId: "I_3",
          requestedBy: "dana",
          defaultBranch: "main",
        },
      },
      title: "Sign-in page",
      instructions: "x",
      repository: "acme/app",
    });
    const event = (column: string, content = "I_3") => ({
      action: "edited",
      projects_v2_item: {
        node_id: `PVTI_${content}`,
        project_node_id: "P_1",
        content_node_id: content,
      },
      changes: {
        field_value: { field_node_id: "F_status", to: { name: column } },
      },
    });
    expect(await boards.onItemEvent(event("Review"))).toEqual([]);
    const entered = await boards.onItemEvent(event("Testing"));
    expect(entered).toHaveLength(1);
    // The same entry reported again (a redelivery, or Kado's own move
    // landing after the webhook) starts nothing more.
    expect(await boards.onItemEvent(event("Testing"))).toEqual([]);
    expect(await qa.enteredTesting(entered, "sam")).toBe(1);
    expect(await qa.enteredTesting(entered, "sam")).toBe(0);
    // An issue Kado never worked on is people's to test.
    const theirs = await boards.onItemEvent(event("Testing", "I_9"));
    expect(theirs).toHaveLength(1);
    expect(await qa.enteredTesting(theirs)).toBe(0);

    const queued = await coordinator.listAssignments("queued");
    const qaRuns = queued.filter((a) => a.kind === "qa");
    expect(qaRuns).toHaveLength(1);
    expect(qaRuns[0]).toMatchObject({
      repository: "acme/app",
      baseRef: "main",
      requiredCapabilities: ["qa"],
    });
    expect(qaRuns[0].instructions).toContain(
      "Testing staging: https://staging.example.com",
    );
    expect(qaRuns[0].instructions).toContain("@sam asked for this QA");
    // The issue still points at Kado's work, not the QA run.
    const task = await coordinator.taskForConversation("github:I_3");
    expect(task?.title).toBe("Sign-in page");

    // Out and back in is a new entry, and a new run.
    await boards.onItemEvent(event("Review"));
    const again = await boards.onItemEvent(event("Testing"));
    expect(await qa.enteredTesting(again)).toBe(1);
  });

  it("is entered by Kado's own move on merge, and that starts QA too", async () => {
    const { coordinator, memory, secrets } = await setup();
    const { app } = qaApp();
    await coordinator.putBoard("acme/1", BOARD, {
      projectId: "P_1",
      fieldId: "F_status",
      options: { Review: "O_review", Testing: "O_testing" },
    });
    await coordinator.putBoardItem("I_3", "acme/1", "PVTI_3", "Review");
    const boards = new GitHubBoards(app, coordinator, () => undefined);
    const entered = await boards.move("I_3", "testing", { owner: "acme" });
    expect(entered).toEqual([
      expect.objectContaining({ contentId: "I_3", board: "acme/1" }),
    ]);
    // The webhook for that move finds it already there.
    expect(
      await boards.onItemEvent({
        action: "edited",
        projects_v2_item: {
          node_id: "PVTI_3",
          project_node_id: "P_1",
          content_node_id: "I_3",
        },
        changes: {
          field_value: { field_node_id: "F_status", to: { name: "Testing" } },
        },
      }),
    ).toEqual([]);
    expect(memory && secrets).toBeTruthy();
  });
});

describe("QA delivery", () => {
  it("posts the report with screenshots, keeps what it learned, hides secrets, and never moves the card", async () => {
    const { coordinator, memory, secrets, artifacts } = await setup();
    const { app, rest, graphql } = qaApp();
    await secrets.set("acme", "staging-admin", {
      fields: { username: "qa@example.com", password: "example-pass-123" },
      createdBy: "dana",
    });
    const task = await new QaStarter(app, coordinator, memory, secrets).task({
      owner: "acme",
      repo: "app",
      number: 3,
      requestedBy: "dana",
      deliveryId: "qa1",
      thread: { team: "T1", channel: "C1", threadTs: "1.2" },
    });
    const { assignmentId } = await coordinator.createTask(task);
    const worker = (await coordinator.enroll({
      grant: (await coordinator.createGrant()).code,
      machineName: "m",
      platform: "linux",
      versions: { protocol: PROTOCOL_VERSION, worker: "0.0.0", adapters: {} },
      kind: "cloud",
    })) as { workerId: string };
    const record = (await coordinator.getWorker(
      worker.workerId,
    )) as WorkerRecord;
    const claim = await coordinator.claim(record, {
      capabilities: [],
      profiles: [{ id: "claude", agent: "claude", capabilities: ["qa"] }],
      repositories: [],
      anyRepository: true,
    });
    const lease: LeaseRef = {
      attemptId: claim.lease!.attemptId,
      generation: claim.lease!.generation,
    };
    await coordinator.start(record, assignmentId, lease);
    const shot = await artifacts.put(`uploads/${assignmentId}/up1.json`, PNG);
    const stray = await artifacts.put(`uploads/asg_other/up2.json`, PNG);
    await coordinator.reportResult(record, assignmentId, {
      ...lease,
      outcome: {
        kind: "no_changes",
        summary: [
          "```json",
          JSON.stringify({
            summary: "Signed in with example-pass-123 and it worked.",
            steps: [
              {
                step: "Sign in",
                result: "pass",
                screenshot: "1-sign-in.png",
              },
            ],
            needs: ["A staging login with admin rights"],
            learned: [
              {
                subject: "staging",
                text: "https://staging.example.com, sign in with staging-admin",
              },
            ],
          }),
          "```",
        ].join("\n"),
      },
      provenance: {
        agent: "claude",
        workerId: worker.workerId,
        workerVersion: "0",
      },
      screenshots: [
        { name: "1-sign-in.png", ref: shot },
        { name: "2-stray.png", ref: stray },
      ],
    });
    const attempt = await coordinator.getAttempt(assignmentId, lease.attemptId);
    expect(attempt?.screenshots?.map((s) => s.name)).toEqual(["1-sign-in.png"]);

    const reports: Array<{ text: string; files: number; addLogin?: unknown }> =
      [];
    const target = new GitHubDeliveryTarget(
      app,
      coordinator,
      artifacts,
      new GitHubBoards(app, coordinator, () => undefined),
      memory,
    ).withQa({
      secrets,
      screenshots: {
        publish: async (key) => `https://d1.example.com/${key}`,
      },
      slack: {
        postReport: async (_thread, text, files, addLogin) => {
          reports.push({ text, files: files.length, addLogin });
        },
      },
    });
    const outbox = {
      outboxId: "o1",
      taskId: "t",
      assignmentId,
      state: "succeeded" as const,
      source: task.source,
      createdAt: "2026-11-10",
    };
    await target.deliver(outbox);
    // A redelivery posts nothing more.
    await target.deliver(outbox);

    const comments = rest.filter((r) => r.method === "POST");
    expect(comments).toHaveLength(1);
    expect(comments[0].path).toBe("/repos/acme/app/issues/3/comments");
    const body = (comments[0].body as { body: string }).body;
    expect(body).toContain("Signed in with [secret] and it worked.");
    expect(body).toMatch(
      /!\[Sign in\]\(https:\/\/d1\.example\.com\/qa\/[0-9a-f]{32}\/1-1-sign-in\.png\)/,
    );
    expect(body).toContain("- A staging login with admin rights");
    expect(body).not.toContain("example-pass-123");
    expect(reports).toHaveLength(1);
    expect(reports[0].files).toBe(1);
    expect(reports[0].addLogin).toEqual({ owner: "acme", repo: "app" });
    expect(reports[0].text).not.toContain("example-pass-123");
    // Never a card move, never closing the issue.
    expect(
      graphql.some((q) => q.includes("updateProjectV2ItemFieldValue")),
    ).toBe(false);
    expect(rest.some((r) => r.method === "PATCH")).toBe(false);
    // What it learned is a testing note, active at once.
    const notes = (await memory.list("acme")).filter(
      (n) => n.kind === "testing",
    );
    expect(notes).toEqual([
      expect.objectContaining({
        status: "active",
        repository: "app",
        subject: "staging",
        text: "https://staging.example.com, sign in with staging-admin",
      }),
    ]);
  });
});

describe("cards people built", () => {
  const FILES = {
    code: ["src/sign-in.ts"],
    docs: [
      "docs/sign-in.md",
      ".github/workflows/ci.yml",
      "src/sign-in.spec.ts",
    ],
  };

  /** Issue 3 as a card Kado never worked on, closed by PR 9 (merged or not). */
  const people = async (opts: {
    on: boolean;
    merged?: boolean;
    files?: Array<string>;
    assignee?: string;
  }) => {
    const { coordinator, memory, secrets } = await setup();
    const base = qaApp();
    const rest: Array<{ method: string; path: string }> = [];
    const app = {
      ...base.app,
      graphql: async () => ({
        node: {
          number: 3,
          repository: { nameWithOwner: "acme/app" },
          assignees: {
            nodes: opts.assignee ? [{ login: opts.assignee }] : [],
          },
          closedByPullRequestsReferences: {
            nodes: [
              {
                number: 9,
                merged: opts.merged ?? true,
                repository: { nameWithOwner: "acme/app" },
              },
            ],
          },
          timelineItems: { nodes: [] },
        },
      }),
      request: async (
        i: number,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        rest.push({ method, path });
        if (path.startsWith("/repos/acme/app/pulls/9/files")) {
          return (opts.files ?? FILES.code).map((filename) => ({ filename }));
        }
        return (base.app as unknown as { request: Function }).request(
          i,
          method,
          path,
          body,
        );
      },
    } as unknown as GitHubApp;
    if (opts.on) {
      await coordinator.putOrgSettings(
        "acme",
        OrgSettings.parse({ qaPeopleCards: true }),
      );
    }
    const qa = new QaStarter(
      app,
      coordinator,
      memory,
      secrets,
      () => undefined,
    );
    const runs = async () =>
      (await coordinator.listAssignments("queued")).filter(
        (a) => a.kind === "qa",
      );
    return { qa, runs, rest };
  };
  const card = (entry: string) => ({
    contentId: "I_3",
    board: "acme/1",
    entry,
  });

  it("are skipped while the org setting is off", async () => {
    const { qa, runs } = await people({ on: false });
    expect(await qa.enteredTesting([card("e1")])).toBe(0);
    expect(await runs()).toHaveLength(0);
  });

  it("get one run, reported to the assignee, once the setting is on", async () => {
    const { qa, runs } = await people({ on: true, assignee: "erin" });
    expect(await qa.enteredTesting([card("e1")], "sam")).toBe(1);
    expect(await qa.enteredTesting([card("e1")], "sam")).toBe(0);
    const [run] = await runs();
    expect(run.instructions).toContain("@erin asked for this QA");
    expect(run.instructions).toContain("#9");
  });

  it("are skipped, without a comment, with no merged PR or only docs, CI and tests", async () => {
    for (const opts of [{ merged: false }, { files: FILES.docs }]) {
      const { qa, runs, rest } = await people({ on: true, ...opts });
      expect(await qa.enteredTesting([card("e1")])).toBe(0);
      expect(await runs()).toHaveLength(0);
      expect(rest.some((r) => r.method === "POST")).toBe(false);
    }
  });

  it("run again each time the card re-enters Testing", async () => {
    const { qa, runs } = await people({ on: true });
    expect(await qa.enteredTesting([card("e1")])).toBe(1);
    expect(await qa.enteredTesting([card("e2")])).toBe(1);
    expect(await runs()).toHaveLength(2);
  });
});
