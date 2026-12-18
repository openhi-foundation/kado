import { describe, expect, it } from "bun:test";
import {
  HOOK_EVENTS,
  HookEvaluationResult,
  HookPolicySpec,
  HookRule,
  NormalizedToolCall,
  StoredHookPolicySpec,
  StoredHookRule,
  matchAnchoredGlob,
  matchesGlob,
  readHookWorkflow,
  toRelativePosix,
} from "../src/hooks";
import { gflWorkflow } from "../src/workflows";

describe("readHookWorkflow & HookRule schema", () => {
  it("compiles a GFL hook workflow without delivery outputs, engine, or dummy milestones", () => {
    const gfl = gflWorkflow({
      key: "container-hooks",
      lanes: ["Agent"],
      steps: [
        {
          id: "1",
          title: "Nudge on container read",
          role: "Agent",
          variables: {
            ".events": [":pre-tool"],
            ".tools": [":read"],
            ".paths": ["**/Dockerfile*"],
            ".decision": ":nudge",
            ".dedupe": ":once-per-target",
            ".message": "Consider consulting the container build skill.",
          },
        },
        {
          id: "2",
          title: "Inject skill on container create",
          role: "Agent",
          actions: [
            { on: "done", calls: "hook:allow" },
            { on: ":in-progress", calls: '"hook:inject"' },
          ],
          variables: {
            ".events": ["pre-tool"],
            ".tools": ["create"],
            ".paths": ["**/Dockerfile*"],
            ".skill": ":container-build",
            ".message":
              "Follow the container build guide when creating a Dockerfile.",
          },
        },
      ],
    });
    expect(gfl.outputs).toBeUndefined();

    const policy = readHookWorkflow(gfl, {
      skills: [
        {
          name: "container-build",
          summary: "Multi-stage container optimization",
          content: "Use BuildKit cache mounts and minimal runtime images.",
        },
      ],
    });
    if ("error" in policy) {
      throw new Error(policy.error);
    }
    expect(policy.name).toBe("container-hooks");
    expect(policy.rules).toHaveLength(2);
    expect(policy.rules[0]?.decision).toBe("nudge");
    expect(policy.rules[1]?.decision).toBe("inject");
    expect(policy.rules[1]?.skill).toBe("container-build");
    expect(policy.skills).toHaveLength(1);
  });

  it("preserves dotfiles and ./ prefixes in hook pathGlobs (S-02)", () => {
    const gfl = gflWorkflow({
      key: "dotfile-hooks",
      steps: [
        {
          id: "1",
          title: "Protect dotfiles",
          action: { on: ":in-progress", calls: "hook:deny" },
          variables: {
            ".events": [":pre-tool"],
            ".paths": [".env", ".github/**", "./src/**", ".*", '".env.local"'],
          },
        },
      ],
    });
    const policy = readHookWorkflow(gfl);
    if ("error" in policy) {
      throw new Error(policy.error);
    }
    expect(policy.rules[0]?.pathGlobs).toEqual([
      ".env",
      ".github/**",
      "./src/**",
      ".*",
      ".env.local",
    ]);
  });

  it("continues to parse legacy hook diagrams that include delivery outputs", () => {
    const legacy = gflWorkflow({
      key: "legacy-hooks",
      lanes: ["Agent"],
      result: { kind: "artifact", artifact: "hook-policy", format: "json" },
      engine: { kind: "kado" },
      steps: [
        {
          id: "1",
          title: "Advise",
          variables: {
            ".events": ["pre-tool"],
            ".decision": "advise",
          },
        },
      ],
    });
    const policy = readHookWorkflow(legacy);
    if ("error" in policy) {
      throw new Error(policy.error);
    }
    expect(policy.name).toBe("legacy-hooks");
    expect(policy.rules[0]?.decision).toBe("advise");
  });

  it("enforces strict write schemas, drops dead events/fields, and strips retired keys on Stored* reads", () => {
    expect(HOOK_EVENTS).not.toContain("phase-enter");
    expect(HOOK_EVENTS).not.toContain("phase-exit");

    expect(
      HookRule.safeParse({
        id: "r1",
        title: "Unknown failMode",
        events: ["pre-tool"],
        decision: "deny",
        failMode: "open",
        timeoutMs: 1000,
      }).success,
    ).toBe(false);

    const stored = StoredHookPolicySpec.parse({
      name: "legacy-policy",
      extraField: true,
      rules: [
        {
          id: "r1",
          title: "Legacy rule",
          events: ["pre-tool"],
          decision: "deny",
          failMode: "closed",
          timeoutMs: 5000,
        },
      ],
    });
    expect("extraField" in stored).toBe(false);
    expect("failMode" in (stored.rules[0] ?? {})).toBe(false);
    expect("timeoutMs" in (stored.rules[0] ?? {})).toBe(false);
    expect(
      StoredHookRule.safeParse({
        id: "r",
        title: "x",
        events: ["pre-tool"],
        decision: "deny",
        failMode: "closed",
      }).success,
    ).toBe(true);

    expect(
      HookRule.safeParse({
        id: "r",
        title: "Deny",
        events: ["pre-tool"],
        decision: "deny",
        dedupe: "once-per-session",
      }).success,
    ).toBe(false);

    for (const badPattern of ["[unclosed", "(a+)+$", "([a-z]+)*"]) {
      expect(
        HookRule.safeParse({
          id: "r",
          title: "Bad regex",
          events: ["pre-tool"],
          decision: "deny",
          commandPatterns: [badPattern],
        }).success,
      ).toBe(false);
    }

    const badGfl = gflWorkflow({
      key: "bad-hook",
      steps: [
        {
          id: "1",
          title: "Bad",
          variables: {
            ".events": ["phase-enter"],
            ".decision": "deny",
          },
        },
      ],
    });
    expect(readHookWorkflow(badGfl)).toHaveProperty("error");

    expect(
      HookPolicySpec.safeParse({
        name: "p",
        unknownProp: 1,
      }).success,
    ).toBe(false);

    const call = NormalizedToolCall.parse({
      harness: "claude",
      rawTool: "Edit",
      tool: "edit",
      targets: [{ path: "src/app.ts", op: "edit" }],
    });
    expect(call.tool).toBe("edit");

    const evalRes = HookEvaluationResult.parse({
      decision: "allow",
      stopAttempt: false,
      messages: [],
      injectedSkills: [],
      matchedRules: [],
    });
    expect(evalRes.decision).toBe("allow");
  });
});

