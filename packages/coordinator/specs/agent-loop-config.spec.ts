import { describe, expect, it } from "bun:test";
import {
  MAX_HOOK_RULES,
  MAX_PHASE_CHECKS,
  MAX_PHASE_INSTRUCTIONS,
  MAX_PHASE_SKILLS,
  MAX_SKILL_CATALOG,
  defaultOodaLoop,
  type HookPolicySpec,
} from "@kado/protocol";
import { resolveAssignmentLoopAndHooks } from "../src/workflows/agent-loop-config";

const orgHook: HookPolicySpec = {
  name: "org-hooks",
  version: "1",
  skills: [{ name: "shared-skill", content: "org version" }],
  rules: [
    {
      id: "org-deny-secret",
      title: "Org deny",
      events: ["pre-tool"],
      phases: ["*"],
      tools: ["write", "edit"],
      pathGlobs: ["**/*.env"],
      commandPatterns: [],
      decision: "deny",
      dedupe: "none",
      stopAttempt: true,
    },
  ],
};

const repoHook: HookPolicySpec = {
  name: "repo-hooks",
  version: "1",
  skills: [{ name: "shared-skill", content: "repo version" }],
  rules: [
    {
      id: "repo-docker-inject",
      title: "Inject docker skill",
      events: ["pre-tool"],
      phases: ["act"],
      tools: ["create"],
      pathGlobs: ["**/Dockerfile*"],
      commandPatterns: [],
      decision: "inject",
      dedupe: "once-per-phase",
      skill: "docker-opt",
      stopAttempt: false,
    },
  ],
};

