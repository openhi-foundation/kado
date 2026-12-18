import { describe, expect, it } from "bun:test";
import { GitHubIntegration, rerunRole, type GitHubApp } from "../src";

const repository = {
  id: 1,
  name: "app",
  full_name: "acme/app",
  default_branch: "main",
  owner: { login: "acme", type: "Organization" },
};

const issue = (labels: Array<string> = []) => ({
  node_id: "I_9",
  number: 9,
  title: "Login is broken",
  body: "It 500s.",
  html_url: "https://github.com/acme/app/issues/9",
  state: "open",
  labels: labels.map((name) => ({ name })),
  assignees: [{ login: "kado" }],
});

/** A GitHub App where only `dana` is a member of acme. */
const fakeApp = () =>
  ({
    accountLogin: "kado",
    botLogin: "kado-test[bot]",
    serves: () => true,
    servesRepository: () => true,
    status: async (_id: number, _method: string, path: string) =>
      path.endsWith("/members/dana") ? 204 : 404,
    request: async (_id: number, method: string, path: string) => {
      if (method === "GET" && path.includes("/comments")) return [];
      if (method === "GET" && /\/(reviews|commits|files)\?/.test(path)) {
        return [];
      }
      return { id: 1 };
    },
    graphql: async () => ({}),
    installationFor: async () => 1,
    requestRendered: async () => ({ body_html: "" }),
  }) as unknown as GitHubApp;

/** A task paused in `role`, with the coordinator parts a re-route touches. */
const setup = (paused: "active" | "wait" = "active", role = "sr-engineer") => {
  const superseded: Array<string> = [];
  const assignment = {
    assignmentId: "asg_1",
    state: paused === "active" ? "waiting_for_input" : "succeeded",
    role: { name: role },
  };
  const task = {
    taskId: "tsk_1",
    assignmentIds: ["asg_1"],
    ...(paused === "wait" ? { waiting: { assignmentId: "asg_1" } } : {}),
  };
  const known = new Set(["qa", "architect", "sr-engineer"]);
  const base = {
    labelPrefix: async () => "role:",
    taskForConversation: async () => task,
    activeAssignment: async () =>
      paused === "active" && !superseded.length ? assignment : undefined,
    getAssignment: async () => assignment,
    roleFor: async (_owner: string, name: string) =>
      known.has(name) ? { name, machine: true, size: "medium" } : undefined,
    supersede: async (taskId: string) => {
      superseded.push(taskId);
      return true;
    },
    openTask: async () =>
      paused === "active" && !superseded.length
        ? { task, active: assignment }
        : undefined,
    startLabel: async () => "kado",
    keepImages: async () => [],
    claimEvent: async () => true,
  };
  const coordinator = new Proxy(base, {
    // Whatever else a new task reads comes back empty.
    get: (target, name) =>
      name in target
        ? target[name as keyof typeof target]
        : async () => undefined,
  }) as never;
  const integration = new GitHubIntegration(
    fakeApp(),
    "s",
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    coordinator,
  );
  const send = (
    event: string,
    body: Record<string, unknown>,
    sender = "dana",
    type = "User",
  ) =>
    integration.normalize({
      deliveryId: `d-${Math.random()}`,
      receivedAt: "2026-01-01T00:00:00Z",
      payload: {
        event,
        body: {
          installation: { id: 1 },
          repository,
          sender: { login: sender, type },
          issue: issue(),
          ...body,
        },
      },
    } as never);
  const comment = (text: string, sender?: string, type?: string) =>
    send(
      "issue_comment",
      {
        action: "created",
        comment: {
          id: 5,
          body: text,
          user: { login: sender ?? "dana" },
          html_url: "u",
        },
      },
      sender,
      type,
    );
  const labeled = (name: string, sender?: string) =>
    send(
      "issues",
      { action: "labeled", label: { name }, issue: issue([name]) },
      sender,
    );
  const assigned = (sender?: string) =>
    send("issues", { action: "assigned", assignee: { login: "kado" } }, sender);
  return { superseded, comment, labeled, assigned };
};

describe("re-routing a paused card", () => {
  it("reads the role a comment asks to re-run as, rejecting negated or embedded prose", () => {
    expect(rerunRole("@kado re-run as qa", "kado")).toBe("qa");
    expect(rerunRole("please run this as an Architect", "kado")).toBe(
      "architect",
    );
    expect(rerunRole("thanks, looks good", "kado")).toBeUndefined();
    expect(rerunRole("Do not rerun as QA", "kado")).toBeUndefined();
    expect(rerunRole("@kado do not rerun as QA", "kado")).toBeUndefined();
    expect(
      rerunRole("Can we switch to designer later?", "kado"),
    ).toBeUndefined();
  });

  it("supersedes the paused run and starts the asked-for role from a member's mentioned comment", async () => {
    const s = setup();
    expect(await s.comment("re-run as qa")).toBeUndefined();
    expect(s.superseded).toEqual([]);
    const task = await s.comment("@kado re-run as qa");
    expect(s.superseded).toEqual(["tsk_1"]);
    expect(task).toMatchObject({
      repository: "acme/app",
      role: { name: "qa" },
      expectConversation: { name: "github:I_9", taskId: "tsk_1" },
    });
  });

  it("re-routes a card whose run already finished waiting", async () => {
    const s = setup("wait");
    const task = await s.comment("@kado run as architect");
    expect(s.superseded).toEqual(["tsk_1"]);
    expect(task).toMatchObject({ role: { name: "architect" } });
  });

  it("re-routes when a member adds a different role label", async () => {
    const s = setup();
    const task = await s.labeled("role:qa");
    expect(s.superseded).toEqual(["tsk_1"]);
    expect(task).toMatchObject({ role: { name: "qa" } });
  });

  it("leaves the run alone for a label naming its own role", async () => {
    const s = setup("active", "qa");
    expect(await s.labeled("role:qa")).toBeUndefined();
    expect(s.superseded).toEqual([]);
  });

  it("re-runs the router when a member assigns Kado again", async () => {
    const s = setup();
    const task = await s.assigned();
    expect(s.superseded).toEqual(["tsk_1"]);
    expect(task).toMatchObject({
      repository: "acme/app",
      expectConversation: { name: "github:I_9", taskId: "tsk_1" },
    });
  });

  it("ignores a non-member's comment, label or assignment", async () => {
    const s = setup();
    expect(await s.comment("@kado re-run as qa", "mallory")).toBeUndefined();
    expect(await s.labeled("role:qa", "mallory")).toBeUndefined();
    expect(await s.assigned("mallory")).toBeUndefined();
    expect(s.superseded).toEqual([]);
  });

  it("never lets a bot, a worker's own comment included, change the role", async () => {
    const s = setup();
    expect(
      await s.comment("@kado re-run as qa", "kado-test[bot]", "Bot"),
    ).toBeUndefined();
    expect(s.superseded).toEqual([]);
  });

  it("ignores a request for a role that doesn't exist", async () => {
    const s = setup();
    await s.comment("@kado re-run as wizard");
    expect(s.superseded).toEqual([]);
  });
});
