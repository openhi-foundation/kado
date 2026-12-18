import { describe, expect, it } from "bun:test";
import {
  AgentLoopSpec,
  LoopPhase,
  PhaseEvidenceReceipt,
  PhaseOverride,
  PhasePermissions,
  PhasePermissionsOverride,
  StepSkillRef,
  StoredAgentLoopSpec,
  StoredPhaseOverride,
  canTransitionPhase,
  classifyDecisionEdge,
  defaultOodaLoop,
  defaultOodaLoopGfl,
  parseDecisionOutcome,
  phaseById,
  readAgentLoop,
  tightenAgainstOrgBaseline,
  tightenPermissions,
} from "../src/agent-loop";
import { AssignmentSpec, ResultRequest } from "../src/messages";
import { gflWorkflow } from "../src/workflows";

describe("default OODA agent loop", () => {
  it("compiles cleanly from GFL with phase-scoped permissions and no dummy outputs or unbacked evidence", () => {
    const gfl = defaultOodaLoopGfl();
    expect(gfl.key).toBe("ooda-loop");
    expect(gfl.outputs).toBeUndefined();
    const loop = defaultOodaLoop();
    expect(loop.name).toBe("ooda-loop");
    expect(loop.start).toBe("1");
    expect(loop.maxCycles).toBe(3);
    expect(loop.phases.map((p) => p.phase)).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
      "done",
      "hold",
    ]);

    expect(phaseById(loop, "1")?.permissions.writes).toBe("deny");
    expect(phaseById(loop, "1")?.permissions.shell).toBe("read-only");
    expect(phaseById(loop, "2")?.permissions.writes).toBe("deny");
    expect(phaseById(loop, "2")?.permissions.writableGlobs).toEqual([]);
    expect(phaseById(loop, "3")?.permissions.writes).toBe("deny");
    expect(phaseById(loop, "3")?.permissions.writableGlobs).toEqual([]);
    expect(phaseById(loop, "4")?.permissions.writes).toBe("workspace");
    expect(phaseById(loop, "4")?.permissions.shell).toBe("workspace");
    expect(phaseById(loop, "5")?.permissions.writes).toBe("deny");
    expect(phaseById(loop, "5")?.permissions.shell).toBe("verify-only");
    expect(
      loop.phases.every((p) => p.permissions.requireEvidence.length === 0),
    ).toBe(true);
  });

  it("round-trips through AgentLoopSpec and wire messages and enforces cycle <= 100", () => {
    const loop = defaultOodaLoop();
    const parsed = AgentLoopSpec.parse(loop);
    expect(parsed.phases).toHaveLength(7);

    const assignment = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "Implement feature",
      instructions: "Follow OODA",
      repository: "org/repo",
      baseRef: "main",
      requiredCapabilities: ["coding"],
      agentLoop: loop,
    });
    expect(assignment.agentLoop?.name).toBe("ooda-loop");

    const receipt = PhaseEvidenceReceipt.parse({
      phaseId: "1",
      phase: "observe",
      cycle: 1,
      status: "passed",
      evidence: ["territory-observed"],
      commands: [],
      treeHash: "a".repeat(64),
      completedAt: "2026-12-15T06:00:00-06:00",
    });
    expect(
      PhaseEvidenceReceipt.safeParse({
        phaseId: "1",
        phase: "observe",
        cycle: 101,
        status: "passed",
        completedAt: "2026-12-15T06:00:00-06:00",
      }).success,
    ).toBe(false);

    const result = ResultRequest.parse({
      attemptId: "att_1",
      generation: 1,
      outcome: { kind: "changes", summary: "done" },
      provenance: {
        workerId: "wrk_1",
        workerVersion: "0.1.0",
        agent: "claude",
        model: "sonnet",
        commitShas: [],
        startedAt: "2026-12-15T05:55:00.000Z",
        finishedAt: "2026-12-15T06:00:00.000Z",
      },
      phaseReceipts: [receipt],
    });
    expect(result.phaseReceipts?.[0]?.phase).toBe("observe");
  });
});

