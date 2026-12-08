import { generateKeyPairSync } from "node:crypto";
import type { DynamoDbLocal, GitHubAppSettings } from "@kado/coordinator";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  enrollWorker,
  FakeGitHub,
  issuePayload,
  makeRepo,
  sendWebhook,
  sharedDynamo,
  sleep,
  startStack,
  type Stack,
} from "../src";

/**
 * Milestone 2: a GitHub issue assigned to Kado becomes a draft PR
 * authored by the App. Duplicate deliveries, outsiders, and Kado's own
 * activity start nothing. Runs against a fake GitHub API; the real-agent
 * canary is separate.
 */

const WEBHOOK_SECRET = "test-webhook-secret";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

let dynamo: DynamoDbLocal;
let github: FakeGitHub;
let stack: Stack;

beforeAll(async () => {
  dynamo = await sharedDynamo();
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

beforeEach(async () => {
  github = new FakeGitHub();
  await github.start();
  const settings: GitHubAppSettings = {
    appId: "1234",
    appSlug: "kado-test",
    privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    webhookSecret: WEBHOOK_SECRET,
    accountLogin: "kado",
    apiUrl: github.url,
    allowedOwners: ["acme"],
    skippedRepositories: ["acme/sandbox"],
  };
  stack = await startStack(dynamo, { github: settings });
});

afterEach(async () => {
  await stack?.stop();
  await github?.stop();
});

const webhook = (
  event: string,
  deliveryId: string,
  payload: unknown,
  signature?: string,
) =>
  sendWebhook({
    url: stack.coordinator.url,
    secret: WEBHOOK_SECRET,
    event,
    deliveryId,
    payload,
    signature,
  });

const assignments = async () =>
  (
    await stack.admin<{ assignments: Array<Record<string, unknown>> }>(
      "GET",
      "/v1/admin/assignments",
    )
  ).body.assignments;

/** One run's instructions, which the list leaves out. */
const instructionsOf = async (assignmentId: unknown) =>
  String(
    (
      await stack.admin<{ assignment: { instructions?: string } }>(
        "GET",
        `/v1/admin/assignments/${String(assignmentId)}`,
      )
    ).body.assignment.instructions,
  );

const waitFor = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
};

const statusComment = () =>
  [...github.comments.values()].find((c) => c.body.includes("kado:status"));

const SCRIPT =
  'kado-fake: {"writeFiles":{"greeting.txt":"hello\\n"},"summary":"Added greeting.txt"}';

describe("milestone 2", () => {
  it("turns an issue assigned to kado into a draft PR and keeps one status comment", async () => {
    const repo = await makeRepo();
    const accepted = await webhook(
      "issues",
      "delivery-1",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody: `Please add it.\n\n${SCRIPT}`,
      }),
    );
    expect(accepted.status).toBe(202);

    const [queued] = await assignments();
    expect(queued).toMatchObject({
      state: "queued",
      repository: "acme/app",
      baseRef: "main",
      title: "Add a greeting file",
    });
    await waitFor(
      () => statusComment()?.body.includes("Queued") ?? false,
      "queued comment",
    );

    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    expect(await laptop.worker.runOnce()).toMatchObject({
      kind: "finished",
      state: "succeeded",
    });
    await waitFor(
      () =>
        github.pulls.length === 1 &&
        (statusComment()?.body.includes("#100") ?? false),
      "PR and final comment",
    );

    // One commit on the base with exactly the agent's file, on the attempt's branch.
    const [pr] = github.pulls;
    expect(pr).toMatchObject({
      base: "main",
      draft: true,
      title: "Add a greeting file",
    });
    expect(pr.head).toMatch(/^kado\/add-a-greeting-file-[0-9a-f]{6}$/);
    expect(pr.body).toContain("Added greeting.txt");
    expect(pr.body).not.toContain("Validation");
    const [commit] = github.commits.values();
    expect(commit.message).toMatch(
      /^Add a greeting file\n\nRefs #12\n\nKado task tsk_[0-9a-f]+, attempt att_[0-9a-f]+$/,
    );
    expect(commit.parents).toEqual([repo.git("rev-parse", "main")]);
    const [tree] = github.trees.values();
    expect(tree.tree).toEqual([
      expect.objectContaining({
        path: "greeting.txt",
        mode: "100644",
        type: "blob",
        content: "hello\n",
      }),
    ]);
    // Text goes inline in the tree: no blob call per file.
    expect(github.blobs.size).toBe(0);
    expect(github.refs.get(`refs/heads/${pr.head}`)).toBeDefined();

    // Exactly one status comment, edited through queued, running, and done.
    expect(github.comments.size).toBe(1);
    expect(statusComment()!.body).toContain("Opened draft PR #100");
    const edits = github.requests.filter(
      (r) => r.method === "PATCH" && r.path.includes("/issues/comments/"),
    );
    expect(edits.map((r) => String((r.body as { body: string }).body))).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Working on this on laptop"),
      ]),
    );

    // Every repository call used an installation token, never the App key.
    const repoCalls = github.requests.filter((r) =>
      r.path.startsWith("/repos/"),
    );
    expect(
      repoCalls.every((r) => r.authorization?.startsWith("token ghs_test_42")),
    ).toBe(true);
    const tokenRequests = github.requests.filter((r) =>
      r.path.includes("/access_tokens"),
    );
    expect(
      tokenRequests.every(
        (r) =>
          JSON.stringify(r.body) ===
            JSON.stringify({ repositories: ["app"] }) ||
          JSON.stringify(r.body) === "{}",
      ),
    ).toBe(true);
  });

  it("takes a reply on its issue as feedback on its open PR, whatever the column", async () => {
    const repo = await makeRepo();
    await webhook(
      "issues",
      "assign",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody: `Please add it.\n\n${SCRIPT}`,
      }),
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    await laptop.worker.runOnce();
    await waitFor(() => github.pulls.length === 1, "PR");

    await webhook(
      "issue_comment",
      "reply",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "This needs the same change upstream too.",
      }),
    );
    const record = await stack.coordinator.coordinator.getPullRequest(
      "acme/app",
      100,
    );
    expect(record?.followUp?.pending).toEqual([
      expect.objectContaining({
        id: "comment:900",
        author: "dana",
        body: "This needs the same change upstream too.",
      }),
    ]);
    // No new task, and no "I'll start when it moves" reply.
    expect(await assignments()).toHaveLength(1);
    expect(
      [...github.comments.values()].some((c) => c.body.includes("kado:hold")),
    ).toBe(false);
  });

  it("answers a mention while it works, stops on cancel, and says when an issue is closed", async () => {
    await webhook(
      "issues",
      "assign",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody: `Please add it.\n\n${SCRIPT}`,
      }),
    );
    const said = () => [...github.comments.values()].map((c) => c.body);
    await webhook(
      "issue_comment",
      "while",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "@kado also add a README",
      }),
    );
    await waitFor(
      () => said().some((b) => b.includes("passed on")),
      "a reply while working",
    );
    expect(await assignments()).toHaveLength(1);

    await webhook(
      "issue_comment",
      "stop",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "@kado cancel",
      }),
    );
    await waitFor(() => said().includes("Stopping."), "cancel reply");
    expect((await assignments())[0]).toMatchObject({ state: "canceled" });

    await webhook(
      "issue_comment",
      "closed",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "@kado one more thing",
        state: "closed",
      }),
    );
    await waitFor(
      () => said().some((b) => b.includes("this issue is closed")),
      "closed reply",
    );
  });

  it("starts nothing for a duplicate delivery", async () => {
    const payload = issuePayload({
      action: "assigned",
      sender: "dana",
      assignee: "kado",
    });
    await webhook("issues", "same-delivery", payload);
    await webhook("issues", "same-delivery", payload);
    expect(await assignments()).toHaveLength(1);
  });

  it("ignores people outside the organization", async () => {
    const response = await webhook(
      "issues",
      "outsider",
      issuePayload({
        action: "assigned",
        sender: "stranger",
        assignee: "kado",
      }),
    );
    expect(response.status).toBe(202);
    expect(await assignments()).toHaveLength(0);
    expect(github.comments.size).toBe(0);
  });

  it("ignores installations owned by anyone it does not serve, without calling GitHub", async () => {
    const payload = issuePayload({
      action: "assigned",
      sender: "dana",
      assignee: "kado",
    });
    payload.repository.owner.login = "stranger-org";
    payload.repository.full_name = "stranger-org/app";
    const before = github.requests.length;
    expect((await webhook("issues", "outside", payload)).status).toBe(202);
    expect(await assignments()).toHaveLength(0);
    expect(github.requests.length).toBe(before);
  });

  it("ignores a skipped repository of a served owner, without calling GitHub", async () => {
    const payload = issuePayload({
      action: "assigned",
      sender: "dana",
      assignee: "kado",
    });
    payload.repository.name = "Sandbox";
    payload.repository.full_name = "acme/Sandbox";
    const before = github.requests.length;
    expect((await webhook("issues", "skipped", payload)).status).toBe(202);
    expect(await assignments()).toHaveLength(0);
    expect(github.requests.length).toBe(before);
  });

  it("ignores its own comments, other bots, and other assignees", async () => {
    await webhook(
      "issue_comment",
      "own",
      issuePayload({
        action: "created",
        sender: "kado-test[bot]",
        senderType: "Bot",
        comment: "@kado status",
      }),
    );
    await webhook(
      "issue_comment",
      "bot",
      issuePayload({
        action: "created",
        sender: "dependabot[bot]",
        senderType: "Bot",
        comment: "@kado please",
      }),
    );
    await webhook(
      "issues",
      "other",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "someone-else",
      }),
    );
    await webhook(
      "issue_comment",
      "no-mention",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "kado might do this",
      }),
    );
    expect(await assignments()).toHaveLength(0);
  });

  it("starts work from a member's mention and honors a requested agent", async () => {
    await webhook(
      "issue_comment",
      "mention",
      issuePayload({
        action: "created",
        sender: "dana",
        comment: "@kado can you take this with codex?",
      }),
    );
    const [assignment] = await assignments();
    expect(assignment).toMatchObject({
      agentProfile: "codex",
      state: "queued",
    });
    expect(await instructionsOf(assignment.assignmentId)).toContain(
      "Request from @dana",
    );
  });

  it("rejects a bad signature before accepting anything", async () => {
    const response = await webhook(
      "issues",
      "forged",
      issuePayload({ action: "assigned", sender: "dana", assignee: "kado" }),
      "sha256=0000",
    );
    expect(response.status).toBe(401);
    expect(await assignments()).toHaveLength(0);
  });

  it("follows the board and repository conventions, and validates the PR in two phases", async () => {
    const repo = await makeRepo();
    github.board.cards.set("I_12", "PVTI_12");
    const set = await stack.admin<{ indexed: number }>(
      "PUT",
      "/v1/admin/boards/acme/1",
      {
        columns: { working: "Doing", review: "Review", stuck: "Icebox" },
        notes: "Branch from main.",
      },
    );
    expect(set).toMatchObject({ status: 200, body: { indexed: 1 } });
    expect(
      (
        await stack.admin("PUT", "/v1/admin/repositories/acme/app", {
          types: { fix: "fix", "*": "feat" },
          checks: { draft: ["build"], ready: ["preview"] },
          notes: "Tests live next to the code.",
        })
      ).status,
    ).toBe(200);

    await webhook(
      "issues",
      "on-board",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody:
          'kado-fake: {"writeFiles":{"greeting.txt":"hello\\n"},"summary":"Added greeting.txt\\nPR title: chore: add a greeting"}',
      }),
    );
    const [queued] = await assignments();
    const instructions = await instructionsOf(queued.assignmentId);
    expect(instructions).toContain("Branch from main.");
    expect(instructions).toContain(
      "## Repository conventions\n\nTests live next to the code.",
    );

    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "succeeded" });
    await waitFor(
      () => statusComment()?.body.includes("waiting for `build`") ?? false,
      "draft comment",
    );
    const [pr] = github.pulls;
    expect(pr).toMatchObject({ draft: true, title: "chore: add a greeting" });
    // chore isn't one of the repository's branch types; it falls back to feat.
    expect(pr.head).toMatch(/^feat\/add-a-greeting-[0-9a-f]{6}$/);
    expect(github.board.columns.get("PVTI_12")).toBe("Doing");

    const checkRun = (deliveryId: string) =>
      webhook("check_run", deliveryId, {
        action: "completed",
        installation: { id: 42 },
        repository: {
          id: 7,
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme", type: "Organization" },
        },
        sender: { login: "github-actions[bot]", type: "Bot" },
        check_run: { pull_requests: [{ number: pr.number }] },
      });

    // The draft's checks pass; the preview check was skipped on the draft.
    github.checkRuns.set("build", "SUCCESS");
    github.checkRuns.set("preview", "SKIPPED");
    await checkRun("ci-1");
    await waitFor(() => !pr.draft, "out of draft");
    await waitFor(
      () => statusComment()?.body.includes("waiting for `preview`") ?? false,
      "preview line",
    );
    // Out of draft and up for review: the card is in Review already.
    expect(github.board.columns.get("PVTI_12")).toBe("Review");

    // The preview passes, but the comment can't be updated this time.
    github.checkRuns.set("preview", "SUCCESS");
    github.failCommentPatches = 1;
    await checkRun("ci-2");
    await waitFor(() => github.failCommentPatches === 0, "failed update");
    expect(github.board.columns.get("PVTI_12")).toBe("Review");

    // The next event brings the comment and the card in line.
    await checkRun("ci-3");
    await waitFor(
      () => statusComment()?.body.includes("is validated") ?? false,
      "validated line",
    );
    await waitFor(
      () => github.board.columns.get("PVTI_12") === "Review",
      "review column",
    );
    expect(statusComment()!.body).toContain("Added greeting.txt");
  });

  it("waits for the card to be ready, then starts and names the PR the agent's way", async () => {
    const repo = await makeRepo();
    github.board.cards.set("I_12", "PVTI_12");
    github.board.columns.set("PVTI_12", "Fridge");
    await stack.admin("PUT", "/v1/admin/boards/acme/1", {
      columns: { working: "Doing", review: "Review" },
      ready: ["Icebox"],
    });

    await webhook(
      "issues",
      "fridge",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody:
          'kado-fake: {"writeFiles":{"greeting.txt":"hello\\n"},"summary":"Added greeting.txt\\nPR title: feat: add a greeting"}',
      }),
    );
    await waitFor(
      () =>
        [...github.comments.values()].some((c) =>
          c.body.includes("I'll start when it moves to Icebox"),
        ),
      "hold comment",
    );
    expect(await assignments()).toEqual([]);

    github.board.columns.set("PVTI_12", "Icebox");
    await webhook("projects_v2_item", "to-icebox", {
      action: "edited",
      installation: { id: 42 },
      organization: { login: "acme" },
      sender: { login: "dana", type: "User" },
      projects_v2_item: {
        node_id: "PVTI_12",
        project_node_id: "P_1",
        content_node_id: "I_12",
      },
    });
    for (let i = 0; i < 100 && (await assignments()).length === 0; i++) {
      await sleep(50);
    }
    expect(await assignments()).toHaveLength(1);

    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "succeeded" });
    await waitFor(() => github.pulls.length === 1, "PR");
    expect(github.pulls[0].title).toBe("feat: add a greeting");
    expect(github.pulls[0].body).not.toContain("PR title:");
  });

  it("opens a draft PR with the changes when the agent fails, and says so", async () => {
    const repo = await makeRepo();
    await webhook(
      "issues",
      "failing",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody:
          'kado-fake: {"writeFiles":{"greeting.txt":"hello\\n"},"status":"failed","summary":"Stopped partway"}',
      }),
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "failed" });
    await waitFor(
      () =>
        statusComment()?.body.includes("Draft PR #100 has the changes") ??
        false,
      "failure comment",
    );
    expect(github.pulls[0].draft).toBe(true);
    expect(statusComment()!.body).toContain("agent failed");
  });

  it("reports a no-change result without opening a PR", async () => {
    const repo = await makeRepo();
    await webhook(
      "issues",
      "nothing",
      issuePayload({
        action: "assigned",
        sender: "dana",
        assignee: "kado",
        issueBody: 'kado-fake: {"summary":"Already done"}',
      }),
    );
    const laptop = await enrollWorker(stack, {
      name: "laptop",
      repo: { path: repo.dir },
      repoName: "acme/app",
    });
    expect(await laptop.worker.runOnce()).toMatchObject({ state: "succeeded" });
    await waitFor(
      () => statusComment()?.body.includes("no changes were needed") ?? false,
      "no-change comment",
    );
    expect(github.pulls).toHaveLength(0);
  });
});
