import { describe, expect, it } from "bun:test";
import { actionTools } from "../../src/assistant/action-tools";
import type { AssistantContext } from "../../src/assistant/assistant";
import type { AssistantGitHub } from "../../src/assistant/github";
import type { Proposals } from "../../src/assistant/proposals";
import type { Coordinator } from "../../src/coordinator";
import type { GitHubApp } from "../../src/github/app";
import { STOP } from "../../src/github/followups";
import {
  AGENT_NAMES,
  GitHubIntegration,
  requestedAgent,
} from "../../src/github/integration";
import { QA } from "../../src/github/qa";
import { REVIEW } from "../../src/github/reviews";
import { capabilitiesOf, KNOWN_AGENTS } from "../../src/roles";

describe("GitHub command trigger tightening", () => {
  it("matches explicit STOP commands without matching code feedback", () => {
    for (const yes of [
      "stop",
      "stop.",
      "please stop",
      "stop please",
      "stop, I'll take it",
      "stop working on this",
      "pause here",
      "hands off",
      "leave it to us",
      "leave this alone.",
    ]) {
      expect(STOP.test(yes)).toBe(true);
    }
    for (const no of [
      "stop logging credentials",
      "please stop logging credentials",
      "stop please fix this",
      "please stop?",
      "pause the animation on hover",
      "leave this field nullable",
      "stop?",
    ]) {
      expect(STOP.test(no)).toBe(false);
    }
  });

  it("matches explicit REVIEW and QA commands without catching normal work", () => {
    expect(REVIEW.test("review this PR please")).toBe(true);
    expect(REVIEW.test("review comments from Alice need fixing")).toBe(false);

    expect(QA.test("please qa it on staging")).toBe(true);
    expect(QA.test("qa this only in Safari\n1. Open home")).toBe(true);
    expect(QA.test("qa environment is broken, fix config")).toBe(false);
    expect(QA.test("test this edge case in unit tests and commit")).toBe(false);
  });
});