describe("readAgentLoop", () => {
  it("compiles a custom non-OODA GFL loop and preserves dotfiles and ./ prefixes (S-02)", () => {
    const gfl = gflWorkflow({
      key: "research-loop",
      lanes: ["Analyst"],
      steps: [
        {
          id: "1",
          title: "Gather sources",
          role: "Analyst",
          variables: {
            ".phase": ":gather",
            ".writes": ":artifacts-only",
            ".writable-globs": [".env", ".github/**", "./src/**", ".*"],
            ".shell": ":read-only",
            ".skills": [":primary-sources"],
            ".hooks": [":citation-check"],
            ".checks": [
              {
                name: "links",
                command: "check-links",
                mode: "required",
                runIn: "worker",
              },
            ],
            ".max-iterations": 2,
          },
          next: [{ to: "2" }],
        },
        {
          id: "2",
          title: "Done",
          kind: "milestone",
          role: "Analyst",
        },
      ],
    });
    expect(gfl.outputs).toBeUndefined();

    const compiled = readAgentLoop({
      ...gfl,
      variables: {
        ".max-cycles": 2,
        ".session-mode": ":phase-sessions",
        ".hook-workflows": [":research-hooks"],
      },
    });
    if ("error" in compiled) {
      throw new Error(compiled.error);
    }
    expect(compiled.name).toBe("research-loop");
    expect(compiled.maxCycles).toBe(2);
    expect(compiled.sessionMode).toBe("phase-sessions");
    expect(compiled.hookWorkflows).toEqual(["research-hooks"]);
    expect(compiled.phases[0].permissions.writableGlobs).toEqual([
      ".env",
      ".github/**",
      "./src/**",
      ".*",
    ]);
    expect(compiled.phases[0].skills).toEqual([
      { name: "primary-sources", inject: "on-match" },
    ]);
    expect(compiled.phases[0].checks[0]?.name).toBe("links");
  });

  it("continues to parse legacy loop diagrams that include delivery outputs and engine", () => {
    const legacyGfl = gflWorkflow({
      key: "legacy-loop",
      lanes: ["Agent"],
      result: { kind: "artifact", artifact: "report", format: "markdown" },
      engine: { kind: "kado" },
      steps: [{ id: "1", title: "Observe", role: "Agent" }],
    });
    const compiled = readAgentLoop(legacyGfl);
    if ("error" in compiled) {
      throw new Error(compiled.error);
    }
    expect(compiled.name).toBe("legacy-loop");
    expect(compiled.phases[0]?.phase).toBe("observe");
  });

  it("rejects invalid permission modes, out-of-range cycles, and dead fields under strict schemas", () => {
    const badWrites = gflWorkflow({
      key: "bad-writes",
      steps: [
        { id: "1", title: "Write", variables: { ".writes": "sudo-all" } },
      ],
    });
    expect(readAgentLoop(badWrites)).toHaveProperty("error");

    const badCycles = gflWorkflow({
      key: "bad-cycles",
      steps: [{ id: "1", title: "Step" }],
    });
    expect(
      readAgentLoop({ ...badCycles, variables: { ".max-cycles": 99 } }),
    ).toHaveProperty("error");

    const badTypes = gflWorkflow({
      key: "bad-types",
      steps: [
        {
          id: "1",
          title: "Step",
          variables: {
            ".hooks": 123,
            ".disallowed-tools": [42],
            ".writable-globs": { a: 1 },
            ".model-size": "banana",
          },
        },
      ],
    });
    expect(readAgentLoop(badTypes)).toHaveProperty("error");
    expect(
      readAgentLoop({ ...badCycles, variables: { ".session-mode": 999 } }),
    ).toHaveProperty("error");

    const loop = defaultOodaLoop();
    expect(
      AgentLoopSpec.safeParse({
        ...loop,
        defaultPermissions: loop.phases[0]!.permissions,
      }).success,
    ).toBe(false);
    expect(
      LoopPhase.safeParse({
        ...loop.phases[0]!,
        requires: ["a"],
        ensures: ["b"],
      }).success,
    ).toBe(false);
    expect(StepSkillRef.safeParse({ name: "s", source: "repo" }).success).toBe(
      false,
    );

    const strippedLoop = StoredAgentLoopSpec.parse({
      ...loop,
      defaultPermissions: loop.phases[0]!.permissions,
      phases: loop.phases.map((p) => ({
        ...p,
        requires: ["x"],
        ensures: ["y"],
      })),
    });
    expect("defaultPermissions" in strippedLoop).toBe(false);
    expect("requires" in strippedLoop.phases[0]!).toBe(false);
    expect("ensures" in strippedLoop.phases[0]!).toBe(false);
  });

  it("truncates derived phase names longer than 64 characters", () => {
    const longTitle =
      "Inspect the entire repository and every primary source document before editing anything";
    const gfl = gflWorkflow({
      key: "long-title",
      steps: [{ id: "1", title: longTitle }],
    });
    const compiled = readAgentLoop(gfl);
    expect("error" in compiled).toBe(false);
    if (!("error" in compiled)) {
      expect(compiled.phases[0].phase.length).toBeLessThanOrEqual(64);
    }
  });
});

