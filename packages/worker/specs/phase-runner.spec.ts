import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, RunContext, RunResult } from "@kado/agents";
import { SWE_TREE_ROOT_SKIP_DIRS, SWE_TREE_SKIP_DIRS } from "@kado/protocol";
import {
  defaultOodaLoop,
  gflWorkflow,
  questionOf,
  readAgentLoop,
} from "@kado/protocol";
import type { AgentLoopSpec } from "@kado/protocol";
import { afterEach, describe, expect, it } from "bun:test";
import { HookEngine } from "../src/hook-engine";
import {
  computeWorkspaceTreeHash,
  formatPhaseInstructions,
  parseDecisionOutcome,
  runPhaseLoop,
  runWorkerPhaseChecks,
  sanitizePhaseReceipts,
} from "../src/phase-runner";

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "kado-phase-runner-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const compileLoop = (
  workflow: ReturnType<typeof gflWorkflow>,
): AgentLoopSpec => {
  const compiled = readAgentLoop(
    {
      ...workflow,
      variables: { ".max-cycles": 2, ".session-mode": "auto" },
    },
    { version: "1" },
  );
  if ("error" in compiled) {
    throw new Error(`invalid test loop: ${compiled.error}`);
  }
  return compiled;
};

const stubAdapter: AgentAdapter = {
  id: "stub",
  capabilities: {
    coding: true,
    resume: true,
    inputRequests: false,
    cancellation: true,
    centralHooks: true,
    contextInjection: true,
  },
  discover: async () => ({ installed: true, version: "1.0.0" }),
  validateConfig: () => ({ ok: true, problems: [] }),
  run: async () => ({ status: "completed", summary: "ok" }),
};

describe("computeWorkspaceTreeHash", () => {
  it("changes deterministically whenever file content changes", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "a.ts"), "export const v = 1;\n", "utf8");
    const h1 = await computeWorkspaceTreeHash(dir);
    const h2 = await computeWorkspaceTreeHash(dir);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);

    writeFileSync(join(dir, "a.ts"), "export const v = 2;\n", "utf8");
    const h3 = await computeWorkspaceTreeHash(dir);
    expect(h3).not.toBe(h1);
  });

  it("hashes nested src/lib files and symlink targets while skipping root dist/lib", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "util.ts"), "export const x = 1;\n");
    writeFileSync(join(dir, "dist", "bundle.js"), "ignored");
    symlinkSync("src/lib/util.ts", join(dir, "latest.ts"));

    const sweTreeOpts = {
      skipDirs: SWE_TREE_SKIP_DIRS,
      rootSkipDirs: SWE_TREE_ROOT_SKIP_DIRS,
    };
    const h1 = await computeWorkspaceTreeHash(dir, sweTreeOpts);
    writeFileSync(join(dir, "dist", "bundle.js"), "still ignored");
    expect(await computeWorkspaceTreeHash(dir, sweTreeOpts)).toBe(h1);

    // Without explicit skipDirs/rootSkipDirs, computeWorkspaceTreeHash is domain-agnostic.
    const rawHash1 = await computeWorkspaceTreeHash(dir);
    writeFileSync(join(dir, "dist", "bundle.js"), "changed under default");
    expect(await computeWorkspaceTreeHash(dir)).not.toBe(rawHash1);

    writeFileSync(join(dir, "src", "lib", "util.ts"), "export const x = 2;\n");
    const h2 = await computeWorkspaceTreeHash(dir, sweTreeOpts);
    expect(h2).not.toBe(h1);

    rmSync(join(dir, "latest.ts"));
    symlinkSync("README.md", join(dir, "latest.ts"));
    const h3 = await computeWorkspaceTreeHash(dir, sweTreeOpts);
    expect(h3).not.toBe(h2);
  });

  it("supports custom skipDirs and rootSkipDirs options", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, "custom-skip"), { recursive: true });
    mkdirSync(join(dir, "root-only"), { recursive: true });
    mkdirSync(join(dir, "nested", "root-only"), { recursive: true });
    writeFileSync(join(dir, "a.ts"), "1\n");
    writeFileSync(join(dir, "custom-skip", "x.ts"), "v1\n");
    writeFileSync(join(dir, "root-only", "y.ts"), "v1\n");
    writeFileSync(join(dir, "nested", "root-only", "z.ts"), "v1\n");

    const opts = {
      skipDirs: ["custom-skip"],
      rootSkipDirs: ["root-only"],
    };
    const h1 = await computeWorkspaceTreeHash(dir, opts);
    writeFileSync(join(dir, "custom-skip", "x.ts"), "v2\n");
    writeFileSync(join(dir, "root-only", "y.ts"), "v2\n");
    expect(await computeWorkspaceTreeHash(dir, opts)).toBe(h1);

    writeFileSync(join(dir, "nested", "root-only", "z.ts"), "v2\n");
    expect(await computeWorkspaceTreeHash(dir, opts)).not.toBe(h1);
  });
});