describe("dependency wait protection on webhook reassignment and workOnIssue", () => {
  const repository = {
    id: 1,
    name: "app",
    full_name: "acme/app",
    default_branch: "main",
    owner: { login: "acme", type: "Organization" },
  };

  const build = (depState: "open" | "closed") => {
    const answers: Array<{ taskId: string; text: string; by?: string }> = [];
    const superseded: Array<string> = [];
    const removedWaits: Array<string> = [];
    const task = {
      taskId: "tsk_wait",
      assignmentIds: ["asg_1"],
      source: {
        kind: "github",
        context: { owner: "acme", repo: "app", issueNumber: 14 },
      },
      waiting: {
        assignmentId: "asg_1",
        question: "Waiting on acme/app#11",
        on: ["acme/app#11"],
      },
    };
    const app = {
      accountLogin: "kado",
      botLogin: "kado-bot[bot]",
      serves: () => true,
      servesRepository: () => true,
      installationFor: async () => 1,
      status: async () => 204,
      request: async (_id: number, _method: string, path: string) => {
        if (path.endsWith("/issues/11")) {
          return {
            number: 11,
            state: depState,
            ...(depState === "closed" ? { state_reason: "completed" } : {}),
          };
        }
        if (path.endsWith("/issues/14")) {
          return {
            number: 14,
            node_id: "I_14",
            state: "open",
            title: "Dependent task",
            body: "",
            labels: [],
            assignees: [{ login: "kado" }],
          };
        }
        return repository;
      },
    } as unknown as GitHubApp;

    const coordinator = {
      taskForConversation: async () => task,
      getTask: async () => task,
      openTask: async () => undefined,
      activeAssignment: async () => undefined,
      getAssignment: async () => ({
        assignmentId: "asg_1",
        instructions: "Do work",
      }),
      supersede: async (taskId: string) => {
        superseded.push(taskId);
        return true;
      },
      answer: async (taskId: string, text: string, by?: string) => {
        answers.push({ taskId, text, by });
        return "resumed";
      },
      removeWaitOn: async (ref: string) => {
        removedWaits.push(ref);
      },
      pools: {
        drinking: async () => undefined,
      },
      startLabel: async () => "kado",
      labelPrefix: async () => "role:",
      claimEvent: async () => true,
    } as unknown as Coordinator;

    const integration = new GitHubIntegration(
      app,
      "secret",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      coordinator,
    );
    return {
      integration,
      answers,
      superseded,
      removedWaits,
      coordinator,
      task,
    };
  };

  it("never supersedes or fabricates an override when reassigning an issue with open dependencies", async () => {
    const { integration, answers, superseded } = build("open");
    const task = await integration.normalize({
      deliveryId: "d-assign",
      receivedAt: "2026-12-14T00:00:00Z",
      payload: {
        event: "issues",
        body: {
          action: "assigned",
          installation: { id: 1 },
          repository,
          sender: { login: "alice", type: "User" },
          assignee: { login: "kado" },
          issue: {
            node_id: "I_14",
            number: 14,
            title: "Dependent task",
            body: "",
            state: "open",
            labels: [],
            assignees: [{ login: "kado" }],
          },
        },
      },
    } as never);

    expect(task).toBeUndefined();
    expect(superseded).toEqual([]);
    expect(answers).toEqual([]);
  });

  it("resumes honestly via settle when dependencies have landed on restart", async () => {
    const { integration, answers, superseded } = build("closed");
    const result = await integration.workOnIssue({
      repository: "acme/app",
      number: 14,
      requestedBy: "alice",
    });

    expect(result).toEqual({ taskId: "tsk_wait" });
    expect(superseded).toEqual([]);
    expect(answers).toHaveLength(1);
    expect(answers[0].text).toContain("landed");
    expect(answers[0].text).not.toContain("overrode");
    expect(answers[0].text).not.toContain("without waiting");
  });

  it("ignores unmentioned comments while waiting on dependencies and teammate-directed comments", async () => {
    const { integration, answers } = build("open");
    const callAnswered = (body: string) =>
      (
        integration as unknown as {
          answered: (
            i: number,
            repo: typeof repository,
            conv: string,
            sender: string,
            text: string,
          ) => Promise<boolean>;
        }
      ).answered(1, repository, "github:I_14", "alice", body);

    expect(await callAnswered("FYI checking on #11")).toBe(false);
    expect(await callAnswered("@bob can you review #11?")).toBe(false);
    expect(answers).toEqual([]);
  });

  it("does not take an unmentioned cancel or stop as the answer to a plain question", async () => {
    const { integration, answers, coordinator, task } = build("open");
    const plain = { ...task, waiting: undefined };
    Object.assign(coordinator, {
      taskForConversation: async () => plain,
      activeAssignment: async () => ({
        assignmentId: "asg_1",
        state: "waiting_for_input",
        instructions: "Do work",
      }),
    });
    const callAnswered = (body: string) =>
      (
        integration as unknown as {
          answered: (
            i: number,
            repo: typeof repository,
            conv: string,
            sender: string,
            text: string,
          ) => Promise<boolean>;
        }
      ).answered(1, repository, "github:I_14", "alice", body);

    expect(await callAnswered("cancel")).toBe(false);
    expect(await callAnswered("stop")).toBe(false);
    expect(answers).toEqual([]);
    expect(await callAnswered("use option b")).toBe(true);
    expect(answers).toHaveLength(1);
  });

  it("answers a reconciliation_required wait after lease expiry while preserving plan mention gate", async () => {
    const { integration, answers, coordinator, task } = build("open");
    const expiredWait = { ...task, waiting: undefined };
    Object.assign(coordinator, {
      taskForConversation: async () => expiredWait,
      activeAssignment: async () => ({
        assignmentId: "asg_recon_1",
        state: "reconciliation_required",
        instructions: "Do work\n\n## Plan approval required",
        question: "Approve the plan?\n\n<!-- kado:plan -->",
      }),
    });
    Object.assign(integration, {
      isMember: async (_id: number, _repo: unknown, who: string) =>
        who !== "outsider",
    });
    const callAnswered = (body: string, sender = "alice") =>
      (
        integration as unknown as {
          answered: (
            i: number,
            repo: typeof repository,
            conv: string,
            sender: string,
            text: string,
          ) => Promise<boolean>;
        }
      ).answered(1, repository, "github:I_14", sender, body);

    expect(await callAnswered("looks good")).toBe(false);
    expect(await callAnswered("@kado looks good", "outsider")).toBe(true);
    expect(answers).toEqual([]);
    expect(await callAnswered("@kado approved", "alice")).toBe(true);
    expect(answers).toEqual([
      { taskId: task.taskId, text: "approved", by: "alice" },
    ]);
  });

  it("exposes waitingOn from start_work without toggling assignees, and forwards explicit overrides", async () => {
    const githubCalls: Array<{ method: string; path: string }> = [];
    const startCalls: Array<{ overrideDependencies?: boolean }> = [];
    const waitingTask = {
      taskId: "tsk_wait",
      waiting: { assignmentId: "asg_1", on: ["acme/app#11"] },
    };
    const tools = actionTools({
      github: {
        kadoLogin: "kado",
        visibleOwner: () => {},
        requireRole: async () => {},
        issue: async () => ({ node_id: "I_14", state: "open" }),
        coveringPull: async () => undefined,
        issueRequest: async (
          _owner: string,
          _repo: string,
          method: string,
          path: string,
        ) => {
          githubCalls.push({ method, path });
          return {};
        },
      } as unknown as AssistantGitHub,
      proposals: {} as Proposals,
      coordinator: {
        openTask: async () => undefined,
        taskForConversation: async () => waitingTask,
        watchIssue: async () => undefined,
        putConversation: async () => undefined,
      } as unknown as Coordinator,
      startIssue: async (args) => {
        startCalls.push({ overrideDependencies: args.overrideDependencies });
        return args.overrideDependencies
          ? { taskId: "tsk_wait" }
          : { waitingOn: ["acme/app#11"], taskId: "tsk_wait" };
      },
    });
    const startWork = tools.find((t) => t.spec.name === "start_work")!;
    const ctx = {
      surface: "slack",
      team: "T1",
      channel: "C1",
      threadTs: "dm",
      login: "alice",
      owners: ["acme"],
      write: async () => true,
    } as unknown as AssistantContext;

    const held = await startWork.run({ item: "acme/app#14" }, ctx);
    expect(held).toMatchObject({ waitingOn: ["acme/app#11"] });
    expect(githubCalls).toEqual([]);
    expect(startCalls).toEqual([{ overrideDependencies: undefined }]);

    const overridden = await startWork.run(
      { item: "acme/app#14", override_dependencies: true },
      ctx,
    );
    expect(overridden).toMatchObject({ started: "acme/app#14" });
    expect(startCalls.at(-1)).toEqual({ overrideDependencies: true });
    expect(githubCalls.some((c) => c.method === "POST")).toBe(true);
  });
});

describe("known agent SSOT", () => {
  it("shares one known-agent list between roles and GitHub integration", () => {
    expect(AGENT_NAMES).toBe(KNOWN_AGENTS);
    expect(KNOWN_AGENTS).toEqual(["claude", "codex", "opencode"]);
    expect(requestedAgent("run with codex")).toBe("codex");
    expect(requestedAgent("run", ["kado:opencode"])).toBe("opencode");
    expect(
      capabilitiesOf(
        {},
        {
          capabilities: [],
          profiles: [{ id: "p1", agent: "claude", capabilities: [] }],
        },
      ).anyAgent,
    ).toBeUndefined();
    expect(
      capabilitiesOf(
        {},
        {
          capabilities: [],
          profiles: [{ id: "p2", agent: "custom", capabilities: [] }],
        },
      ).anyAgent,
    ).toBe(true);
  });
});