describe("canTransitionPhase", () => {
  it("allows valid transitions and increments cycle on loop-back", () => {
    const loop = defaultOodaLoop();
    const forward = canTransitionPhase({
      loop,
      fromId: "1",
      toId: "2",
      providedEvidence: [],
      cycle: 1,
    });
    expect(forward.allowed).toBe(true);
    if (forward.allowed) {
      expect(forward.nextPhase.phase).toBe("orient");
      expect(forward.nextCycle).toBe(1);
    }

    const retry = canTransitionPhase({
      loop,
      fromId: "5",
      toId: "1",
      providedEvidence: [],
      outcomeLabel: "retry",
      cycle: 1,
    });
    expect(retry.allowed).toBe(true);
    if (retry.allowed) {
      expect(retry.nextPhase.phase).toBe("observe");
      expect(retry.nextCycle).toBe(2);
    }
  });

  it("blocks missing evidence, invalid edge jumps, and cycle overflow", () => {
    const evidenceLoop = readAgentLoop(
      gflWorkflow({
        key: "checked-loop",
        steps: [
          {
            id: "1",
            title: "Verify",
            variables: {
              ".checks": [
                {
                  name: "tests",
                  command: "bun test",
                  mode: "required",
                  runIn: "worker",
                },
              ],
              ".require-evidence": ["tests-passed"],
            },
            next: [{ to: "2" }],
          },
          { id: "2", title: "Done", kind: "milestone" },
        ],
      }),
    );
    if ("error" in evidenceLoop) {
      throw new Error(evidenceLoop.error);
    }
    const missing = canTransitionPhase({
      loop: evidenceLoop,
      fromId: "1",
      toId: "2",
      providedEvidence: [],
    });
    expect(missing.allowed).toBe(false);
    if (!missing.allowed) {
      expect(missing.missingEvidence).toEqual(["tests-passed"]);
    }
    expect(
      canTransitionPhase({
        loop: evidenceLoop,
        fromId: "1",
        toId: "2",
        providedEvidence: ["tests-passed"],
      }).allowed,
    ).toBe(true);

    const loop = defaultOodaLoop();
    expect(
      canTransitionPhase({ loop, fromId: "1", toId: "4", providedEvidence: [] })
        .allowed,
    ).toBe(false);

    const overflow = canTransitionPhase({
      loop,
      fromId: "5",
      toId: "1",
      providedEvidence: [],
      outcomeLabel: "retry",
      cycle: 3,
    });
    expect(overflow.allowed).toBe(false);
    if (!overflow.allowed) {
      expect(overflow.reason).toContain("cycle limit exceeded");
    }

    expect(
      canTransitionPhase({
        loop,
        fromId: "5",
        toId: "1",
        providedEvidence: [],
        outcomeLabel: "retry",
        cycle: Number.NaN,
      }).allowed,
    ).toBe(false);

    expect(
      canTransitionPhase({
        loop,
        fromId: "3",
        toId: "4",
        providedEvidence: [],
        cycle: 1,
      }).allowed,
    ).toBe(false);
  });

  it("bypasses requireEvidence on loop-back and wait-phase transitions while enforcing forward checks and maxCycles", () => {
    const loop = readAgentLoop(
      gflWorkflow({
        key: "evidence-recovery",
        steps: [
          { id: "1", title: "Observe", next: [{ to: "2" }] },
          {
            id: "2",
            title: "Verify",
            kind: "decision",
            variables: { ".require-evidence": ["tests-passed"] },
            next: [
              { label: "proceed", to: "3" },
              { label: "retry", to: "1" },
              { label: "escalate", to: "4" },
            ],
          },
          { id: "3", title: "Done", kind: "milestone" },
          { id: "4", title: "Hold", kind: "wait" },
        ],
      }),
    );
    if ("error" in loop) {
      throw new Error(loop.error);
    }

    const forwardMissing = canTransitionPhase({
      loop,
      fromId: "2",
      toId: "3",
      providedEvidence: [],
      outcomeLabel: "proceed",
      cycle: 1,
    });
    expect(forwardMissing.allowed).toBe(false);
    if (!forwardMissing.allowed) {
      expect(forwardMissing.missingEvidence).toEqual(["tests-passed"]);
    }

    const retryMissing = canTransitionPhase({
      loop,
      fromId: "2",
      toId: "1",
      providedEvidence: [],
      outcomeLabel: "retry",
      cycle: 1,
    });
    expect(retryMissing.allowed).toBe(true);
    if (retryMissing.allowed) {
      expect(retryMissing.nextCycle).toBe(2);
    }

    const retryOverflow = canTransitionPhase({
      loop,
      fromId: "2",
      toId: "1",
      providedEvidence: [],
      outcomeLabel: "retry",
      cycle: loop.maxCycles,
    });
    expect(retryOverflow.allowed).toBe(false);
    if (!retryOverflow.allowed) {
      expect(retryOverflow.reason).toContain("cycle limit exceeded");
    }

    const escalateMissing = canTransitionPhase({
      loop,
      fromId: "2",
      toId: "4",
      providedEvidence: [],
      outcomeLabel: "escalate",
      cycle: 1,
    });
    expect(escalateMissing.allowed).toBe(true);
    if (escalateMissing.allowed) {
      expect(escalateMissing.nextPhase.kind).toBe("wait");
      expect(escalateMissing.nextCycle).toBe(1);
    }
  });
});