describe("runWorkerPhaseChecks", () => {
  it("distinguishes passed, failed, skipped, and unavailable checks", async () => {
    const dir = makeTemp();
    const ac = new AbortController();
    const receipts = await runWorkerPhaseChecks(
      dir,
      [
        { name: "ok", command: "true", mode: "required", runIn: "worker" },
        { name: "bad", command: "false", mode: "required", runIn: "worker" },
        { name: "ci-only", command: "true", mode: "required", runIn: "ci" },
        { name: "missing-cmd", mode: "advisory", runIn: "worker" },
      ],
      undefined,
      ac.signal,
    );
    expect(receipts.map((r) => r.status)).toEqual([
      "passed",
      "failed",
      "skipped",
      "unavailable",
    ]);
  });

  it("enforces per-check timeout and stops on abort signal", async () => {
    const dir = makeTemp();
    const ac = new AbortController();
    const timed = await runWorkerPhaseChecks(
      dir,
      [
        {
          name: "slow",
          command: "sleep 5; true",
          mode: "required",
          runIn: "worker",
        },
      ],
      undefined,
      ac.signal,
      { timeoutMs: 80 },
    );
    expect(timed[0]?.status).toBe("failed");

    const aborted = new AbortController();
    aborted.abort();
    const afterAbort = await runWorkerPhaseChecks(
      dir,
      [{ name: "never", command: "true", mode: "required", runIn: "worker" }],
      undefined,
      aborted.signal,
    );
    expect(afterAbort).toHaveLength(0);
  });

  it("wraps checks inside container runtime when container option is set and surfaces agent checks/always skills", async () => {
    const dir = makeTemp();
    const fakeRuntime = join(dir, "fake-docker.sh");
    writeFileSync(fakeRuntime, '#!/bin/sh\necho "ARGV:$*"\n', { mode: 0o755 });
    const receipts = await runWorkerPhaseChecks(
      dir,
      [
        {
          name: "in-container",
          command: "echo hi",
          mode: "required",
          runIn: "worker",
        },
      ],
      undefined,
      new AbortController().signal,
      {
        container: {
          bin: fakeRuntime,
          image: "kado-worker:test",
          mounts: [dir],
        },
      },
    );
    expect(receipts[0]?.status).toBe("passed");
    expect(receipts[0]?.outputSummary).toContain("run --rm");
    expect(receipts[0]?.outputSummary).toContain("kado-worker:test");

    const phase = defaultOodaLoop().phases[4];
    const header = formatPhaseInstructions(
      {
        ...phase,
        skills: [{ name: "docker-opt", inject: "always" }],
        checks: [
          {
            name: "manual-smoke",
            command: "bun run smoke",
            mode: "advisory",
            runIn: "agent",
          },
        ],
      },
      1,
      3,
    );
    expect(header).toContain("Active skills: docker-opt");
    expect(header).toContain(
      "Agent checks to run: manual-smoke (`bun run smoke`)",
    );
  });
});

