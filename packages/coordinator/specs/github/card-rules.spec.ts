import { PLAN_MARKER } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import type { ChatModel } from "../../src/assistant/model";
import type { Coordinator } from "../../src/coordinator";
import type { GitHubApp } from "../../src/github/app";
import type { CardPlace, GitHubBoards } from "../../src/github/boards";
import { evaluateRules } from "../../src/github/card-rules";
import { GitHubFollowUps } from "../../src/github/followups";
import { GitHubIntegration } from "../../src/github/integration";

const sampleCase = {
  event: "assigned" as const,
  issue: { ref: "acme/app#3", title: "Fix it", labels: ["security"] },
  boards: [
    {
      name: "acme/1",
      column: "Ready",
      ready: ["Ready"],
      rules: "Security cards need an approved plan.",
    },
  ],
};

const modelReturning = (text: string): ChatModel => ({
  modelId: "test",
  converse: async () =>
    ({
      message: { role: "assistant", content: [{ text }] },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    }) as never,
});

const failingModel = (message: string): ChatModel => ({
  modelId: "test",
  converse: async () => {
    throw new Error(message);
  },
});

describe("evaluateRules", () => {
  it("parses a single raw or fenced JSON ruling", async () => {
    expect(
      await evaluateRules(
        modelReturning('{"start": true, "plan": true, "reason": "security"}'),
        sampleCase,
      ),
    ).toEqual({
      ok: true,
      call: { start: true, plan: true, reason: "security" },
    });

    expect(
      await evaluateRules(
        modelReturning(
          '```json\n{"start": false, "reason": "hold", "say": "Wait for triage."}\n```',
        ),
        sampleCase,
      ),
    ).toEqual({
      ok: true,
      call: { start: false, reason: "hold", say: "Wait for triage." },
    });
  });

  it("rejects multiple JSON objects, surrounding prose, wrong types, and missing models", async () => {
    for (const raw of [
      '{"start": false, "say": "hold"}\n{"start": true}',
      'Here is my decision: {"start": true}',
      '```json\n{"start": true}\n```\n```json\n{"start": false}\n```',
      '{"start": true, "plan": "true"}',
      '{"start": "true"}',
      '{"start": true, "unknown": 1}',
      "sure, go ahead",
    ]) {
      const result = await evaluateRules(modelReturning(raw), sampleCase);
      expect(result.ok).toBe(false);
    }

    expect(await evaluateRules(undefined, sampleCase)).toEqual({
      ok: false,
      error: "no_model",
    });
    expect(await evaluateRules(failingModel("throttled"), sampleCase)).toEqual({
      ok: false,
      error: "throttled",
    });
  });
});

const fakeApp = (): GitHubApp =>
  ({
    accountLogin: "kado",
    botLogin: "kado-bot[bot]",
    serves: () => true,
    servesRepository: () => true,
    installationFor: async () => 1,
    status: async () => 204,
    request: async () => ({ id: 1 }),
  }) as unknown as GitHubApp;

describe("fail-closed board rules gating", () => {
  const checkHold = async (
    event: "assigned" | "mentioned" | "recheck",
    place: CardPlace,
    router: () => Promise<ChatModel | undefined>,
  ) => {
    const logs: Array<Record<string, unknown>> = [];
    const boards = {
      boardsFor: async () => [
        {
          board: "acme/1",
          projectId: "P1",
          itemId: "PVTI_1",
          settings: {
            columns: { working: "Doing" },
            ...(place.ready.length ? { ready: place.ready } : {}),
            ...(place.rules ? { rules: place.rules } : {}),
          },
        },
      ],
      gatedPlaces: async () => [place],
      readyBoardsOf: async () => [],
    } as unknown as GitHubBoards;

    const integration = new GitHubIntegration(
      fakeApp(),
      "secret",
      (line) => logs.push(line),
      boards,
      undefined,
      undefined,
      undefined,
      undefined,
      { router, instructions: async () => "" },
    );

    const task = {
      title: "Fix auth",
      repository: "acme/app",
      instructions: "Do it",
      source: {
        kind: "github",
        link: "https://github.com/acme/app/issues/3",
        context: {
          installationId: 1,
          owner: "acme",
          repo: "app",
          issueNumber: 3,
          issueLabels: "security",
        },
      },
    };

    const result = await (
      integration as unknown as {
        readiness: (
          id: string,
          t: typeof task,
          e: "assigned" | "mentioned" | "recheck",
        ) => Promise<Record<string, unknown>>;
      }
    ).readiness("I_3", task, event);
    return { result, logs };
  };

  it("holds with unverified when rules cannot be evaluated, even on mention or in Ready", async () => {
    const place: CardPlace = {
      board: "acme/1",
      name: "acme/1",
      column: "Ready",
      ready: ["Ready"],
      rules: "Security cards need an approved plan.",
    };

    for (const event of ["assigned", "mentioned"] as const) {
      const { result, logs } = await checkHold(event, place, async () =>
        failingModel("router outage"),
      );
      expect(result).toMatchObject({ ready: false, reason: "unverified" });
      expect(logs.some((l) => l.msg === "kado.card_rules_unverified")).toBe(
        true,
      );
    }

    // Rules-only board (no ready columns) with missing router also fails closed.
    const rulesOnly: CardPlace = {
      board: "acme/1",
      name: "acme/1",
      ready: [],
      rules: "Hold blocked cards.",
    };
    const { result } = await checkHold(
      "assigned",
      rulesOnly,
      async () => undefined,
    );
    expect(result).toMatchObject({ ready: false, reason: "unverified" });
  });
});

