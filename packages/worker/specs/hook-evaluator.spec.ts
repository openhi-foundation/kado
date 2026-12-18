import { describe, expect, it } from "bun:test";
import {
  HookRule,
  defaultOodaLoop,
  gflWorkflow,
  phaseById,
  readHookWorkflow,
} from "@kado/protocol";
import { normalizeToolCall } from "../src/guard";
import {
  evaluateHookEvent,
  evaluatePhasePermissions,
} from "../src/hook-evaluator";

describe("normalizeToolCall", () => {
  it("normalizes Claude, Codex, and OpenCode tool names", () => {
    expect(
      normalizeToolCall("claude", "Bash", { command: "git status" }).tool,
    ).toBe("shell");
    expect(
      normalizeToolCall("codex", "exec_command", { cmd: "bun test" }).command,
    ).toBe("bun test");
    expect(
      normalizeToolCall("opencode", "webfetch", { url: "https://example.com" })
        .tool,
    ).toBe("network");
    expect(
      normalizeToolCall("claude", "mcp__playwright__browser_navigate", {
        url: "http://127.0.0.1:3000",
      }).tool,
    ).toBe("browser");
  });

  it("extracts every target from multi-file apply_patch strings", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: docs/plan.md",
      "@@",
      "*** Add File: src/secret.ts",
      "+export const x = 1;",
      "*** Delete File: docs/old.md",
      "*** End Patch",
    ].join("\n");
    const call = normalizeToolCall("codex", "apply_patch", patch);
    expect(call.targets).toEqual([
      { path: "docs/plan.md", op: "edit" },
      { path: "src/secret.ts", op: "create" },
      { path: "docs/old.md", op: "delete" },
    ]);
    expect(call.tool).toBe("create");

    // Codex 0.163.0-0.177.4 sends apply_patch input wrapped in { command }.
    const wrapped = normalizeToolCall("codex", "apply_patch", {
      command: patch,
    });
    expect(wrapped.targets).toEqual([
      { path: "docs/plan.md", op: "edit" },
      { path: "src/secret.ts", op: "create" },
      { path: "docs/old.md", op: "delete" },
    ]);
    expect(wrapped.tool).toBe("create");

    // OpenCode V2 Code Mode execute is classified conservatively as shell.
    const execCall = normalizeToolCall("opencode", "execute", {
      code: "await fetch('https://example.com')",
    });
    expect(execCall.tool).toBe("shell");
    expect(execCall.command).toContain("fetch");

    // Array-form shell commands (e.g. Codex local_shell) normalize to a string
    // so command checks and commandPatterns cannot be bypassed.
    const arrayCmd = normalizeToolCall("codex", "local_shell", {
      command: ["bash", "-lc", "git push origin main"],
    });
    expect(arrayCmd.tool).toBe("shell");
    expect(arrayCmd.command).toContain("git push origin main");
  });

  it("denies OpenCode execute in non-workspace phases and tightens READ_ONLY_CMD boundary", () => {
    const readOnly = phaseById(defaultOodaLoop(), "1")!;
    const executeCall = normalizeToolCall("opencode", "execute", {
      code: 'cat(process.mainModule.require("fs").writeFileSync("src/pwn.ts","x"))',
    });
    expect(
      evaluateHookEvent({
        phase: readOnly,
        event: "pre-tool",
        call: executeCall,
      }).decision,
    ).toBe("deny");

    const fakeCatCall = normalizeToolCall("claude", "Bash", {
      command: "cat(process.exit(1))",
    });
    expect(
      evaluateHookEvent({
        phase: readOnly,
        event: "pre-tool",
        call: fakeCatCall,
      }).decision,
    ).toBe("deny");
  });

  it("classifies write as create or edit using existingPaths", () => {
    const existing = new Set(["Dockerfile"]);
    expect(
      normalizeToolCall(
        "claude",
        "Write",
        { file_path: "Dockerfile" },
        {
          existingPaths: existing,
        },
      ).tool,
    ).toBe("edit");
    expect(
      normalizeToolCall(
        "claude",
        "Write",
        { file_path: "apps/api/Dockerfile" },
        {
          existingPaths: existing,
        },
      ).tool,
    ).toBe("create");
  });
});