describe("runPhaseLoop", () => {
  it("walks Observe -> Orient -> Decide -> Act -> Verify -> Done and binds SHA-256 receipts", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
    const loop = defaultOodaLoop();
    const visited: string[] = [];
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const baseContext: RunContext = {
      assignment: {
        assignmentId: "asg_1",
        taskId: "tsk_1",
        title: "Demo OODA",
        instructions: "Run OODA",
        repository: "org/repo",
        baseRef: "main",
        requiredCapabilities: ["coding"],
      },
      workdir: dir,
      signal: new AbortController().signal,
      emit: () => undefined,
    };

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext,
      hookEngine: engine,
      runAgent: async (_agent, ctx): Promise<RunResult> => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visited.push(phase);
        return {
          status: "completed",
          summary:
            phase === "decide"
              ? "finished decide\nDecision: proceed"
              : phase === "verify"
                ? "finished verify\nDecision: pass"
                : `finished ${phase}`,
          sessionId: "ses_ooda",
        };
      },
    });

    expect(visited).toEqual(["observe", "orient", "decide", "act", "verify"]);
    expect(result.finalPhase.phase).toBe("done");
    expect(result.cycles).toBe(1);
    expect(result.receipts).toHaveLength(5);
    expect(
      result.receipts.every((r) => /^[a-f0-9]{64}$/.test(r.treeHash ?? "")),
    ).toBe(true);
  });

  it("retries from Verify back to Observe on failed worker check and stops cleanly at maxCycles", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 2,
      phases: baseLoop.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "always-fail",
                  command: "false",
                  mode: "required",
                  runIn: "worker",
                },
              ],
            }
          : p,
      ),
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const baseContext: RunContext = {
      assignment: {
        assignmentId: "asg_2",
        taskId: "tsk_2",
        title: "Retry OODA",
        instructions: "Retry until cap",
        repository: "org/repo",
        baseRef: "main",
        requiredCapabilities: ["coding"],
      },
      workdir: dir,
      signal: new AbortController().signal,
      emit: () => undefined,
    };

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext,
      hookEngine: engine,
      runAgent: async (_agent, ctx) => ({
        status: "completed",
        summary:
          ctx.activePhase?.phase === "decide" ? "Decision: proceed" : "ok",
      }),
    });

    expect(result.cycles).toBe(2);
    expect(result.run.status).toBe("failed");
    expect(result.run.summary).toContain("cycle limit exceeded");
    expect(result.receipts.filter((r) => r.phase === "verify")).toHaveLength(2);
  });

  it("strips resume in phase-sessions mode, sums usage, and fails closed on non-decision required check failure", async () => {
    const dir = makeTemp();
    const loop: AgentLoopSpec = {
      name: "linear-fail",
      version: "1",
      maxCycles: 1,
      sessionMode: "phase-sessions",
      hookWorkflows: [],
      start: "1",
      phases: [
        {
          id: "1",
          phase: "act",
          title: "Act",
          kind: "task",
          permissions: {
            writes: "workspace",
            writableGlobs: [],
            shell: "workspace",
            allowedShellPatterns: [],
            network: "deny",
            disallowedTools: [],
            requireEvidence: [],
          },
          skills: [],
          checks: [
            {
              name: "must-pass",
              command: "false",
              mode: "required",
              runIn: "worker",
            },
          ],
          hooks: [],
          maxIterations: 1,
          next: [],
        },
      ],
    };
    const seenResumes: Array<unknown> = [];
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_3",
          taskId: "tsk_3",
          title: "Linear fail",
          instructions: "Check resume strip & failure",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
        resume: { sessionId: "stale-session", prompt: "old" },
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        seenResumes.push(ctx.resume);
        return {
          status: "completed",
          summary: "done",
          usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.01 },
        };
      },
    });
    expect(seenResumes).toEqual([undefined]);
    expect(result.run.status).toBe("failed");
    expect(result.run.usage?.inputTokens).toBe(100);
    expect(result.run.usage?.outputTokens).toBe(25);
  });

  it("overrides phaseContext.model via resolveModelForSize when phase.modelSize is set", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      start: "1",
      phases: [
        {
          ...baseLoop.phases[0],
          id: "1",
          phase: "observe",
          modelSize: "small",
          next: [{ to: "2" }],
        },
        {
          ...baseLoop.phases[3],
          id: "2",
          phase: "act",
          modelSize: undefined,
          next: [{ to: "3" }],
        },
        {
          ...baseLoop.phases[5],
          id: "3",
          phase: "done",
          kind: "milestone",
          next: [],
        },
      ],
    };
    const seenModels: Array<{ phase: string; model: string | undefined }> = [];
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_model_size",
          taskId: "tsk_model_size",
          title: "Model size",
          instructions: "Check modelSize override",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        model: "default-sonnet",
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      resolveModelForSize: (size) =>
        size === "small" ? "claude-haiku-small" : undefined,
      runAgent: async (_agent, ctx) => {
        seenModels.push({
          phase: ctx.activePhase?.phase ?? "unknown",
          model: ctx.model,
        });
        return { status: "completed", summary: "ok" };
      },
    });
    expect(result.run.status).toBe("completed");
    expect(seenModels).toEqual([
      { phase: "observe", model: "claude-haiku-small" },
      { phase: "act", model: "default-sonnet" },
    ]);
  });

  it("renders full skill bodies for inject='always' from skillCatalog and falls back to name-only when absent", async () => {
    const dir = makeTemp();
    const basePhase = defaultOodaLoop().phases[3];
    const loop: AgentLoopSpec = {
      name: "always-skills",
      version: "1",
      maxCycles: 1,
      sessionMode: "auto",
      hookWorkflows: [],
      start: "1",
      phases: [
        {
          ...basePhase,
          id: "1",
          skills: [
            { name: "docker-opt", inject: "always" },
            { name: "missing-skill", inject: "always" },
            { name: "on-match-only", inject: "on-match" },
          ],
          next: [],
        },
      ],
    };
    let capturedInstructions = "";
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_skills",
          taskId: "tsk_skills",
          title: "Always skills",
          instructions: "Render skill bodies",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
          hooks: {
            name: "policy",
            version: "1",
            rules: [],
            skills: [
              { name: "docker-opt", content: "Use multi-stage builds." },
              { name: "on-match-only", content: "Should not appear eagerly." },
            ],
          },
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        capturedInstructions = ctx.phaseInstructions ?? "";
        return { status: "completed", summary: "ok" };
      },
    });
    expect(result.run.status).toBe("completed");
    expect(capturedInstructions).toContain(
      "## Skill: docker-opt\n\nUse multi-stage builds.",
    );
    expect(capturedInstructions).toContain("Active skills: missing-skill.");
    expect(capturedInstructions).not.toContain("Should not appear eagerly.");
  });

  it("retries within a phase up to maxIterations with live stop-gate state and failed check summary", async () => {
    const dir = makeTemp();
    const loop: AgentLoopSpec = {
      name: "intra-retry",
      version: "1",
      maxCycles: 1,
      sessionMode: "auto",
      hookWorkflows: [],
      start: "1",
      phases: [
        {
          id: "1",
          phase: "act",
          title: "Act",
          kind: "task",
          permissions: {
            writes: "workspace",
            writableGlobs: [],
            shell: "workspace",
            allowedShellPatterns: [],
            network: "deny",
            disallowedTools: [],
            requireEvidence: [],
          },
          skills: [],
          checks: [
            {
              name: "file-present",
              command:
                "test -f fixed.txt || (echo 'missing fixed.txt' && exit 1)",
              mode: "required",
              runIn: "worker",
            },
          ],
          hooks: [],
          maxIterations: 2,
          next: [],
        },
      ],
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const instructionsByIteration: string[] = [];
    let stopDecisionDuringRetry:
      Awaited<ReturnType<HookEngine["handle"]>> | undefined;
    let attempt = 0;

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_retry",
          taskId: "tsk_retry",
          title: "Intra-phase retry",
          instructions: "Fix check on iteration 2",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        attempt += 1;
        instructionsByIteration.push(ctx.phaseInstructions ?? "");
        if (attempt === 2) {
          stopDecisionDuringRetry = await engine.handle("claude", "stop", {});
          writeFileSync(join(dir, "fixed.txt"), "fixed\n", "utf8");
        }
        return { status: "completed", summary: `attempt ${attempt}` };
      },
    });

    expect(attempt).toBe(2);
    expect(result.run.status).toBe("completed");
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]?.status).toBe("passed");
    expect(instructionsByIteration[1]).toContain("Intra-phase retry (2/2)");
    expect(instructionsByIteration[1]).toContain("file-present: failed");
    expect(instructionsByIteration[1]).toContain("missing fixed.txt");
    expect(stopDecisionDuringRetry?.decision).toBe("deny");
    expect(stopDecisionDuringRetry?.reason).toContain(
      "failed checks: file-present",
    );
    expect(stopDecisionDuringRetry?.reason).not.toContain("missing evidence");
  });

  it("populates receipt.evidence from real passing checks and observed post-tool signals, failing closed on unbacked requireEvidence", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "README.md"), "# demo\n");
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      start: "1",
      phases: [
        {
          ...baseLoop.phases[3],
          id: "1",
          phase: "act",
          permissions: {
            ...baseLoop.phases[3].permissions,
            requireEvidence: ["check:smoke", "write:out.txt"],
          },
          checks: [
            {
              name: "smoke",
              command: "true",
              mode: "required",
              runIn: "worker",
            },
          ],
          next: [{ to: "2" }],
        },
        {
          ...baseLoop.phases[5],
          id: "2",
          phase: "done",
          kind: "milestone",
          next: [],
        },
      ],
    };

    // Unbacked: agent never writes out.txt, so transition to Done must fail closed.
    const unbackedEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const unbacked = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_ev_1",
          taskId: "tsk_ev_1",
          title: "Unbacked evidence",
          instructions: "Should fail closed",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: unbackedEngine,
      runAgent: async (_agent, ctx) => ({
        status: "completed",
        summary:
          ctx.activePhase?.phase === "decide" ? "Decision: proceed" : "ok",
      }),
    });
    expect(unbacked.run.status).toBe("failed");
    expect(unbacked.run.summary).toContain("missing required evidence");
    expect(unbacked.receipts[0]?.evidence).toEqual(["check:smoke"]);

    // Real observed write + passing check satisfy requireEvidence.
    const backedEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const backed = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_ev_2",
          taskId: "tsk_ev_2",
          title: "Backed evidence",
          instructions: "Should pass",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: backedEngine,
      runAgent: async () => {
        await backedEngine.handle("claude", "post-tool", {
          tool_name: "Write",
          tool_input: { file_path: "out.txt", content: "ok" },
          tool_response: { ok: true },
        });
        return { status: "completed", summary: "ok" };
      },
    });
    expect(backed.run.status).toBe("completed");
    expect(backed.finalPhase.phase).toBe("done");
    expect(backed.receipts[0]?.evidence).toEqual([
      "check:smoke",
      "write:out.txt",
    ]);
  });

  it("breaks immediately out of write-denied or decision-retry phases on failure instead of trapping in intra-phase retries", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 2,
      start: "5",
      phases: baseLoop.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              maxIterations: 3,
              checks: [
                {
                  name: "always-fail",
                  command: "false",
                  mode: "required",
                  runIn: "worker",
                },
              ],
            }
          : p,
      ),
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const visited: string[] = [];
    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_break",
          taskId: "tsk_break",
          title: "Break out of verify",
          instructions: "Verify fail routes straight to observe",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visited.push(phase);
        return {
          status: "completed",
          summary: phase === "decide" ? "Decision: proceed" : "ok",
        };
      },
    });
    // Cycle 1: verify (1 iteration only!) -> retry -> Cycle 2: observe, orient, decide, act, verify (1 iteration!) -> cycle limit.
    expect(visited).toEqual([
      "verify",
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(result.cycles).toBe(2);
    expect(result.run.status).toBe("failed");
  });

  it("pauses early on mid-loop Question: in Observe before Act, records held receipt, and completes when resumed at startPhaseId", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
    const loop = defaultOodaLoop();
    const observe = loop.phases[0];
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const events: Array<{
      type: string;
      data: Record<string, string | number | boolean>;
    }> = [];
    const visitedFirst: string[] = [];

    const paused = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_mid_q",
          taskId: "tsk_mid_q",
          title: "Mid-loop question",
          instructions: "Ask in observe",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      onPhaseEvent: (type, data) => events.push({ type, data }),
      runAgent: async (_agent, ctx) => {
        visitedFirst.push(ctx.activePhase?.phase ?? "unknown");
        return {
          status: "completed",
          summary: "Checked repo.\n\nQuestion: Which target branch?",
          sessionId: "ses_mid_q",
        };
      },
    });

    expect(visitedFirst).toEqual(["observe"]);
    expect(paused.finalPhase.id).toBe(observe.id);
    expect(paused.run.status).toBe("completed");
    expect(paused.receipts).toHaveLength(1);
    expect(paused.receipts[0]?.status).toBe("held");
    expect(paused.receipts[0]?.commands).toEqual([]);
    expect(paused.receipts[0]?.treeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(events).toContainEqual({
      type: "phase.completed",
      data: {
        loop: loop.name,
        phaseId: observe.id,
        phase: "observe",
        cycle: 1,
        status: "held",
      },
    });

    const visitedResumed: string[] = [];
    let observeResumedPrompt = "";
    const resumeEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const resumed = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      startPhaseId: paused.finalPhase.id,
      baseContext: {
        assignment: {
          assignmentId: "asg_mid_q",
          taskId: "tsk_mid_q",
          title: "Mid-loop question",
          instructions: "Ask in observe",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
        resume: { sessionId: "ses_mid_q", prompt: "release/v2" },
      },
      hookEngine: resumeEngine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visitedResumed.push(phase);
        if (phase === "observe" && !observeResumedPrompt) {
          observeResumedPrompt = ctx.resume?.prompt ?? "";
        }
        return {
          status: "completed",
          summary:
            phase === "decide"
              ? "Decision: proceed"
              : phase === "verify"
                ? "Decision: pass"
                : `completed ${phase}`,
          sessionId: "ses_mid_q",
        };
      },
    });

    expect(observeResumedPrompt).toContain("release/v2");
    expect(visitedResumed).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(resumed.finalPhase.phase).toBe("done");
    expect(resumed.run.status).toBe("completed");
  });

  it("routes Decision: revise in Decide back to Observe, increments cycle, and enforces maxCycles", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 2,
      phases: baseLoop.phases.map((p) =>
        p.phase === "decide"
          ? {
              ...p,
              permissions: {
                ...p.permissions,
                requireEvidence: ["decide:plan"],
              },
            }
          : p,
      ),
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const visited: string[] = [];
    const decideHeader = formatPhaseInstructions(loop.phases[2], 1, 2);
    expect(decideHeader).toContain(
      "Decision outcomes: end your response with `Decision: <label>` using one of: proceed, revise, hold.",
    );

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_revise",
          taskId: "tsk_revise",
          title: "Decision revise",
          instructions: "Revise until maxCycles",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visited.push(phase);
        return {
          status: "completed",
          summary:
            phase === "decide"
              ? "Need another look.\n\n**Decision:** `revise`"
              : `ok ${phase}`,
        };
      },
    });

    expect(visited).toEqual([
      "observe",
      "orient",
      "decide",
      "observe",
      "orient",
      "decide",
    ]);
    expect(result.cycles).toBe(2);
    expect(result.run.status).toBe("failed");
    expect(result.run.summary).toContain("cycle limit exceeded");
  });

  it("routes Decision: hold in Decide to Hold with completed status and Question: summary", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      phases: baseLoop.phases.map((p) =>
        p.phase === "decide"
          ? {
              ...p,
              permissions: {
                ...p.permissions,
                requireEvidence: ["decide:plan"],
              },
            }
          : p,
      ),
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const visited: string[] = [];

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_hold",
          taskId: "tsk_hold",
          title: "Decision hold",
          instructions: "Hold in decide",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visited.push(phase);
        return {
          status: "completed",
          summary:
            phase === "decide"
              ? "Waiting for approval.\nDecision: hold"
              : `ok ${phase}`,
        };
      },
    });

    expect(visited).toEqual(["observe", "orient", "decide"]);
    expect(result.finalPhase.phase).toBe("hold");
    expect(result.run.status).toBe("completed");
    expect(questionOf(result.run.summary)).toBe(
      'Loop paused at phase "hold" awaiting approval or input.',
    );
  });

  it("prevents Decision: pass from overriding a failed required worker check in Verify", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 1,
      phases: baseLoop.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "required-test",
                  command: "false",
                  mode: "required",
                  runIn: "worker",
                },
              ],
            }
          : p,
      ),
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_override",
          taskId: "tsk_override",
          title: "No decision override on failed check",
          instructions: "Try Decision: pass on failed check",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => ({
        status: "completed",
        summary:
          ctx.activePhase?.phase === "verify"
            ? "Everything looks great!\nDecision: pass"
            : ctx.activePhase?.phase === "decide"
              ? "Decision: proceed"
              : "ok",
      }),
    });

    expect(result.finalPhase.phase).toBe("verify");
    expect(result.run.status).toBe("failed");
    expect(result.run.summary).toContain("cycle limit exceeded");
    expect(result.receipts.find((r) => r.phase === "verify")?.status).toBe(
      "failed",
    );
  });

  it("uses bottom-up self-correction when Decision: revise is followed later by Decision: proceed", async () => {
    expect(
      parseDecisionOutcome(
        "Initial thought:\nDecision: revise\n\nActually, ready now.\nDecision: proceed",
        ["proceed", "revise", "hold"],
      ),
    ).toBe("proceed");

    const dir = makeTemp();
    const loop = defaultOodaLoop();
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const visited: string[] = [];

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_self_correct",
          taskId: "tsk_self_correct",
          title: "Bottom-up decision correction",
          instructions: "Self-correct revise -> proceed",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visited.push(phase);
        return {
          status: "completed",
          summary:
            phase === "decide"
              ? "Decision: revise\nRe-checked scope, ready.\n**Decision:** `proceed`"
              : phase === "verify"
                ? "Decision: pass"
                : `ok ${phase}`,
        };
      },
    });

    expect(visited).toEqual(["observe", "orient", "decide", "act", "verify"]);
    expect(result.cycles).toBe(1);
    expect(result.finalPhase.phase).toBe("done");
    expect(result.run.status).toBe("completed");
  });

  it("delivers resume.prompt on the first turn even when startPhaseId is omitted", async () => {
    const dir = makeTemp();
    const loop = defaultOodaLoop();
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    let observePrompt = "";

    const result = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_cross_worker_resume",
          taskId: "tsk_cross_worker_resume",
          title: "Cross-worker resume",
          instructions: "Deliver answer without startPhaseId",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
        resume: { sessionId: "ses_cross", prompt: "use staging cluster" },
      },
      hookEngine: engine,
      runAgent: async (_agent, ctx) => {
        if (ctx.activePhase?.phase === "observe") {
          observePrompt = ctx.resume?.prompt ?? "";
        }
        return {
          status: "completed",
          summary:
            ctx.activePhase?.phase === "decide"
              ? "Decision: proceed"
              : ctx.activePhase?.phase === "verify"
                ? "Decision: pass"
                : `ok ${ctx.activePhase?.phase}`,
          sessionId: "ses_cross",
        };
      },
    });

    expect(result.run.status).toBe("completed");
    expect(observePrompt).toContain("use staging cluster");
  });

  it("pauses on Question: in non-start Verify before running worker checks and honors startPhaseId + startCycle on resume", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const loop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 2,
      phases: baseLoop.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "side-effect-check",
                  command: "touch check-ran.txt && false",
                  mode: "required",
                  runIn: "worker",
                },
              ],
            }
          : p,
      ),
    };
    const firstEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const firstVisited: string[] = [];

    const paused = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_nonstart_q",
          taskId: "tsk_nonstart_q",
          title: "Pause in Verify",
          instructions: "Ask before worker checks run",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: firstEngine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        firstVisited.push(phase);
        return {
          status: "completed",
          summary:
            phase === "verify"
              ? "Ready to run checks.\n\nQuestion: Should I proceed with verification?"
              : phase === "decide"
                ? "Decision: proceed"
                : `ok ${phase}`,
          sessionId: "ses_verify_q",
        };
      },
    });

    expect(firstVisited).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
    ]);
    expect(paused.finalPhase.phase).toBe("verify");
    expect(paused.run.status).toBe("completed");
    expect(paused.receipts.at(-1)?.status).toBe("held");
    expect(paused.receipts.at(-1)?.commands).toEqual([]);
    expect(existsSync(join(dir, "check-ran.txt"))).toBe(false);

    const resumedVisited: string[] = [];
    let resumedInstructions = "";
    const resumeEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });

    const resumed = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      startPhaseId: paused.finalPhase.id,
      startCycle: 2,
      baseContext: {
        assignment: {
          assignmentId: "asg_nonstart_q",
          taskId: "tsk_nonstart_q",
          title: "Pause in Verify",
          instructions: "Ask before worker checks run",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
        resume: { sessionId: "ses_verify_q", prompt: "yes, run verification" },
      },
      hookEngine: resumeEngine,
      runAgent: async (_agent, ctx) => {
        resumedVisited.push(ctx.activePhase?.phase ?? "unknown");
        resumedInstructions = ctx.phaseInstructions ?? "";
        return {
          status: "completed",
          summary: "verification complete",
          sessionId: "ses_verify_q",
        };
      },
    });

    expect(resumedVisited).toEqual(["verify"]);
    expect(resumedInstructions).toContain("cycle 2/2");
    expect(resumedInstructions).toContain("yes, run verification");
    expect(existsSync(join(dir, "check-ran.txt"))).toBe(true);
    expect(resumed.cycles).toBe(2);
    expect(resumed.run.status).toBe("failed");
    expect(resumed.run.summary).toContain("cycle limit exceeded");
  });

  it("supports custom GFL decision labels (reject loopback, abort to wait hold, approve to done)", async () => {
    const dir = makeTemp();
    const loop = compileLoop(
      gflWorkflow({
        key: "custom-decision-loop",
        title: "Custom decision labels",
        lanes: ["Agent"],
        steps: [
          {
            id: "1",
            title: "Observe",
            description: "Inspect repository",
            kind: "task",
            role: "Agent",
            variables: { ".phase": "observe", ".writes": "deny" },
            next: [{ to: "2" }],
          },
          {
            id: "2",
            title: "Decide",
            description: "Approve, reject, or abort",
            kind: "decision",
            role: "Agent",
            variables: {
              ".phase": "decide",
              ".writes": "deny",
              ".require-evidence": ["decide:plan"],
            },
            next: [
              { label: "reject", to: "1" },
              { label: "abort", to: "4" },
              { label: "approve", to: "3" },
            ],
          },
          {
            id: "3",
            title: "Done",
            description: "Approved",
            kind: "milestone",
            role: "Agent",
            variables: { ".phase": "done", ".writes": "deny" },
          },
          {
            id: "4",
            title: "Hold",
            description: "Aborted for review",
            kind: "wait",
            role: "Agent",
            variables: { ".phase": "hold", ".writes": "deny" },
          },
        ],
      }),
    );

    const visitedApprove: string[] = [];
    let decideCount = 0;
    const approveEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const approveResult = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_custom_approve",
          taskId: "tsk_custom_approve",
          title: "Custom reject then approve",
          instructions: "Loop via reject then approve",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: approveEngine,
      runAgent: async (_agent, ctx) => {
        const phase = ctx.activePhase?.phase ?? "unknown";
        visitedApprove.push(phase);
        if (phase === "decide") {
          decideCount += 1;
          if (decideCount === 1) {
            return {
              status: "completed",
              summary: "Needs another pass.\nDecision: reject",
            };
          }
          approveEngine.setPhaseStatus({ evidence: ["decide:plan"] });
          return {
            status: "completed",
            summary: "Plan verified.\nDecision: approve",
          };
        }
        return { status: "completed", summary: "observed" };
      },
    });

    expect(visitedApprove).toEqual(["observe", "decide", "observe", "decide"]);
    expect(approveResult.cycles).toBe(2);
    expect(approveResult.finalPhase.phase).toBe("done");
    expect(approveResult.run.status).toBe("completed");

    const abortEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const abortResult = await runPhaseLoop({
      loop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_custom_abort",
          taskId: "tsk_custom_abort",
          title: "Custom abort",
          instructions: "Route abort to wait hold",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: abortEngine,
      runAgent: async (_agent, ctx) => ({
        status: "completed",
        summary:
          ctx.activePhase?.phase === "decide"
            ? "Risky change.\nDecision: abort"
            : "observed",
      }),
    });

    expect(abortResult.finalPhase.phase).toBe("hold");
    expect(abortResult.run.status).toBe("completed");
    expect(questionOf(abortResult.run.summary)).toBeDefined();
  });

  it("S-05: fails closed on missing or unmatched Decision outcome without ever advancing along proceed", async () => {
    const dir = makeTemp();
    const holdOrFailLoop = compileLoop(
      gflWorkflow({
        key: "s05-no-proceed",
        title: "S-05 fail-closed decision",
        lanes: ["Agent"],
        steps: [
          {
            id: "1",
            title: "Decide",
            description: "Pick path",
            kind: "decision",
            role: "Agent",
            variables: { ".phase": "decide", ".writes": "deny" },
            next: [
              { label: "proceed", to: "2" },
              { label: "hold", to: "3" },
            ],
          },
          {
            id: "2",
            title: "Done",
            description: "Finished",
            kind: "milestone",
            role: "Agent",
            variables: { ".phase": "done" },
          },
          {
            id: "3",
            title: "Hold",
            description: "Wait",
            kind: "wait",
            role: "Agent",
            variables: { ".phase": "hold" },
          },
        ],
      }),
    );

    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const held = await runPhaseLoop({
      loop: holdOrFailLoop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_s05_hold",
          taskId: "tsk_s05_hold",
          title: "S05 hold",
          instructions: "Missing decision routes to hold",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async () => ({
        status: "completed",
        summary: "ambiguous prose",
      }),
    });
    expect(held.finalPhase.phase).toBe("hold");
    expect(held.receipts[0]?.status).toBe("failed");

    const proceedOnlyLoop = compileLoop(
      gflWorkflow({
        key: "s05-proceed-only",
        title: "S-05 proceed-only",
        lanes: ["Agent"],
        steps: [
          {
            id: "1",
            title: "Decide",
            description: "Only proceed exists",
            kind: "decision",
            role: "Agent",
            variables: { ".phase": "decide", ".writes": "deny" },
            next: [{ label: "proceed", to: "2" }],
          },
          {
            id: "2",
            title: "Done",
            description: "Finished",
            kind: "milestone",
            role: "Agent",
            variables: { ".phase": "done" },
          },
        ],
      }),
    );
    const failed = await runPhaseLoop({
      loop: proceedOnlyLoop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_s05_fail",
          taskId: "tsk_s05_fail",
          title: "S05 fail",
          instructions: "Never default to proceed",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      runAgent: async () => ({
        status: "completed",
        summary: "Decision: nonexistent",
      }),
    });
    expect(failed.run.status).toBe("failed");
    expect(failed.finalPhase.phase).toBe("decide");
    expect(failed.run.summary).toContain("Decision:");
    expect(failed.receipts[0]?.status).toBe("failed");
  });

  it("R-4 #8: verifies runIn='agent' required checks via HookEngine and emits 'failed' on transition denial", async () => {
    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const agentCheckLoop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 1,
      start: "obs",
      phases: [
        {
          ...baseLoop.phases[0]!,
          id: "obs",
          phase: "observe",
          maxIterations: 1,
          checks: [
            {
              name: "agent-tests",
              command: "bun test",
              mode: "required",
              runIn: "agent",
            },
          ],
          next: [{ to: "6" }],
        },
        baseLoop.phases[5]!,
      ],
    };
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const missingEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const failed = await runPhaseLoop({
      loop: agentCheckLoop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_r4_8_fail",
          taskId: "tsk_r4_8_fail",
          title: "Unobserved agent check",
          instructions: "Check fails closed",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: missingEngine,
      onPhaseEvent: (type, data) => events.push({ type, data }),
      runAgent: async () => ({
        status: "completed",
        summary: "claimed tests ran",
      }),
    });
    expect(failed.run.status).toBe("failed");
    expect(failed.receipts[0]?.status).toBe("failed");
    expect(failed.receipts[0]?.commands[0]?.status).toBe("failed");
    expect(events.find((e) => e.type === "phase.completed")?.data.status).toBe(
      "failed",
    );

    const observedEngine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const passed = await runPhaseLoop({
      loop: agentCheckLoop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_r4_8_pass",
          taskId: "tsk_r4_8_pass",
          title: "Observed agent check",
          instructions: "HookEngine observes command",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: observedEngine,
      runAgent: async () => {
        await observedEngine.handle("claude", "post-tool", {
          tool_name: "Bash",
          tool_input: { command: "bun test" },
          tool_response: { ok: true },
        });
        return { status: "completed", summary: "ok" };
      },
    });
    expect(passed.run.status).toBe("completed");
    expect(passed.finalPhase.phase).toBe("done");
    expect(passed.receipts[0]?.status).toBe("passed");
    expect(passed.receipts[0]?.commands[0]?.status).toBe("passed");
  });

  it("S-06: sanitizePhaseReceipts redacts secrets, catches decoys before redaction, enforces 32KB cap, and runPhaseLoop halts on decoy", async () => {
    const decoy = "kado-decoy-receipt-999";
    const secret = ["ghp_", "superSecretToken123456"].join("");
    const sanitized = sanitizePhaseReceipts(
      [
        {
          phaseId: "1",
          phase: "verify",
          cycle: 1,
          status: "passed",
          evidence: ["check:lint", `leaked:${decoy}`],
          commands: [
            {
              name: "test",
              command: `echo ${secret}`,
              exitCode: 0,
              durationMs: 12,
              status: "passed",
              outputSummary: `ok ${secret} ${"x".repeat(40_000)}`,
            },
            {
              name: "extra",
              command: "echo second",
              exitCode: 0,
              durationMs: 5,
              status: "passed",
              outputSummary: "y".repeat(35_000),
            },
          ],
          treeHash: "a".repeat(64),
          completedAt: new Date().toISOString(),
        },
      ],
      {
        secrets: [secret],
        decoys: [decoy],
      },
    );
    expect(sanitized.decoyHit).toBe(true);
    expect(JSON.stringify(sanitized.receipts)).not.toContain(secret);
    expect(JSON.stringify(sanitized.receipts)).not.toContain(decoy);
    expect(
      Buffer.byteLength(JSON.stringify(sanitized.receipts), "utf8"),
    ).toBeLessThanOrEqual(32_768);
    expect(sanitized.receipts[0]?.status).toBe("passed");
    expect(sanitized.receipts[0]?.cycle).toBe(1);

    const clamped = sanitizePhaseReceipts([
      {
        phaseId: "1",
        phase: "verify",
        cycle: 1,
        status: "passed",
        evidence: Array.from({ length: 65 }, (_, i) => `check:ev-${i}`),
        commands: Array.from({ length: 40 }, (_, i) => ({
          name: `cmd-${i}`,
          command: `echo ${i}`,
          exitCode: 0,
          durationMs: 1,
          status: "passed" as const,
        })),
        treeHash: "b".repeat(64),
        completedAt: new Date().toISOString(),
      },
    ]);
    expect(clamped.receipts[0]?.evidence).toHaveLength(50);
    expect(clamped.receipts[0]?.commands).toHaveLength(30);

    const dir = makeTemp();
    const baseLoop = defaultOodaLoop();
    const decoyLoop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 1,
      phases: [
        {
          ...baseLoop.phases[0]!,
          checks: [
            {
              name: "echo-decoy",
              command: `printf '${decoy}'`,
              mode: "required",
              runIn: "worker",
            },
          ],
          next: [{ to: "6" }],
        },
        baseLoop.phases[5]!,
      ],
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const halted = await runPhaseLoop({
      loop: decoyLoop,
      adapter: stubAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_s06_halt",
          taskId: "tsk_s06_halt",
          title: "Decoy halt",
          instructions: "Halt on decoy receipt",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      decoys: [decoy],
      runAgent: async () => ({ status: "completed", summary: "ok" }),
    });
    expect(halted.decoyDetected).toBe(true);
    expect(halted.run.status).toBe("refused");
  });

  it("uses openSession lifecycle across phases (setPermissions, sendTurn, model-change reopen, close) and skips unchanged tree hashes", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
    const baseLoop = defaultOodaLoop();
    const threePhaseLoop: AgentLoopSpec = {
      ...baseLoop,
      maxCycles: 1,
      phases: [
        { ...baseLoop.phases[0]!, modelSize: "small", next: [{ to: "2" }] },
        { ...baseLoop.phases[1]!, modelSize: "small", next: [{ to: "act" }] },
        {
          ...baseLoop.phases[3]!,
          id: "act",
          modelSize: "large",
          next: [{ to: "6" }],
        },
        baseLoop.phases[5]!,
      ],
    };
    let opens = 0;
    let closes = 0;
    let turns = 0;
    let permsUpdates = 0;
    const sessionAdapter: AgentAdapter = {
      ...stubAdapter,
      openSession: async (ctx) => {
        opens++;
        const model = ctx.model ?? "default";
        return {
          sessionId: `ses_${opens}_${model}`,
          setPermissions: async () => {
            permsUpdates++;
          },
          sendTurn: async () => {
            turns++;
            return { status: "completed", summary: "ok" };
          },
          interrupt: async () => undefined,
          close: async () => {
            closes++;
          },
        };
      },
    };
    const engine = new HookEngine(undefined, dir, {
      securityCheck: async () => ({ decision: "allow", reason: "" }),
    });
    const res = await runPhaseLoop({
      loop: threePhaseLoop,
      adapter: sessionAdapter,
      baseContext: {
        assignment: {
          assignmentId: "asg_session",
          taskId: "tsk_session",
          title: "openSession lifecycle",
          instructions: "Test session handle",
          repository: "org/repo",
          baseRef: "main",
          requiredCapabilities: ["coding"],
        },
        workdir: dir,
        signal: new AbortController().signal,
        emit: () => undefined,
      },
      hookEngine: engine,
      resolveModelForSize: (size) =>
        size === "small" ? "model-small" : "model-large",
    });
    expect(res.run.status).toBe("completed");
    expect(opens).toBe(2);
    expect(closes).toBe(2);
    expect(turns).toBe(3);
    expect(permsUpdates).toBe(1);
    expect(res.receipts[0]?.treeHash).toBe(res.receipts[1]?.treeHash);
    expect(res.receipts[1]?.treeHash).toBe(res.receipts[2]?.treeHash);
  });
});

