import {
  defaultOodaLoop,
  defaultOodaLoopGfl,
  gflWorkflow,
  RepositorySettings,
} from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import {
  mergeRepositorySettings,
  parseRepositoryFile,
} from "../src/board-file";
import { checkWorkflowText, compileWorkflowText } from "../src/workflow-check";

const HOOK_GFL = gflWorkflow({
  key: "docker-hooks",
  lanes: ["Agent"],
  result: { kind: "artifact", artifact: "hook-policy", format: "json" },
  engine: { kind: "kado" },
  steps: [
    {
      id: "1",
      title: "Inject docker skill on create",
      role: "Agent",
      action: { calls: "hook:inject" },
      variables: {
        ".events": ["pre-tool"],
        ".phases": ["act"],
        ".tools": ["create"],
        ".paths": ["**/Dockerfile*"],
        ".skill": "docker-opt",
      },
      next: [{ to: "2" }],
    },
    { id: "2", title: "Done", kind: "milestone", role: "Agent" },
  ],
});

const RAW_HOOK_GFL = `diagram [blueprint] :raw-docker-hooks "Raw Docker Hooks":
  swimlanes:
    - "Agent"
  outputs: {
    .hook-policy: :json
  }
  model:
    1. [task] "Nudge on Dockerfile read" @agent --> 2:
      action:
        calls: "hook:nudge"
      variables: {
        .events: :pre-tool
        .tools: :read
        .paths: "**/Dockerfile*"
        .skill: :docker-opt
      }
    2. [milestone] "Done" @agent
`;

describe("checkWorkflowText", () => {
  it("validates the built-in OODA loop GFL offline", () => {
    const result = checkWorkflowText(
      JSON.stringify(defaultOodaLoopGfl()),
      "loop",
      "ooda.json",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe("ooda-loop");
      expect(result.loop?.phases).toHaveLength(7);
      expect(result.summary).toContain("7 phases");
    }
  });

  it("validates a GFL hook policy file offline (JSON and raw GFL text)", () => {
    const result = checkWorkflowText(
      JSON.stringify(HOOK_GFL),
      "hooks",
      "hooks.json",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.hooks?.rules).toHaveLength(1);
      expect(result.hooks?.rules[0]?.skill).toBe("docker-opt");
    }

    const rawResult = checkWorkflowText(RAW_HOOK_GFL, "hooks", "hooks.gfl");
    expect(rawResult.ok).toBe(true);
    if (rawResult.ok) {
      expect(rawResult.hooks?.rules).toHaveLength(1);
      expect(rawResult.hooks?.rules[0]?.decision).toBe("nudge");
    }
  });

  it("validates a delivery workflow offline", () => {
    const delivery = gflWorkflow({
      key: "simple-delivery",
      lanes: ["Engineer"],
      result: { kind: "code" },
      engine: { kind: "kado" },
      steps: [
        {
          id: "1",
          title: "Implement change",
          role: "Engineer",
          next: [{ to: "2" }],
        },
        { id: "2", title: "Done", kind: "milestone", role: "Engineer" },
      ],
    });
    const result = checkWorkflowText(
      JSON.stringify(delivery),
      "delivery",
      "delivery.json",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe("simple-delivery");
      expect(result.summary).toContain("2 steps");
    }
  });

  it("validates a raw GFL agent loop offline", () => {
    const rawLoop = `diagram [blueprint] :mini-loop "Mini Loop":
  swimlanes:
    - "Agent"
  outputs: {
    .loop-spec: :json
  }
  variables: {
    .max-cycles: 2
  }
  model:
    1. [task] "Observe" @agent --> 2:
      variables: {
        .phase: :observe
        .writes: :deny
        .shell: :read-only
      }
    2. [milestone] "Done" @agent
`;
    const result = checkWorkflowText(rawLoop, "loop", "mini-loop.gfl");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe("mini-loop");
      expect(result.loop?.phases).toHaveLength(2);
      expect(result.loop?.maxCycles).toBe(2);
    }
  });

  it("fails closed with diagnostic message on malformed input", () => {
    const badJson = checkWorkflowText("{not valid json", "loop", "bad.json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.error.length).toBeGreaterThan(0);
    }

    const gflInJsonFile = checkWorkflowText(
      RAW_HOOK_GFL,
      "hooks",
      "policy.JSON",
    );
    expect(gflInJsonFile.ok).toBe(false);

    const invalidEnvelope = checkWorkflowText(
      JSON.stringify({ key: "missing-model" }),
      "loop",
      "empty.json",
    );
    expect(invalidEnvelope.ok).toBe(false);
  });
});