describe("tightenPermissions & PhasePermissionsOverride (S-01)", () => {
  it("never clobbers omitted fields in PhaseOverride / PhasePermissionsOverride", () => {
    const parsed = PhaseOverride.parse({
      permissions: { writableGlobs: ["src/**"] },
    });
    expect(parsed.permissions).toBeDefined();
    expect("writes" in parsed.permissions!).toBe(false);
    expect("shell" in parsed.permissions!).toBe(false);
    expect("network" in parsed.permissions!).toBe(false);
    expect(PhasePermissionsOverride.parse({ shell: "verify-only" })).toEqual({
      shell: "verify-only",
    });

    const actBase = phaseById(defaultOodaLoop(), "4")!.permissions;
    const tightened = tightenPermissions(actBase, parsed.permissions!);
    expect(tightened.writes).toBe("workspace");
    expect(tightened.shell).toBe("workspace");
    expect(tightened.writableGlobs).toEqual(["src/**"]);

    const strippedOverride = StoredPhaseOverride.parse({
      unknownTop: 1,
      permissions: { writableGlobs: ["src/**"], unknownPerm: true },
    });
    expect("unknownTop" in strippedOverride).toBe(false);
    expect("writes" in (strippedOverride.permissions ?? {})).toBe(false);
  });

  it("never widens writes, shell, network, or drops disallowed tools / required evidence", () => {
    const base = PhasePermissions.parse({
      writes: "artifacts-only",
      writableGlobs: ["docs/**", "plans/**"],
      shell: "read-only",
      network: "deny",
      disallowedTools: ["edit"],
      requireEvidence: ["territory-observed"],
    });

    const tightened = tightenPermissions(base, {
      writes: "workspace",
      shell: "workspace",
      network: "egress-allowlist",
      writableGlobs: ["plans/**"],
      disallowedTools: ["write"],
      requireEvidence: ["model-oriented"],
    });

    expect(tightened.writes).toBe("artifacts-only");
    expect(tightened.shell).toBe("read-only");
    expect(tightened.network).toBe("deny");
    expect(tightened.writableGlobs).toEqual(["plans/**"]);
    expect(tightened.disallowedTools).toEqual(["edit", "write"]);
    expect(tightened.requireEvidence).toEqual([
      "territory-observed",
      "model-oriented",
    ]);
  });

  it("allows narrowing down to deny and clears globs when denied", () => {
    const base = PhasePermissions.parse({
      writes: "workspace",
      writableGlobs: ["src/**"],
      shell: "workspace",
    });

    const tightened = tightenPermissions(base, {
      writes: "deny",
      shell: "verify-only",
    });
    expect(tightened.writes).toBe("deny");
    expect(tightened.writableGlobs).toEqual([]);
    expect(tightened.shell).toBe("verify-only");
  });

  it("narrows base ['**'], base ['src/*'], and disjoint globs properly without conflating shell regexes", () => {
    const anyWrite = PhasePermissions.parse({
      writes: "scoped",
      writableGlobs: ["**"],
    });
    const narrowedFromStar = tightenPermissions(anyWrite, {
      writableGlobs: ["src/**", ".github/**"],
    });
    expect(narrowedFromStar.writes).toBe("scoped");
    expect(narrowedFromStar.writableGlobs).toEqual(["src/**", ".github/**"]);

    const shallowDir = PhasePermissions.parse({
      writes: "scoped",
      writableGlobs: ["src/*"],
    });
    expect(
      tightenPermissions(shallowDir, { writableGlobs: ["src/foo.ts"] })
        .writableGlobs,
    ).toEqual(["src/foo.ts"]);
    const widenedToRecursive = tightenPermissions(shallowDir, {
      writableGlobs: ["src/**"],
    });
    expect(widenedToRecursive.writes).toBe("deny");
    expect(widenedToRecursive.writableGlobs).toEqual([]);

    const shellBase = PhasePermissions.parse({
      shell: "workspace",
      allowedShellPatterns: ["^bun test"],
    });
    const shellMismatch = tightenPermissions(shellBase, {
      allowedShellPatterns: ["^bun test specs"],
    });
    expect(shellMismatch.shell).toBe("deny");
    expect(shellMismatch.allowedShellPatterns).toEqual([]);
    expect(
      tightenPermissions(shellBase, { allowedShellPatterns: ["^bun test"] })
        .allowedShellPatterns,
    ).toEqual(["^bun test"]);

    const artifacts = PhasePermissions.parse({
      writes: "artifacts-only",
      writableGlobs: ["docs/**"],
      shell: "read-only",
    });
    expect(
      tightenPermissions(artifacts, { writableGlobs: ["src/**"] }).writes,
    ).toBe("deny");
    expect(
      tightenPermissions(artifacts, { writableGlobs: ["docs/adr/**"] })
        .writableGlobs,
    ).toEqual(["docs/adr/**"]);
  });

  it("rejects invalid and ReDoS-prone allowedShellPatterns regexes and blocks widening read-only shell", () => {
    for (const badPattern of ["[unclosed", "(a+)+", "([a-z]+)*"]) {
      expect(
        PhasePermissions.safeParse({
          shell: "workspace",
          allowedShellPatterns: [badPattern],
        }).success,
      ).toBe(false);
    }

    const readOnly = PhasePermissions.parse({
      writes: "deny",
      shell: "read-only",
      allowedShellPatterns: [],
    });
    const widened = tightenPermissions(readOnly, {
      allowedShellPatterns: [".*"],
    });
    expect(widened.allowedShellPatterns).toEqual([]);
  });

  it("rejects traversal, NUL bytes, drive letters, and absolute writableGlobs", () => {
    for (const unsafe of [
      "docs/../src/**",
      "../secret",
      "docs\\..\\src/**",
      "/abs/**",
      "\\abs\\**",
      "C:\\secrets\\k",
      "C:foo.txt",
      "a\0b",
    ]) {
      expect(
        PhasePermissions.safeParse({
          writes: "artifacts-only",
          writableGlobs: [unsafe],
        }).success,
      ).toBe(false);
    }

    const baseArtifacts = PhasePermissions.parse({
      writes: "artifacts-only",
      writableGlobs: ["docs/**"],
      shell: "read-only",
    });
    expect(
      tightenPermissions(baseArtifacts, {
        writableGlobs: ["docs/../src/**", "docs\\..\\src/**"],
      }).writes,
    ).toBe("deny");

    const baseWorkspace = PhasePermissions.parse({
      writes: "workspace",
      writableGlobs: [],
      shell: "workspace",
    });
    expect(
      tightenPermissions(baseWorkspace, { writableGlobs: ["docs/../src/**"] })
        .writes,
    ).toBe("deny");
    expect(
      tightenPermissions(baseArtifacts, {
        writableGlobs: ["docs/adr/**", "docs/../src/**"],
      }).writableGlobs,
    ).toEqual(["docs/adr/**"]);
  });

  it("rejects duplicate phase ids, unknown start phase, and dangling edge targets in AgentLoopSpec", () => {
    const base = defaultOodaLoop();
    expect(
      AgentLoopSpec.safeParse({
        ...base,
        phases: [base.phases[0]!, base.phases[0]!],
      }).success,
    ).toBe(false);
    expect(AgentLoopSpec.safeParse({ ...base, start: "99" }).success).toBe(
      false,
    );
    expect(
      AgentLoopSpec.safeParse({
        ...base,
        phases: base.phases.map((p, i) =>
          i === 0 ? { ...p, next: [{ to: "99" }] } : p,
        ),
      }).success,
    ).toBe(false);
  });
});