describe("resolveAssignmentLoopAndHooks", () => {
  it("returns empty object when neither org nor repo configures loops or hooks", () => {
    expect(resolveAssignmentLoopAndHooks({})).toEqual({});
    expect(
      resolveAssignmentLoopAndHooks({
        orgSettings: { enableOodaDefault: false },
        kind: "code",
      }),
    ).toEqual({});
  });

  it("enables default OODA loop for code runs when org sets enableOodaDefault", () => {
    const resolved = resolveAssignmentLoopAndHooks({
      orgSettings: { enableOodaDefault: true },
      kind: "code",
    });
    expect(resolved.agentLoop?.name).toBe("ooda-loop");
    expect(resolved.agentLoop?.phases.map((p) => p.phase)).toEqual([
      "observe",
      "orient",
      "decide",
      "act",
      "verify",
      "done",
      "hold",
    ]);

    const nonCode = resolveAssignmentLoopAndHooks({
      orgSettings: { enableOodaDefault: true },
      kind: "review",
    });
    expect(nonCode.agentLoop).toBeUndefined();

    const nonCodeOrgExplicit = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: defaultOodaLoop() },
      kind: "review",
    });
    expect(nonCodeOrgExplicit.agentLoop?.name).toBe("ooda-loop");

    const nonCodeRepoExplicit = resolveAssignmentLoopAndHooks({
      orgSettings: { enableOodaDefault: true },
      repoSettings: {
        agentLoop: {
          ...defaultOodaLoop(),
          name: "qa-loop",
        },
      },
      kind: "qa",
    });
    expect(nonCodeRepoExplicit.agentLoop?.name).toBe("qa-loop");

    const orgWithCheck = {
      ...defaultOodaLoop(),
      phases: defaultOodaLoop().phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "org-qa-check",
                  command: "bun test",
                  mode: "required" as const,
                  runIn: "worker" as const,
                },
              ],
            }
          : p,
      ),
    };
    const wideNonCodeRepo = {
      ...defaultOodaLoop(),
      name: "qa-loop",
      phases: defaultOodaLoop().phases.map((p) =>
        p.phase === "observe"
          ? {
              ...p,
              permissions: {
                ...p.permissions,
                writes: "workspace" as const,
                shell: "workspace" as const,
              },
            }
          : p,
      ),
    };
    const nonCodeTightened = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: orgWithCheck },
      repoSettings: { agentLoop: wideNonCodeRepo },
      kind: "qa",
    });
    expect(nonCodeTightened.agentLoop?.name).toBe("qa-loop");
    const qaObserve = nonCodeTightened.agentLoop!.phases.find(
      (p) => p.phase === "observe",
    )!;
    const qaVerify = nonCodeTightened.agentLoop!.phases.find(
      (p) => p.phase === "verify",
    )!;
    expect(qaObserve.permissions.writes).toBe("deny");
    expect(qaObserve.permissions.shell).toBe("read-only");
    expect(qaVerify.checks.some((c) => c.name === "org-qa-check")).toBe(true);
  });

  it("blocks allowedShellPatterns widening on read-only/verify-only base phases", () => {
    const resolved = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: defaultOodaLoop() },
      repoSettings: {
        phaseOverrides: {
          observe: {
            permissions: { allowedShellPatterns: [".*"] },
          },
          verify: {
            permissions: { allowedShellPatterns: ["^curl "] },
          },
        },
      },
    });
    const observe = resolved.agentLoop!.phases.find(
      (p) => p.phase === "observe",
    )!;
    const verify = resolved.agentLoop!.phases.find(
      (p) => p.phase === "verify",
    )!;
    expect(observe.permissions.allowedShellPatterns).toEqual([]);
    expect(verify.permissions.allowedShellPatterns).toEqual([]);
  });

  it("merges phaseOverrides monotonically (repo can tighten, never widen)", () => {
    const base = defaultOodaLoop();
    const resolved = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: base },
      repoSettings: {
        phaseOverrides: {
          observe: {
            permissions: {
              writes: "workspace",
              shell: "workspace",
              network: "deny",
            },
            addSkills: ["docker-opt"],
            instructions: "Inspect Dockerfiles closely.",
          },
          act: {
            permissions: {
              writes: "scoped",
              writableGlobs: ["src/**"],
            },
            addChecks: [
              {
                name: "unit",
                command: "bun test",
                mode: "required",
                runIn: "worker",
              },
            ],
            modelSize: "large",
          },
        },
      },
    });

    const observe = resolved.agentLoop!.phases.find(
      (p) => p.phase === "observe",
    )!;
    // Cannot widen observe from deny/read-only to workspace!
    expect(observe.permissions.writes).toBe("deny");
    expect(observe.permissions.shell).toBe("read-only");
    // Can tighten network to deny!
    expect(observe.permissions.network).toBe("deny");
    expect(observe.skills.some((s) => s.name === "docker-opt")).toBe(true);
    expect(observe.instructions).toContain("Inspect Dockerfiles closely.");

    const act = resolved.agentLoop!.phases.find((p) => p.phase === "act")!;
    expect(act.permissions.writes).toBe("scoped");
    expect(act.permissions.writableGlobs).toEqual(["src/**"]);
    expect(act.checks.some((c) => c.name === "unit")).toBe(true);
    expect(act.modelSize).toBe("large");
  });

  it("composes org hooks before repo hooks and merges skill catalogs", () => {
    const resolved = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultHookWorkflows: [orgHook] },
      repoSettings: {
        hookWorkflows: [repoHook],
        skills: [{ name: "docker-opt", content: "Use BuildKit." }],
      },
    });
    expect(resolved.hooks?.rules.map((r) => r.id)).toEqual([
      "org-deny-secret",
      "repo-docker-inject",
    ]);
    expect(
      resolved.hooks?.skills.find((s) => s.name === "shared-skill")?.content,
    ).toBe("org version");
    expect(
      resolved.hooks?.skills.find((s) => s.name === "docker-opt")?.content,
    ).toBe("Use BuildKit.");
  });

  it("tightens repoSettings.agentLoop against org baseline permissions and keeps org required checks", () => {
    const orgBase = defaultOodaLoop();
    const orgWithCheck = {
      ...orgBase,
      phases: orgBase.phases.map((p) =>
        p.phase === "verify"
          ? {
              ...p,
              checks: [
                {
                  name: "org-lint",
                  command: "bun run lint",
                  mode: "required" as const,
                  runIn: "worker" as const,
                },
              ],
            }
          : p,
      ),
    };
    const wideRepoLoop = {
      ...orgBase,
      phases: orgBase.phases.map((p) =>
        p.phase === "observe"
          ? {
              ...p,
              permissions: {
                ...p.permissions,
                writes: "workspace" as const,
                shell: "workspace" as const,
              },
            }
          : p,
      ),
    };
    const resolved = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: orgWithCheck },
      repoSettings: { agentLoop: wideRepoLoop },
      kind: "code",
    });
    const observe = resolved.agentLoop!.phases.find(
      (p) => p.phase === "observe",
    )!;
    expect(observe.permissions.writes).toBe("deny");
    expect(observe.permissions.shell).toBe("read-only");

    const verify = resolved.agentLoop!.phases.find(
      (p) => p.phase === "verify",
    )!;
    expect(verify.checks.some((c) => c.name === "org-lint")).toBe(true);
  });

  it("scopes repo hookWorkflows via agentLoop.hookWorkflows while preserving all org defaultHookWorkflows", () => {
    const secondOrgHook: HookPolicySpec = {
      ...orgHook,
      name: "org-compliance-hooks",
      skills: [{ name: "org-only-skill", content: "always kept" }],
      rules: [
        {
          ...orgHook.rules[0]!,
          id: "org-compliance-deny",
        },
      ],
    };
    const extraRepoHook: HookPolicySpec = {
      ...repoHook,
      name: "repo-extra-hooks",
      skills: [{ name: "extra-skill", content: "only when selected" }],
      rules: [
        {
          ...repoHook.rules[0]!,
          id: "repo-extra-inject",
        },
      ],
    };

    const scoped = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultHookWorkflows: [orgHook, secondOrgHook] },
      repoSettings: {
        agentLoop: {
          ...defaultOodaLoop(),
          hookWorkflows: ["repo-hooks"],
        },
        hookWorkflows: [repoHook, extraRepoHook],
      },
      kind: "review",
    });

    expect(scoped.hooks?.rules.map((r) => r.id)).toEqual([
      "org-deny-secret",
      "org-compliance-deny",
      "repo-docker-inject",
    ]);
    expect(scoped.hooks?.skills.map((s) => s.name)).toContain("org-only-skill");
    expect(scoped.hooks?.skills.map((s) => s.name)).not.toContain(
      "extra-skill",
    );

    const unscoped = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultHookWorkflows: [orgHook, secondOrgHook] },
      repoSettings: {
        agentLoop: {
          ...defaultOodaLoop(),
          hookWorkflows: [],
        },
        hookWorkflows: [repoHook, extraRepoHook],
      },
      kind: "review",
    });
    expect(unscoped.hooks?.rules.map((r) => r.id)).toEqual([
      "org-deny-secret",
      "org-compliance-deny",
      "repo-docker-inject",
      "repo-extra-inject",
    ]);
  });

  it("omits agentLoop for converse and compact assignments while preserving hooks", () => {
    for (const kind of ["converse", "compact"] as const) {
      const resolved = resolveAssignmentLoopAndHooks({
        orgSettings: {
          enableOodaDefault: true,
          defaultAgentLoop: defaultOodaLoop(),
          defaultHookWorkflows: [orgHook],
        },
        repoSettings: {
          agentLoop: {
            ...defaultOodaLoop(),
            name: "repo-custom-loop",
            hookWorkflows: ["repo-hooks"],
          },
          hookWorkflows: [repoHook],
          skills: [{ name: "docker-opt", content: "Use BuildKit." }],
        },
        kind,
      });

      expect(resolved.agentLoop).toBeUndefined();
      expect(resolved.hooks?.rules.map((r) => r.id)).toEqual([
        "org-deny-secret",
        "repo-docker-inject",
      ]);
      expect(
        resolved.hooks?.skills.find((s) => s.name === "docker-opt")?.content,
      ).toBe("Use BuildKit.");
    }
  });

  it("scopes noCheckout repo hooks via repoSettings.agentLoop.hookWorkflows and omits unreferenced zero-rule hooks (S-08)", () => {
    const extraRepoHook: HookPolicySpec = {
      ...repoHook,
      name: "repo-extra-hooks",
      rules: [{ ...repoHook.rules[0]!, id: "repo-extra-inject" }],
    };
    const scopedNoCheckout = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultHookWorkflows: [orgHook] },
      repoSettings: {
        agentLoop: {
          ...defaultOodaLoop(),
          hookWorkflows: ["repo-hooks"],
        },
        hookWorkflows: [repoHook, extraRepoHook],
      },
      kind: "converse",
    });
    expect(scopedNoCheckout.agentLoop).toBeUndefined();
    expect(scopedNoCheckout.hooks?.rules.map((r) => r.id)).toEqual([
      "org-deny-secret",
      "repo-docker-inject",
    ]);

    const unreferencedSkillsOnly = resolveAssignmentLoopAndHooks({
      repoSettings: {
        skills: [{ name: "unused-skill", content: "Not referenced." }],
      },
      kind: "converse",
    });
    expect(unreferencedSkillsOnly.hooks).toBeUndefined();

    const referencedByPhase = resolveAssignmentLoopAndHooks({
      orgSettings: { enableOodaDefault: true },
      repoSettings: {
        phaseOverrides: { act: { addSkills: ["docker-opt"] } },
        skills: [{ name: "docker-opt", content: "Use BuildKit." }],
      },
      kind: "code",
    });
    expect(referencedByPhase.hooks?.rules).toEqual([]);
    expect(referencedByPhase.hooks?.skills.map((s) => s.name)).toEqual([
      "docker-opt",
    ]);
  });

  it("fails closed when merged rules, skills, checks, or instructions exceed MAX_* bounds and blocks prototype overrides (S-08)", () => {
    const protoOverrides = Object.assign(
      Object.create({ observe: { instructions: "injected" } }),
      { act: {} },
    );
    const safeLoop = resolveAssignmentLoopAndHooks({
      orgSettings: { defaultAgentLoop: defaultOodaLoop() },
      repoSettings: { phaseOverrides: protoOverrides },
    });
    expect(
      safeLoop.agentLoop?.phases.find((p) => p.phase === "observe")
        ?.instructions ?? "",
    ).not.toContain("injected");

    const manyRules = Array.from({ length: MAX_HOOK_RULES + 1 }, (_, i) => ({
      ...repoHook.rules[0]!,
      id: `rule-${i}`,
    }));
    expect(() =>
      resolveAssignmentLoopAndHooks({
        repoSettings: {
          hookWorkflows: [
            {
              name: "too-many-rules",
              version: "1",
              rules: manyRules,
              skills: [],
            },
          ],
        },
      }),
    ).toThrow(`exceeds maximum of ${MAX_HOOK_RULES}`);

    const manySkills = Array.from(
      { length: MAX_SKILL_CATALOG + 1 },
      (_, i) => ({
        name: `skill-${i}`,
        content: "x",
      }),
    );
    expect(() =>
      resolveAssignmentLoopAndHooks({
        orgSettings: { defaultHookWorkflows: [orgHook] },
        repoSettings: { skills: manySkills },
      }),
    ).toThrow(`exceeds maximum of ${MAX_SKILL_CATALOG}`);

    const manyChecks = Array.from({ length: MAX_PHASE_CHECKS + 1 }, (_, i) => ({
      name: `check-${i}`,
      command: "true",
      mode: "required" as const,
      runIn: "worker" as const,
    }));
    expect(() =>
      resolveAssignmentLoopAndHooks({
        orgSettings: { defaultAgentLoop: defaultOodaLoop() },
        repoSettings: { phaseOverrides: { verify: { addChecks: manyChecks } } },
      }),
    ).toThrow(`exceeds maximum of ${MAX_PHASE_CHECKS}`);

    const manyPhaseSkills = Array.from(
      { length: MAX_PHASE_SKILLS + 1 },
      (_, i) => `s-${i}`,
    );
    expect(() =>
      resolveAssignmentLoopAndHooks({
        orgSettings: { defaultAgentLoop: defaultOodaLoop() },
        repoSettings: {
          phaseOverrides: { act: { addSkills: manyPhaseSkills } },
        },
      }),
    ).toThrow(`exceeds maximum of ${MAX_PHASE_SKILLS}`);

    expect(() =>
      resolveAssignmentLoopAndHooks({
        orgSettings: { defaultAgentLoop: defaultOodaLoop() },
        repoSettings: {
          phaseOverrides: {
            act: { instructions: "a".repeat(MAX_PHASE_INSTRUCTIONS + 1) },
          },
        },
      }),
    ).toThrow(`exceeds maximum of ${MAX_PHASE_INSTRUCTIONS}`);
  });
});