describe("GitHub plan approval mention guard", () => {
  const waitingTask = (instructions: string) => ({
    taskId: "t1",
    waiting: { assignmentId: "a1", question: "Plan" },
    assignmentIds: ["a1"],
    instructions,
  });

  it("ignores unmentioned issue comments while a plan is pending approval", async () => {
    const answers: Array<string> = [];
    const coordinator = {
      taskForConversation: async () =>
        waitingTask(`Do it\n\n${PLAN_MARKER}\nPlan first.`),
      activeAssignment: async () => undefined,
      getAssignment: async () => ({
        assignmentId: "a1",
        instructions: `Do it\n\n${PLAN_MARKER}\nPlan first.`,
        planApproved: false,
      }),
      answer: async (_taskId: string, text: string) => {
        answers.push(text);
        return "resumed";
      },
    } as unknown as Coordinator;

    const integration = new GitHubIntegration(
      fakeApp(),
      "secret",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      coordinator,
    );

    const callAnswered = (text: string) =>
      (
        integration as unknown as {
          answered: (
            i: number,
            repo: { full_name: string; owner: { login: string; type: string } },
            conv: string,
            sender: string,
            body: string,
          ) => Promise<boolean>;
        }
      ).answered(
        1,
        {
          full_name: "acme/app",
          owner: { login: "acme", type: "Organization" },
        },
        "github:I_1",
        "alice",
        text,
      );

    expect(await callAnswered("Approved?")).toBe(false);
    expect(await callAnswered("approved")).toBe(false);
    expect(answers).toEqual([]);

    expect(await callAnswered("@kado approved")).toBe(true);
    expect(answers).toEqual(["approved"]);
  });

  it("ignores unmentioned PR comments while a follow-up plan is pending approval", async () => {
    const answers: Array<string> = [];
    const coordinator = {
      getPullRequest: async () => ({
        repository: "acme/app",
        number: 7,
        taskId: "t1",
        followUp: { pending: [], runs: 0, waiting: true },
      }),
      getTask: async () => waitingTask(`Do it\n\n${PLAN_MARKER}\nPlan first.`),
      activeAssignment: async () => undefined,
      getAssignment: async () => ({
        assignmentId: "a1",
        instructions: `Do it\n\n${PLAN_MARKER}\nPlan first.`,
        planApproved: false,
      }),
      answer: async (_taskId: string, text: string) => {
        answers.push(text);
        return "resumed";
      },
      countTouch: async () => undefined,
      changeFollowUp: async () => undefined,
      updatePullRequest: async () => undefined,
    } as unknown as Coordinator;

    const followUps = new GitHubFollowUps(
      fakeApp(),
      coordinator,
      () => 0,
      () => {},
    );
    const feedback = (body: string) => ({
      id: "c1",
      kind: "comment" as const,
      author: "alice",
      body,
      at: "2026-12-14T00:00:00Z",
    });

    expect(
      await followUps.onFeedback("acme/app", 7, 1, feedback("approved")),
    ).toBe(false);
    expect(answers).toEqual([]);

    expect(
      await followUps.onFeedback("acme/app", 7, 1, feedback("@kado approved")),
    ).toBe(true);
    expect(answers).toEqual(["approved"]);
  });
});