describe("compileWorkflowText and parseRepositoryFile", () => {
  it("compiles loop and hooks via compileWorkflowText and throws on invalid input", () => {
    const loop = compileWorkflowText(
      JSON.stringify(defaultOodaLoopGfl()),
      "loop",
      "ooda.json",
    );
    expect(loop.name).toBe("ooda-loop");

    const hooks = compileWorkflowText(RAW_HOOK_GFL, "hooks", "hooks.gfl");
    expect(hooks.name).toBe("raw-docker-hooks");

    expect(() => compileWorkflowText("{bad", "loop", "broken.json")).toThrow(
      "invalid agent loop (broken.json)",
    );
  });

  it("compiles raw GFL agentLoop and hookWorkflows in parseRepositoryFile frontmatter", () => {
    const rawLoop = [
      'diagram [blueprint] :repo-loop "Repo Loop":',
      "  swimlanes:",
      '    - "Agent"',
      "  model:",
      '    1. [task] "Observe" @agent --> 2:',
      "      variables: {",
      "        .phase: :observe",
      "        .writes: :deny",
      "        .shell: :read-only",
      "      }",
      '    2. [milestone] "Done" @agent',
    ].join("\n");

    const repoFile = [
      "---",
      "base: main",
      "agentLoop: |",
      ...rawLoop.split("\n").map((line) => `  ${line}`),
      "hookWorkflows:",
      "  - |",
      ...RAW_HOOK_GFL.trimEnd()
        .split("\n")
        .map((line) => `    ${line}`),
      "---",
      "Follow repository rules.",
    ].join("\n");

    const parsed = parseRepositoryFile(repoFile);
    expect(parsed.agentLoop?.name).toBe("repo-loop");
    expect(parsed.agentLoop?.phases).toHaveLength(2);
    expect(parsed.hookWorkflows).toHaveLength(1);
    expect(parsed.hookWorkflows?.[0]?.name).toBe("raw-docker-hooks");
    expect(parsed.notes).toBe("Follow repository rules.");
  });

  it("rejects invalid raw GFL or non-object YAML frontmatter in parseRepositoryFile", () => {
    const invalidRepoFile = [
      "---",
      "agentLoop: |",
      "  not valid gfl syntax",
      "---",
      "Notes.",
    ].join("\n");

    expect(() => parseRepositoryFile(invalidRepoFile)).toThrow(
      "invalid agent loop",
    );
    expect(() => parseRepositoryFile("---\n- not\n- an-object\n---\n")).toThrow(
      "frontmatter is not valid",
    );
    expect(() => parseRepositoryFile("---\njust-a-string\n---\n")).toThrow(
      "frontmatter is not valid",
    );
  });

  it("merges repository settings immutably and supports clearing workflows", () => {
    const loop = defaultOodaLoop();
    const hooks = compileWorkflowText(RAW_HOOK_GFL, "hooks", "hooks.gfl");
    const existing = RepositorySettings.parse({
      base: "main",
      agentLoop: loop,
      hookWorkflows: [hooks],
      notes: "Initial notes.",
    });

    const parsed = parseRepositoryFile("---\nbase: develop\n---\nNew notes.");
    const preserved = mergeRepositorySettings({ existing, parsed });
    expect(preserved.base).toBe("develop");
    expect(preserved.notes).toBe("New notes.");
    expect(preserved.agentLoop?.name).toBe("ooda-loop");
    expect(preserved.hookWorkflows).toHaveLength(1);

    const cleared = mergeRepositorySettings({
      existing,
      clearAgentLoop: true,
      clearHookWorkflows: true,
    });
    expect(cleared.agentLoop).toBeUndefined();
    expect(cleared.hookWorkflows).toBeUndefined();
    expect(existing.agentLoop?.name).toBe("ooda-loop");
    expect(existing.hookWorkflows).toHaveLength(1);

    expect(() =>
      mergeRepositorySettings({
        existing,
        agentLoop: loop,
        clearAgentLoop: true,
      }),
    ).toThrow("not both");
    expect(() =>
      mergeRepositorySettings({
        existing,
        hookWorkflows: [hooks],
        clearHookWorkflows: true,
      }),
    ).toThrow("not both");
  });
});