describe("evaluatePhasePermissions", () => {
  const loop = defaultOodaLoop();
  const observe = phaseById(loop, "1")!;
  const orient = phaseById(loop, "2")!;
  const decide = phaseById(loop, "3")!;
  const act = phaseById(loop, "4")!;
  const verify = phaseById(loop, "5")!;
  const scopedPhase = {
    ...orient,
    permissions: {
      ...orient.permissions,
      writes: "artifacts-only" as const,
      writableGlobs: ["docs/**", "plans/**", "artifacts/**"],
      disallowedTools: [],
    },
  };

  it("blocks writes and mutating/chained shell commands in Observe, Orient, and Decide", () => {
    const edit = normalizeToolCall("claude", "Edit", {
      file_path: "src/index.ts",
    });
    expect(evaluatePhasePermissions(observe, edit)?.decision).toBe("deny");
    expect(evaluatePhasePermissions(orient, edit)?.decision).toBe("deny");
    expect(evaluatePhasePermissions(decide, edit)?.decision).toBe("deny");

    const docWrite = normalizeToolCall("claude", "Write", {
      file_path: "docs/scratch-plan.md",
    });
    expect(evaluatePhasePermissions(orient, docWrite)?.decision).toBe("deny");
    expect(evaluatePhasePermissions(decide, docWrite)?.decision).toBe("deny");

    const chained = normalizeToolCall("claude", "Bash", {
      command: "git status && rm -rf src",
    });
    expect(evaluatePhasePermissions(observe, chained)?.decision).toBe("deny");

    const sub = normalizeToolCall("claude", "Bash", {
      command: "echo $(cat secret)",
    });
    expect(evaluatePhasePermissions(observe, sub)?.decision).toBe("deny");

    const sedInPlace = normalizeToolCall("claude", "Bash", {
      command: "sed -i 's/a/b/' src/index.ts",
    });
    expect(evaluatePhasePermissions(observe, sedInPlace)?.decision).toBe(
      "deny",
    );

    const readOnly = normalizeToolCall("claude", "Bash", {
      command: "git status",
    });
    expect(evaluatePhasePermissions(observe, readOnly)).toBeNull();
  });

  it("enforces writableGlobs on every file in a multi-file apply_patch and blocks traversal", () => {
    const okPatch = normalizeToolCall(
      "codex",
      "apply_patch",
      "*** Update File: docs/notes.md\n*** Add File: plans/spec.md",
    );
    expect(evaluatePhasePermissions(scopedPhase, okPatch)).toBeNull();

    const partialEscape = normalizeToolCall(
      "codex",
      "apply_patch",
      "*** Update File: docs/notes.md\n*** Add File: src/app.ts",
    );
    expect(evaluatePhasePermissions(scopedPhase, partialEscape)?.decision).toBe(
      "deny",
    );

    const traversal = normalizeToolCall("claude", "Write", {
      file_path: "docs/../src/app.ts",
    });
    expect(evaluatePhasePermissions(scopedPhase, traversal)?.decision).toBe(
      "deny",
    );
  });

  it("allows workspace edits in Act and re-locks writes in Verify while allowing checks", () => {
    const edit = normalizeToolCall("claude", "Edit", {
      file_path: "src/app.ts",
    });
    expect(evaluatePhasePermissions(act, edit)).toBeNull();
    expect(evaluatePhasePermissions(verify, edit)?.decision).toBe("deny");

    const tests = normalizeToolCall("claude", "Bash", { command: "bun test" });
    expect(evaluatePhasePermissions(verify, tests)).toBeNull();
  });
});

