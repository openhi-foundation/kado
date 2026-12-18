import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeAgent } from "@kado/agents";
import type { DynamoDbLocal } from "@kado/coordinator";
import { defaultOodaLoop, setDecoyKey } from "@kado/protocol";
import { GuardServer } from "@kado/worker";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";
import { enrollWorker, makeRepo, sharedDynamo, startStack } from "../src";
import type { Stack } from "../src";

/**
 * End-to-end scenario proving Org -> Repo -> Default OODA inheritance,
 * phase-gated permissions, graduated Dockerfile skill nudges/injection through
 * the central hook loopback endpoint, and SHA-256 phase receipts returned to
 * the coordinator.
 */

let dynamo: DynamoDbLocal;
let stack: Stack;
let guard: GuardServer | undefined;

beforeAll(async () => {
  setDecoyKey("test-decoy-key-".padEnd(40, "k"));
  dynamo = await sharedDynamo();
}, 120_000);

afterAll(async () => {
  setDecoyKey(undefined);
  await dynamo?.stop();
});

const runPreToolShim = async (
  shimPath: string,
  url: string,
  payload: unknown,
): Promise<Record<string, unknown>> => {
  const child = spawn(
    "node",
    [shimPath, "--harness", "claude", "--event", "pre-tool", "--url", url],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stdin.end(JSON.stringify(payload));
  await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  return z.record(z.string(), z.unknown()).parse(JSON.parse(stdout.trim()));
};

afterEach(async () => {
  await guard?.close();
  guard = undefined;
  await stack?.stop();
});

const describeRun = async (assignmentId: string) => {
  const res = await stack.admin<{
    assignment: { state: string; reason?: string };
    events: Array<{ eventType: string; data?: Record<string, unknown> }>;
  }>("GET", `/v1/admin/assignments/${assignmentId}`);
  return res.body;
};

describe("OODA metaharness loop end-to-end", () => {
  it("resolves OODA loop + Dockerfile GFL hooks, enforces phases, injects skills, and records phaseReceipts", async () => {
    stack = await startStack(dynamo, { leaseMs: 10_000 });
    const repo = await makeRepo();
    const coord = stack.coordinator.coordinator;

    await coord.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
      defaultHookWorkflows: [
        {
          name: "org-baseline",
          version: "1",
          skills: [],
          rules: [
            {
              id: "org-block-env-write",
              title: "Block .env writes at org level",
              events: ["pre-tool"],
              phases: ["*"],
              tools: ["write", "create", "edit"],
              pathGlobs: ["**/.env*"],
              commandPatterns: [],
              decision: "deny",
              dedupe: "none",
              stopAttempt: true,
            },
          ],
        },
      ],
    });

    await coord.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      phaseOverrides: {
        observe: {
          permissions: { network: "deny" },
        },
      },
      skills: [
        {
          name: "docker-opt",
          summary: "BuildKit multi-stage Docker optimization",
          content: "Use multi-stage builds with BuildKit cache mounts.",
        },
      ],
      hookWorkflows: [
        {
          name: "docker-guidance",
          version: "1",
          skills: [],
          rules: [
            {
              id: "docker-read-nudge",
              title: "Nudge on Dockerfile read",
              events: ["pre-tool"],
              phases: ["observe", "act"],
              tools: ["read"],
              pathGlobs: ["**/Dockerfile*"],
              commandPatterns: [],
              decision: "nudge",
              dedupe: "once-per-phase",
              skill: "docker-opt",
              message:
                "Consider invoking docker-opt when reviewing Dockerfiles.",
              stopAttempt: false,
            },
            {
              id: "docker-edit-nudge",
              title: "Stronger nudge on Dockerfile edit",
              events: ["pre-tool"],
              phases: ["act"],
              tools: ["edit"],
              pathGlobs: ["**/Dockerfile*"],
              commandPatterns: [],
              decision: "nudge",
              dedupe: "once-per-phase",
              skill: "docker-opt",
              message: "Invoke docker-opt before editing a Dockerfile.",
              stopAttempt: false,
            },
            {
              id: "docker-create-inject",
              title: "Force-inject docker-opt on Dockerfile create",
              events: ["pre-tool"],
              phases: ["act"],
              tools: ["create", "write"],
              pathGlobs: ["**/Dockerfile*"],
              commandPatterns: [],
              decision: "inject",
              dedupe: "once-per-phase",
              skill: "docker-opt",
              message: "Injecting docker-opt skill for new Dockerfile.",
              stopAttempt: false,
            },
          ],
        },
      ],
    });

    const { assignmentId } = await stack.queueTask(
      "ooda-docker-task",
      {
        writeFiles: { Dockerfile: "FROM node:24-slim\n" },
      },
      { repository: "acme/app" },
    );

    const seenPhases: string[] = [];
    const seenPhasePermissions: Array<{
      phase: string;
      writes?: string;
    }> = [];
    const hookDecisions: Array<{
      phase: string;
      tool: string;
      decision: string;
      injectedSkill?: string;
    }> = [];

    const agent = new FakeAgent();
    const baseRun = agent.run.bind(agent);
    agent.run = async (context) => {
      const phase = context.activePhase?.phase ?? "none";
      seenPhases.push(phase);
      seenPhasePermissions.push({
        phase,
        writes: context.activePhase?.permissions.writes,
      });
      const baseHookUrl = context.hookEndpoint?.url;
      if (baseHookUrl) {
        if (phase === "observe") {
          const writeTry = await fetch(`${baseHookUrl}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Write",
              tool_input: { file_path: "src/app.ts", content: "x" },
            }),
          });
          const writeReply = (await writeTry.json()) as { decision: string };
          hookDecisions.push({
            phase,
            tool: "Write",
            decision: writeReply.decision,
          });

          const readTry = await fetch(`${baseHookUrl}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Read",
              tool_input: { file_path: "Dockerfile" },
            }),
          });
          const readReply = (await readTry.json()) as { decision: string };
          hookDecisions.push({
            phase,
            tool: "Read",
            decision: readReply.decision,
          });
        } else if (phase === "orient" || phase === "decide") {
          const filePath =
            phase === "orient"
              ? "docs/orient-notes.md"
              : "plans/decide-plan.md";
          const writeTry = await fetch(`${baseHookUrl}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Write",
              tool_input: { file_path: filePath, content: "# notes\n" },
            }),
          });
          const writeReply = (await writeTry.json()) as { decision: string };
          hookDecisions.push({
            phase,
            tool: "Write",
            decision: writeReply.decision,
          });
        } else if (phase === "act") {
          const editTry = await fetch(`${baseHookUrl}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Edit",
              tool_input: {
                file_path: "Dockerfile",
                new_string: "FROM node:24-alpine",
              },
            }),
          });
          const editReply = (await editTry.json()) as { decision: string };
          hookDecisions.push({
            phase,
            tool: "Edit",
            decision: editReply.decision,
          });

          const createTry = await fetch(`${baseHookUrl}/hook/claude/pre-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Write",
              tool_input: {
                file_path: "infra/Dockerfile.prod",
                content: "FROM node:24-alpine\n",
              },
            }),
          });
          const createReply = (await createTry.json()) as {
            decision: string;
            injectedSkills: Array<{ name: string }>;
          };
          hookDecisions.push({
            phase,
            tool: "Write:Dockerfile.prod",
            decision: createReply.decision,
            injectedSkill: createReply.injectedSkills[0]?.name,
          });
        }
      }
      if (phase === "act") {
        const res = await baseRun(context);
        if (baseHookUrl) {
          await fetch(`${baseHookUrl}/hook/claude/post-tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tool_name: "Write",
              tool_input: {
                file_path: "Dockerfile",
                content: "FROM node:24-slim\n",
              },
              tool_response: "ok",
            }),
          });
        }
        return res;
      }
      const decisionLine =
        phase === "decide"
          ? "\nDecision: proceed"
          : phase === "verify"
            ? "\nDecision: pass"
            : "";
      return baseRun({
        ...context,
        assignment: {
          ...context.assignment,
          instructions: JSON.stringify({
            summary: `completed ${phase}${decisionLine}`,
          }),
        },
      });
    };

    guard = new GuardServer();
    await guard.start();
    const laptop = await enrollWorker(stack, {
      name: "laptop-ooda",
      repo: { path: repo.dir },
      repoName: "acme/app",
      agent,
      guard,
    });
    const done = await laptop.worker.runOnce();
    expect(done).toMatchObject({ kind: "finished", state: "succeeded" });

    const described = await describeRun(assignmentId);
    expect(described.assignment.state).toBe("succeeded");
    const assignment = await coord.getAssignment(assignmentId);
    const attempt = assignment?.currentAttemptId
      ? await coord.getAttempt(assignmentId, assignment.currentAttemptId)
      : undefined;
    expect(attempt).toBeDefined();
    const receipts = attempt?.phaseReceipts ?? [];
    expect(receipts.map((r) => r.phase)).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(
      receipts.every(
        (r) => r.status === "passed" && /^[a-f0-9]{64}$/.test(r.treeHash ?? ""),
      ),
    ).toBe(true);
    expect(receipts[3]?.evidence).toContain("write:Dockerfile");
    expect(receipts[1]?.treeHash).toBe(receipts[0]?.treeHash);
    expect(receipts[2]?.treeHash).toBe(receipts[1]?.treeHash);
    expect(receipts[3]?.treeHash).not.toBe(receipts[2]?.treeHash);
    expect(receipts[4]?.treeHash).toBe(receipts[3]?.treeHash);
    expect(seenPhases).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(seenPhasePermissions).toEqual([
      { phase: "observe", writes: "deny" },
      { phase: "orient", writes: "deny" },
      { phase: "decide", writes: "deny" },
      { phase: "act", writes: "workspace" },
      { phase: "verify", writes: "deny" },
    ]);
    expect(hookDecisions).toEqual([
      { phase: "observe", tool: "Write", decision: "deny" },
      { phase: "observe", tool: "Read", decision: "nudge" },
      { phase: "orient", tool: "Write", decision: "deny" },
      { phase: "decide", tool: "Write", decision: "deny" },
      { phase: "act", tool: "Edit", decision: "nudge" },
      {
        phase: "act",
        tool: "Write:Dockerfile.prod",
        decision: "inject",
        injectedSkill: "docker-opt",
      },
    ]);

    const eventTypes = new Set(described.events.map((e) => e.eventType));
    expect(eventTypes.has("phase.started")).toBe(true);
    expect(eventTypes.has("phase.completed")).toBe(true);
    expect(eventTypes.has("skill.nudged")).toBe(true);
    expect(eventTypes.has("skill.injected")).toBe(true);
  });

  it("pauses on mid-loop Question: in Observe, waits on coordinator, resumes Observe on answer, and completes Act & Verify", async () => {
    stack = await startStack(dynamo, { leaseMs: 3_000 });
    const repo = await makeRepo();
    const coord = stack.coordinator.coordinator;

    await coord.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await coord.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
    });

    const { taskId, assignmentId } = await stack.queueTask(
      "ooda-question-task",
      {
        writeFiles: { "out.txt": "after answer\n" },
        summary: "finished act",
      },
      { repository: "acme/app" },
    );

    const seenPhases: string[] = [];
    let askedOnce = false;
    let observedWorkdir = "";
    let resumedSessionId: string | undefined;
    let resumedObservePrompt = "";
    const agent = new FakeAgent();
    const baseRun = agent.run.bind(agent);
    agent.run = async (context) => {
      const phase = context.activePhase?.phase ?? "none";
      seenPhases.push(phase);
      if (phase === "observe" && !askedOnce) {
        askedOnce = true;
        observedWorkdir = context.workdir;
        return {
          status: "completed",
          summary: "Checked repo.\n\nQuestion: Which environment?",
          sessionId: "fake-ooda-session",
        };
      }
      if (phase === "observe") {
        resumedSessionId = context.resume?.sessionId;
        resumedObservePrompt = context.resume?.prompt ?? "";
      }
      if (phase === "act") {
        return baseRun(context);
      }
      const decisionLine =
        phase === "decide"
          ? "\nDecision: proceed"
          : phase === "verify"
            ? "\nDecision: pass"
            : "";
      return baseRun({
        ...context,
        assignment: {
          ...context.assignment,
          instructions: JSON.stringify({
            summary: `completed ${phase}${decisionLine}`,
          }),
        },
      });
    };

    guard = new GuardServer();
    await guard.start();
    const laptop = await enrollWorker(stack, {
      name: "laptop-ooda-question",
      repo: { path: repo.dir },
      repoName: "acme/app",
      agent,
      guard,
      questionHoldMs: 20_000,
    });

    const waitingForInput = Promise.withResolvers<void>();
    const baseWait = coord.wait.bind(coord);
    coord.wait = async (workerRecord, id, request) => {
      await baseWait(workerRecord, id, request);
      if (id === assignmentId) {
        waitingForInput.resolve();
      }
    };

    const running = laptop.worker.runOnce();
    await waitingForInput.promise;

    const waiting = await coord.getAssignment(assignmentId);
    expect(waiting?.state).toBe("waiting_for_input");
    expect(waiting?.question).toBe("Which environment?");
    expect(seenPhases).toEqual(["observe"]);
    expect(observedWorkdir).not.toBe("");
    expect(existsSync(join(observedWorkdir, "out.txt"))).toBe(false);

    expect(await coord.answer(taskId, "staging", "alice")).toBe("live");
    const done = await running;
    expect(done).toMatchObject({ kind: "finished", state: "succeeded" });

    expect(resumedSessionId).toBe("fake-ooda-session");
    expect(resumedObservePrompt).toContain("staging");
    expect(seenPhases).toEqual([
      "observe",
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);

    const assignment = await coord.getAssignment(assignmentId);
    const attempt = assignment?.currentAttemptId
      ? await coord.getAttempt(assignmentId, assignment.currentAttemptId)
      : undefined;
    expect(attempt?.phaseReceipts?.map((r) => [r.phase, r.status])).toEqual([
      ["observe", "held"],
      ["observe", "passed"],
      ["orient", "passed"],
      ["decide", "passed"],
      ["act", "passed"],
      ["verify", "passed"],
    ]);

    const described = await describeRun(assignmentId);
    expect(
      described.events.some(
        (e) => e.eventType === "phase.completed" && e.data?.status === "held",
      ),
    ).toBe(true);
  });

  it("blocks real central-hook writes in Observe, fails closed when Verify omits Decision: (S-05), and succeeds on Decision: pass", async () => {
    stack = await startStack(dynamo, { leaseMs: 10_000 });
    const repo = await makeRepo();
    const coord = stack.coordinator.coordinator;

    await coord.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await coord.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
    });

    const { assignmentId } = await stack.queueTask(
      "ooda-s05-verify-task",
      {
        writeFiles: { "verified.txt": "ok\n" },
        summary: "wrote verified.txt",
      },
      { repository: "acme/app" },
    );

    const seenPhases: string[] = [];
    let observeBlockedWrite: Record<string, unknown> | undefined;
    let observeBlockedFileExists: boolean | undefined;
    let verifyAttempts = 0;

    const agent = new FakeAgent();
    const baseRun = agent.run.bind(agent);
    agent.run = async (context) => {
      const phase = context.activePhase?.phase ?? "none";
      seenPhases.push(phase);

      if (phase === "observe" && context.hookEndpoint && !observeBlockedWrite) {
        observeBlockedWrite = await runPreToolShim(
          context.hookEndpoint.shimPath,
          context.hookEndpoint.url,
          {
            tool_name: "Write",
            tool_input: {
              file_path: "blocked-in-observe.txt",
              content: "must not be written\n",
            },
          },
        );
        observeBlockedFileExists = existsSync(
          join(context.workdir, "blocked-in-observe.txt"),
        );
      }

      if (phase === "act") {
        return baseRun(context);
      }

      if (phase === "verify") {
        verifyAttempts += 1;
        const summary =
          verifyAttempts === 1
            ? "Checked workspace without a Decision directive."
            : "All checks green.\nDecision: pass";
        return baseRun({
          ...context,
          assignment: {
            ...context.assignment,
            instructions: JSON.stringify({ summary }),
          },
        });
      }

      const decisionLine = phase === "decide" ? "\nDecision: proceed" : "";
      return baseRun({
        ...context,
        assignment: {
          ...context.assignment,
          instructions: JSON.stringify({
            summary: `completed ${phase}${decisionLine}`,
          }),
        },
      });
    };

    guard = new GuardServer();
    await guard.start();
    const laptop = await enrollWorker(stack, {
      name: "laptop-ooda-s05",
      repo: { path: repo.dir },
      repoName: "acme/app",
      agent,
      guard,
    });
    const done = await laptop.worker.runOnce();
    expect(done).toMatchObject({ kind: "finished", state: "succeeded" });

    expect(observeBlockedFileExists).toBe(false);
    expect(observeBlockedWrite).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
    expect(verifyAttempts).toBe(2);
    expect(seenPhases).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);

    const assignment = await coord.getAssignment(assignmentId);
    const attempt = assignment?.currentAttemptId
      ? await coord.getAttempt(assignmentId, assignment.currentAttemptId)
      : undefined;
    expect(
      attempt?.phaseReceipts?.map((r) => [r.phase, r.cycle, r.status]),
    ).toEqual([
      ["observe", 1, "passed"],
      ["orient", 1, "passed"],
      ["decide", 1, "passed"],
      ["act", 1, "passed"],
      ["verify", 1, "failed"],
      ["observe", 2, "passed"],
      ["orient", 2, "passed"],
      ["decide", 2, "passed"],
      ["act", 2, "passed"],
      ["verify", 2, "passed"],
    ]);
  });

  it("fails closed without advancing to Done when Verify exhausts cycles without Decision: (S-05)", async () => {
    stack = await startStack(dynamo, { leaseMs: 10_000 });
    const repo = await makeRepo();
    const coord = stack.coordinator.coordinator;

    await coord.putOrgSettings("acme", {
      timeZone: "America/New_York",
      days: ["mon", "tue", "wed", "thu", "fri"],
      start: "09:00",
      end: "17:00",
      checkinEveryHours: 2,
      qaPeopleCards: false,
      memoryProvider: "dynamodb",
      enableOodaDefault: true,
    });
    await coord.putRepository("acme/app", {
      branch: "{type}/{slug}-{id}",
      notes: "",
      agentLoop: { ...defaultOodaLoop(), maxCycles: 1 },
    });

    const { assignmentId } = await stack.queueTask(
      "ooda-s05-fail-task",
      {
        writeFiles: { "out.txt": "ok\n" },
        summary: "wrote out.txt",
      },
      { repository: "acme/app" },
    );

    const seenPhases: string[] = [];
    const agent = new FakeAgent();
    const baseRun = agent.run.bind(agent);
    agent.run = async (context) => {
      const phase = context.activePhase?.phase ?? "none";
      seenPhases.push(phase);
      if (phase === "act") {
        return baseRun(context);
      }
      const summary =
        phase === "decide"
          ? "Plan approved.\nDecision: proceed"
          : "Verify prose with no Decision line.";
      return baseRun({
        ...context,
        assignment: {
          ...context.assignment,
          instructions: JSON.stringify({ summary }),
        },
      });
    };

    guard = new GuardServer();
    await guard.start();
    const laptop = await enrollWorker(stack, {
      name: "laptop-ooda-s05-fail",
      repo: { path: repo.dir },
      repoName: "acme/app",
      agent,
      guard,
    });
    const done = await laptop.worker.runOnce();
    expect(done).toMatchObject({ kind: "finished", state: "failed" });
    expect(seenPhases).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);

    const described = await describeRun(assignmentId);
    expect(described.assignment.state).toBe("failed");
    const assignment = await coord.getAssignment(assignmentId);
    const attempt = assignment?.currentAttemptId
      ? await coord.getAttempt(assignmentId, assignment.currentAttemptId)
      : undefined;
    expect(attempt?.phaseReceipts?.map((r) => [r.phase, r.status])).toEqual([
      ["observe", "passed"],
      ["orient", "passed"],
      ["decide", "passed"],
      ["act", "passed"],
      ["verify", "failed"],
    ]);
  });
});