describe("parseDecisionOutcome", () => {
  const allowed = ["Proceed", "Revise", "Hold"];

  it.each([
    {
      name: "double-quoted label",
      summary: 'Summary\nDecision: "proceed"',
      labels: allowed,
      expected: "Proceed",
    },
    {
      name: "single-quoted label",
      summary: "Summary\nDecision: 'revise'",
      labels: allowed,
      expected: "Revise",
    },
    {
      name: "backtick-wrapped label",
      summary: "Summary\nDecision: `hold`",
      labels: allowed,
      expected: "Hold",
    },
    {
      name: "asterisk-wrapped label and bold prefix",
      summary: "**Decision:** *proceed*",
      labels: allowed,
      expected: "Proceed",
    },
    {
      name: "case-insensitive directive preserving canonical casing",
      summary: "DECISION: PROCEED",
      labels: allowed,
      expected: "Proceed",
    },
    {
      name: "ignores directives inside backtick code fences",
      summary: "Decision: proceed\n```\nDecision: revise\n```",
      labels: allowed,
      expected: "Proceed",
    },
    {
      name: "ignores directives inside tilde code fences",
      summary: "Decision: hold\n~~~markdown\nDecision: revise\n~~~",
      labels: allowed,
      expected: "Hold",
    },
    {
      name: "returns undefined when Decision appears only inside code fence",
      summary: "```txt\nDecision: proceed\n```",
      labels: allowed,
      expected: undefined,
    },
    {
      name: "does not resurrect earlier directive after trailing unrecognized Decision",
      summary: "Decision: proceed\nWait:\nDecision: typo",
      labels: allowed,
      expected: undefined,
    },
    {
      name: "returns undefined on empty summary",
      summary: "",
      labels: allowed,
      expected: undefined,
    },
    {
      name: "returns undefined on empty allowedLabels",
      summary: "Decision: proceed",
      labels: [],
      expected: undefined,
    },
    {
      name: "ignores mid-line non-anchored Decision mention",
      summary: "Output should end with Decision: proceed when ready.",
      labels: allowed,
      expected: undefined,
    },
    {
      name: "ignores prose starting with Decision without a colon",
      summary: "Decision: proceed\nDecision rationale was clear.",
      labels: allowed,
      expected: "Proceed",
    },
  ])("$name", ({ summary, labels, expected }) => {
    expect(parseDecisionOutcome(summary, labels)).toBe(expected);
  });
});