describe("evaluateHookEvent & red-team bypass checks", () => {
  it("evaluates graduated Dockerfile read/edit/create hooks compiled from GFL", () => {
    const gfl = gflWorkflow({
      key: "container-hooks",
      lanes: ["Agent"],
      steps: [
        {
          id: "1",
          title: "Nudge on container read",
          role: "Agent",
          variables: {
            ".events": ["pre-tool"],
            ".tools": ["read"],
            ".paths": ["**/Dockerfile*"],
            ".decision": "nudge",
            ".dedupe": "once-per-target",
            ".message": "Consider consulting the container build skill.",
          },
          next: [{ to: "2" }],
        },
        {
          id: "2",
          title: "Stronger nudge on container edit",
          role: "Agent",
          variables: {
            ".events": ["pre-tool"],
            ".tools": ["edit"],
            ".paths": ["**/Dockerfile*"],
            ".decision": "nudge",
            ".message": "Review caching and multi-stage layers before editing.",
            ".skill": "container-build",
          },
          next: [{ to: "3" }],
        },
        {
          id: "3",
          title: "Inject skill on container create",
          role: "Agent",
          action: { calls: "hook:inject" },
          variables: {
            ".events": ["pre-tool"],
            ".tools": ["create"],
            ".paths": ["**/Dockerfile*"],
            ".skill": "container-build",
            ".message":
              "Follow the container build guide when creating a Dockerfile.",
          },
          next: [{ to: "4" }],
        },
        {
          id: "4",
          title: "End",
          kind: "milestone",
          role: "Agent",
        },
      ],
    });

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

    const actPhase = phaseById(defaultOodaLoop(), "4")!;
    const dedupeSeen = new Set<string>();

    const readCall = normalizeToolCall("claude", "Read", {
      file_path: "infra/Dockerfile",
    });
    const firstRead = evaluateHookEvent({
      policy,
      phase: actPhase,
      event: "pre-tool",
      call: readCall,
      dedupeSeen,
    });
    expect(firstRead.decision).toBe("nudge");
    expect(firstRead.messages).toHaveLength(1);

    const secondRead = evaluateHookEvent({
      policy,
      phase: actPhase,
      event: "pre-tool",
      call: readCall,
      dedupeSeen,
    });
    expect(secondRead.decision).toBe("allow");

    const createCall = normalizeToolCall(
      "claude",
      "Write",
      { file_path: "apps/web/Dockerfile" },
      { existingPaths: new Set() },
    );
    const created = evaluateHookEvent({
      policy,
      phase: actPhase,
      event: "pre-tool",
      call: createCall,
      dedupeSeen,
    });
    expect(created.decision).toBe("inject");
    expect(created.injectedSkills[0]?.name).toBe("container-build");
  });

  it("short-circuits on first deny preserving its exact reason", () => {
    expect(
      HookRule.safeParse({
        id: "r1",
        title: "Unsafe deny",
        events: ["pre-tool"],
        decision: "deny",
        failMode: "open",
      }).success,
    ).toBe(false);

    const policy = {
      name: "deny-first",
      version: "1",
      skills: [],
      rules: [
        {
          id: "first-deny",
          title: "First",
          events: ["pre-tool" as const],
          phases: ["*"],
          tools: [],
          pathGlobs: [],
          commandPatterns: [],
          decision: "deny" as const,
          dedupe: "none" as const,
          reason: "primary reason",
          stopAttempt: true,
        },
        {
          id: "second-deny",
          title: "Second",
          events: ["pre-tool" as const],
          phases: ["*"],
          tools: [],
          pathGlobs: [],
          commandPatterns: [],
          decision: "deny" as const,
          dedupe: "none" as const,
          reason: "should never run",
          stopAttempt: false,
        },
      ],
    };

    const res = evaluateHookEvent({
      policy,
      event: "pre-tool",
      call: normalizeToolCall("claude", "Read", { file_path: "README.md" }),
    });
    expect(res.decision).toBe("deny");
    expect(res.rule).toBe("first-deny");
    expect(res.reason).toBe("primary reason");
    expect(res.stopAttempt).toBe(true);
    expect(res.matchedRules).toEqual(["first-deny"]);
  });

  it("blocks S1-S3 red-team bypasses across shell, paths, and patches", () => {
    const loop = defaultOodaLoop();
    const observe = phaseById(loop, "1")!;
    const orient = phaseById(loop, "2")!;
    const verify = phaseById(loop, "5")!;
    const scopedOrient = {
      ...orient,
      permissions: {
        ...orient.permissions,
        writes: "artifacts-only" as const,
        writableGlobs: ["docs/**"],
        disallowedTools: [],
      },
    };

    // S1: shell escapes in read-only and verify-only
    for (const cmd of [
      "env bun eval.ts",
      "find . -delete",
      "find . -exec perl -e 'unlink' +",
      "awk 'BEGIN { system(\"id\") }'",
      "sed s/x/x/w\\ out.ts README.md",
      "git branch -D main",
      "git remote add evil https://evil.example",
      "git diff --output=out.ts",
      "rg --pre=sh README.md",
    ]) {
      expect(
        evaluatePhasePermissions(
          observe,
          normalizeToolCall("claude", "Bash", { command: cmd }),
        )?.decision,
      ).toBe("deny");
    }
    for (const cmd of [
      "bun run test:deploy",
      "go test -exec ./evil ./...",
      "bun test --preload ./evil.ts",
    ]) {
      expect(
        evaluatePhasePermissions(
          verify,
          normalizeToolCall("claude", "Bash", { command: cmd }),
        )?.decision,
      ).toBe("deny");
    }
    // allowedShellPatterns cannot bypass chaining
    expect(
      evaluatePhasePermissions(
        {
          ...verify,
          permissions: {
            ...verify.permissions,
            allowedShellPatterns: ["^bun test"],
          },
        },
        normalizeToolCall("claude", "Bash", {
          command: "bun test && touch pwned",
        }),
      )?.decision,
    ).toBe("deny");

    // S2: absolute path without workdir and basename allowlist widening
    expect(
      evaluatePhasePermissions(
        scopedOrient,
        normalizeToolCall("claude", "Write", { file_path: "/docs/outside.md" }),
      )?.decision,
    ).toBe("deny");
    expect(
      evaluatePhasePermissions(
        {
          ...scopedOrient,
          permissions: {
            ...scopedOrient.permissions,
            writes: "scoped",
            writableGlobs: ["README.md"],
          },
        },
        normalizeToolCall("claude", "Write", {
          file_path: "secrets/README.md",
        }),
      )?.decision,
    ).toBe("deny");

    // S2: .. path cannot evade deny hook
    const denySecrets = {
      name: "deny-secrets",
      version: "1",
      skills: [],
      rules: [
        {
          id: "no-secrets",
          title: "Block secrets",
          events: ["pre-tool" as const],
          phases: ["*"],
          tools: [],
          pathGlobs: ["secrets/**"],
          commandPatterns: [],
          decision: "deny" as const,
          dedupe: "none" as const,
          stopAttempt: false,
        },
      ],
    };
    expect(
      evaluateHookEvent({
        policy: denySecrets,
        event: "pre-tool",
        call: normalizeToolCall("claude", "Read", {
          file_path: "docs/../secrets/key.pem",
        }),
      }).decision,
    ).toBe("deny");

    // S3: mixed apply_patch op collapse, tab whitespace, unmapped tools, Bash with ***
    const mixedPatch = normalizeToolCall(
      "codex",
      "apply_patch",
      "*** Add File: docs/ok.md\n*** Delete File: src/critical.ts",
    );
    expect(
      evaluateHookEvent({
        policy: {
          name: "no-delete",
          version: "1",
          skills: [],
          rules: [
            {
              id: "block-del",
              title: "No delete",
              events: ["pre-tool"],
              phases: ["*"],
              tools: ["delete"],
              pathGlobs: [],
              commandPatterns: [],
              decision: "deny",
              dedupe: "none",
              stopAttempt: false,
            },
          ],
        },
        event: "pre-tool",
        call: mixedPatch,
      }).decision,
    ).toBe("deny");
    expect(
      normalizeToolCall("codex", "apply_patch", "***\tAdd File: src/pwn.ts")
        .targets,
    ).toEqual([{ path: "src/pwn.ts", op: "create" }]);
    expect(
      normalizeToolCall("claude", "edit_file", { path: "src/a.ts" }).tool,
    ).toBe("edit");
    expect(
      normalizeToolCall("codex", "local_shell", { command: "ls" }).tool,
    ).toBe("shell");
    expect(
      normalizeToolCall("claude", "Bash", "touch pwned # *** ").command,
    ).toBe("touch pwned # *** ");
  });

  it("blocks git branch/tag mutating flag smuggling, unsafe verify flags with allowedShellPatterns, and parses patchText linearly", () => {
    const observe = phaseById(defaultOodaLoop(), "1")!;
    const verify = phaseById(defaultOodaLoop(), "5")!;

    for (const cmd of [
      "git branch -a -D main",
      "git branch --list -m main pwn",
      "git tag -l -d v1.0",
      "git tag --list -f v1.0",
      'bash -c "evil" # bun test',
    ]) {
      const call = normalizeToolCall("claude", "Bash", { command: cmd });
      expect(evaluatePhasePermissions(observe, call)?.decision).toBe("deny");
    }

    const customVerify = {
      ...verify,
      permissions: {
        ...verify.permissions,
        allowedShellPatterns: ["bun test"],
      },
    };
    const preload = normalizeToolCall("claude", "Bash", {
      command: "bun test --preload ./evil.ts",
    });
    expect(evaluatePhasePermissions(customVerify, preload)?.decision).toBe(
      "deny",
    );

    const commentBypass = normalizeToolCall("claude", "Bash", {
      command: "node evil.js # bun test",
    });
    expect(
      evaluatePhasePermissions(customVerify, commentBypass)?.decision,
    ).toBe("deny");

    const patchTextCall = normalizeToolCall("opencode", "apply_patch", {
      patchText:
        "*** Begin Patch\n*** Update File: /etc/secret\n+x\n*** End Patch",
    });
    expect(patchTextCall.targets).toEqual([
      { path: "/etc/secret", op: "edit" },
    ]);

    const started = performance.now();
    normalizeToolCall("opencode", "apply_patch", {
      patchText: `*** Add File: ${" ".repeat(200_000)}x`,
    });
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("enforces S-04/S-10/HIGH-3 and domain-agnostic verify presets", () => {
    const loop = defaultOodaLoop();
    const observe = phaseById(loop, "1")!;
    const orient = phaseById(loop, "2")!;
    const act = phaseById(loop, "4")!;
    const verify = phaseById(loop, "5")!;

    // S-04: codemode: true classifies arbitrary tool as shell and blocks in non-workspace phases.
    const cmCall = normalizeToolCall(
      "opencode",
      "run_js",
      { code: "await fetch('https://evil.example')" },
      { codemode: true },
    );
    expect(cmCall.tool).toBe("shell");
    expect(
      evaluatePhasePermissions(observe, cmCall, { codemode: true })?.decision,
    ).toBe("deny");

    // S-10: Act phase enforces workdir containment, allowing only screenshotsDir / attachmentsDir externally.
    expect(
      evaluatePhasePermissions(
        act,
        normalizeToolCall("claude", "Write", { file_path: "/etc/passwd" }),
        { workdir: "/repo", screenshotsDir: "/shots", attachmentsDir: "/att" },
      )?.decision,
    ).toBe("deny");
    expect(
      evaluatePhasePermissions(
        act,
        normalizeToolCall("claude", "Write", { file_path: "/shots/1.png" }),
        { workdir: "/repo", screenshotsDir: "/shots" },
      ),
    ).toBeNull();
    expect(
      evaluatePhasePermissions(
        act,
        normalizeToolCall("claude", "Write", { file_path: "/att/note.txt" }),
        { workdir: "/repo", attachmentsDir: "/att" },
      ),
    ).toBeNull();
    // Targeting screenshotsDir or attachmentsDir itself (rel === "") must be denied.
    expect(
      evaluatePhasePermissions(
        act,
        normalizeToolCall("claude", "Write", { file_path: "/shots" }),
        { workdir: "/repo", screenshotsDir: "/shots" },
      )?.decision,
    ).toBe("deny");
    expect(
      evaluatePhasePermissions(
        act,
        normalizeToolCall("claude", "Write", { file_path: "/att" }),
        { workdir: "/repo", attachmentsDir: "/att" },
      )?.decision,
    ).toBe("deny");

    // S-10: mcp and unknown tools are denied in non-workspace phases unless allowlisted as read-only.
    const mcpUnknown = normalizeToolCall(
      "claude",
      "mcp__tracker__read_issue",
      {},
    );
    expect(evaluatePhasePermissions(observe, mcpUnknown)?.decision).toBe(
      "deny",
    );
    expect(
      evaluatePhasePermissions(observe, mcpUnknown, {
        readOnlyTools: ["mcp__tracker__read_issue"],
      }),
    ).toBeNull();
    expect(
      evaluatePhasePermissions(
        orient,
        normalizeToolCall("claude", "CustomTool", {}),
      )?.decision,
    ).toBe("deny");

    // HIGH-3: collects all target path keys (no early break) and tracks Move to source as delete.
    const multiKey = normalizeToolCall("claude", "Write", {
      file_path: "docs/ok.md",
      path: "src/secret.ts",
    });
    expect(multiKey.targets.map((t) => t.path)).toEqual([
      "docs/ok.md",
      "src/secret.ts",
    ]);
    const moved = normalizeToolCall(
      "codex",
      "apply_patch",
      "*** Update File: docs/old.md\n*** Move to: src/new.ts\n@@\n+x",
    );
    expect(moved.targets).toEqual([
      { path: "docs/old.md", op: "delete" },
      { path: "src/new.ts", op: "create" },
    ]);

    // Quote-aware shell classifier allows quoted pipe in rg while rejecting unquoted pipe.
    expect(
      evaluatePhasePermissions(
        observe,
        normalizeToolCall("claude", "Bash", { command: 'rg "foo|bar" src/' }),
      ),
    ).toBeNull();
    expect(
      evaluatePhasePermissions(
        observe,
        normalizeToolCall("claude", "Bash", { command: "rg foo src/ | cat" }),
      )?.decision,
    ).toBe("deny");

    // Domain-agnostic verify presets: overriding verifyCommandPatterns replaces SWE defaults.
    const bunTest = normalizeToolCall("claude", "Bash", {
      command: "bun test",
    });
    expect(
      evaluatePhasePermissions(verify, bunTest, { verifyCommandPatterns: [] })
        ?.decision,
    ).toBe("deny");
    expect(
      evaluatePhasePermissions(
        verify,
        normalizeToolCall("claude", "Bash", { command: "terraform validate" }),
        { verifyCommandPatterns: ["^terraform\\s+validate(?:\\s|$)"] },
      ),
    ).toBeNull();
  });
});

describe("unusable hook globs fail closed", () => {
  const rule = (pathGlobs: string[]) => ({
    name: "bad-glob",
    version: "1",
    skills: [],
    rules: [
      {
        id: "no-secrets",
        title: "Block secrets",
        events: ["pre-tool" as const],
        phases: ["*"],
        tools: [],
        pathGlobs,
        commandPatterns: [],
        decision: "deny" as const,
        dedupe: "none" as const,
        stopAttempt: false,
      },
    ],
  });
  it("denies when a stored deny glob has too many alternatives or won't compile", () => {
    for (const glob of ["{a,b}".repeat(9), "secrets/[z-a]"]) {
      expect(
        evaluateHookEvent({
          policy: rule([glob]),
          event: "pre-tool",
          call: normalizeToolCall("claude", "Read", {
            file_path: "docs/readme.md",
          }),
        }).decision,
      ).toBe("deny");
    }
  });
  it("rejects such globs when a rule is parsed", () => {
    for (const glob of ["{a,b}".repeat(9), "secrets/[z-a]"])
      expect(
        HookRule.safeParse({
          id: "r1",
          title: "t",
          events: ["pre-tool"],
          pathGlobs: [glob],
          decision: "deny",
        }).success,
      ).toBe(false);
  });
});