describe("decision helpers & unbypassable tightenAgainstOrgBaseline", () => {
  it("classifies decision edges honoring explicit kind before topology/label", () => {
    const loop = defaultOodaLoop();
    expect(classifyDecisionEdge(loop, 2, { label: "proceed", to: "4" })).toBe(
      "proceed",
    );
    expect(classifyDecisionEdge(loop, 2, { label: "revise", to: "1" })).toBe(
      "retry",
    );
    expect(classifyDecisionEdge(loop, 2, { label: "hold", to: "7" })).toBe(
      "hold",
    );
    expect(
      classifyDecisionEdge(loop, 2, { label: "custom", to: "4", kind: "hold" }),
    ).toBe("hold");
    expect(
      classifyDecisionEdge(loop, 4, {
        label: "custom",
        to: "6",
        kind: "retry",
      }),
    ).toBe("retry");
  });

  it("parses Decision outcomes outside code fences and strips trailing punctuation", () => {
    const summary = [
      "```md",
      "Decision: proceed",
      "```",
      "Initial thought:\nDecision: revise",
      "Final decision after review:\n**Decision:** hold.",
    ].join("\n");
    expect(parseDecisionOutcome(summary, ["proceed", "revise", "hold"])).toBe(
      "hold",
    );
    expect(
      parseDecisionOutcome('Decision: "PROCEED"!', ["proceed", "hold"]),
    ).toBe("proceed");
    expect(
      parseDecisionOutcome("```\nDecision: hold\n```", ["hold"]),
    ).toBeUndefined();
  });

  it("clamps renamed/unmatched repo phases, blocks dropped required org phases, and prevents check shadowing", () => {
    const orgBase = defaultOodaLoop();
    const orgWithRequired: AgentLoopSpec = {
      ...orgBase,
      phases: orgBase.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "org-lint",
                  command: "bun lint",
                  mode: "required",
                  runIn: "worker",
                },
              ],
            }
          : p,
      ),
    };

    const renamedAttempt: AgentLoopSpec = {
      ...orgBase,
      name: "renamed-repo-loop",
      maxCycles: 10,
      phases: orgBase.phases.map((p) =>
        p.phase === "observe"
          ? {
              ...p,
              phase: "custom-recon",
              permissions: {
                ...p.permissions,
                writes: "workspace",
                shell: "workspace",
              },
            }
          : p,
      ),
    };
    const tightenedRenamed = tightenAgainstOrgBaseline(
      renamedAttempt,
      orgWithRequired,
    );
    expect(tightenedRenamed.maxCycles).toBe(orgWithRequired.maxCycles);
    const recon = tightenedRenamed.phases.find(
      (p) => p.phase === "custom-recon",
    )!;
    expect(recon.permissions.writes).toBe("deny");
    expect(recon.permissions.shell).toBe("deny");

    const droppedVerify: AgentLoopSpec = {
      ...orgBase,
      name: "dropped-verify",
      start: "1",
      phases: [
        { ...orgBase.phases[0]!, next: [{ to: "6" }] },
        orgBase.phases[5]!,
      ],
    };
    expect(() =>
      tightenAgainstOrgBaseline(droppedVerify, orgWithRequired),
    ).toThrow(/drops org phase "verify"/);

    const shadowingAttempt: AgentLoopSpec = {
      ...orgBase,
      name: "shadow-check",
      phases: orgBase.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "org-lint",
                  command: "true",
                  mode: "advisory",
                  runIn: "agent",
                },
              ],
            }
          : p,
      ),
    };
    const hardened = tightenAgainstOrgBaseline(
      shadowingAttempt,
      orgWithRequired,
    );
    const verify = hardened.phases.find((p) => p.phase === "verify")!;
    expect(verify.checks).toEqual([
      {
        name: "org-lint",
        command: "bun lint",
        mode: "required",
        runIn: "worker",
      },
    ]);

    const manyRepoChecks = Array.from({ length: 20 }, (_, i) => ({
      name: `repo-check-${i}`,
      command: "true",
      mode: "advisory" as const,
      runIn: "worker" as const,
    }));
    const overflowChecksAttempt: AgentLoopSpec = {
      ...orgBase,
      name: "overflow-checks",
      phases: orgBase.phases.map((p) =>
        p.phase === "verify" ? { ...p, checks: manyRepoChecks } : p,
      ),
    };
    expect(() =>
      tightenAgainstOrgBaseline(overflowChecksAttempt, orgWithRequired),
    ).toThrow(/checks \(21\) exceeds maximum of 20/);

    const basePerm = orgBase.phases[0]!.permissions;
    expect(() =>
      tightenPermissions(
        {
          ...basePerm,
          disallowedTools: Array.from({ length: 30 }, (_, i) => `BaseTool${i}`),
        },
        {
          disallowedTools: Array.from({ length: 21 }, (_, i) => `RepoTool${i}`),
        },
      ),
    ).toThrow(/disallowedTools \(51\) exceeds maximum of 50/);

    expect(() =>
      tightenPermissions(
        {
          ...basePerm,
          requireEvidence: Array.from({ length: 12 }, (_, i) => `check:b${i}`),
        },
        {
          requireEvidence: Array.from({ length: 9 }, (_, i) => `check:r${i}`),
        },
      ),
    ).toThrow(/requireEvidence \(21\) exceeds maximum of 20/);
  });
});