describe("glob and path helpers", () => {
  it("matches case-sensitively, handles dotfiles and ./ prefixes, and avoids ReDoS", () => {
    expect(matchesGlob("infra/worker/Dockerfile", "**/Dockerfile*")).toBe(true);
    expect(matchesGlob("Dockerfile.prod", "Dockerfile*")).toBe(true);
    expect(matchesGlob("Dockerfile.prod", "dockerfile*")).toBe(false);
    expect(matchesGlob("src/App.ts", "src/*.ts")).toBe(true);
    expect(matchesGlob("src/App.ts", "src/*.TS")).toBe(false);
    expect(matchesGlob("src/App.ts", "*.TS")).toBe(false);
    expect(matchesGlob("src/app.ts", "SRC/**")).toBe(false);
    expect(matchesGlob("src/app.ts", "docs/**")).toBe(false);

    expect(matchesGlob(".env", "**/*.env")).toBe(true);
    expect(matchesGlob("src/.env", "src/**")).toBe(true);
    expect(matchesGlob(".env", ".*")).toBe(true);
    expect(matchesGlob("./src/app.ts", "src/**")).toBe(true);
    expect(matchesGlob("src/app.ts", "./src/**")).toBe(true);

    expect(matchAnchoredGlob("secrets/README.md", "README.md")).toBe(false);
    expect(matchesGlob("secrets/README.md", "README.md")).toBe(true);
    expect(matchAnchoredGlob("src/App.ts", "src/*.ts")).toBe(true);
    expect(matchAnchoredGlob("src/App.ts", "src/*.TS")).toBe(false);

    const start = performance.now();
    expect(matchesGlob(`${"a/".repeat(40)}b`, `${"**/".repeat(40)}c`)).toBe(
      false,
    );
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("normalizes relative posix paths and rejects escapes or unsafe prefixes", () => {
    expect(toRelativePosix("src\\app.ts")).toBe("src/app.ts");
    expect(toRelativePosix("/work/src/app.ts", "/work")).toBe("src/app.ts");
    expect(toRelativePosix("/etc/passwd")).toBeNull();
    expect(toRelativePosix("/other/file.ts", "/work")).toBeNull();
    expect(toRelativePosix("docs/../src/app.ts", undefined, false)).toBeNull();
    expect(toRelativePosix("docs/../secrets/k", undefined, true)).toBe(
      "secrets/k",
    );
    expect(toRelativePosix("C:\\secrets\\k")).toBeNull();
    expect(toRelativePosix("a\0b")).toBeNull();
  });
});
