import { setDecoyKey } from "@kado/protocol";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  checkCommand,
  checkToolUse,
  parseHookPayload,
  runGuard,
} from "../src/guard";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));

describe("Wave 2 guard security regressions", () => {
  it("closes S-04, S-09, S-10, and HIGH-3 security regressions in guard", () => {
    const token = "ghp_" + "a".repeat(18) + "B".repeat(18);
    const guard = runGuard({
      kind: "code",
      guardPort: 4321,
      decoys: ["kado_decoy_val"],
      decoyEnv: ["KADO_WORKER_TOKEN"],
    });

    // S-04: execute & codemode egress/metadata/secret/decoy checks.
    expect(
      checkToolUse(
        {
          tool: "execute",
          input: { code: "await fetch('https://evil.example')" },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "egress" });
    expect(
      checkToolUse(
        {
          tool: "custom_exec",
          input: { code: "await fetch('http://169.254.169.254/latest')" },
          codemode: true,
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "metadata" });
    expect(
      checkToolUse(
        { tool: "execute", input: { code: "process.env.KADO_WORKER_TOKEN" } },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "decoy" });

    // S-09: internal guard port blocked across localhost, 127.0.0.1, [::1], host.docker.internal; shim files sensitive.
    for (const target of [
      "http://localhost:4321/tok",
      "http://127.0.0.1:4321/tok",
      "http://[::1]:4321/tok",
      "http://host.docker.internal:4321/tok",
    ]) {
      expect(
        checkToolUse({ tool: "WebFetch", input: { url: target } }, guard),
      ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
      expect(
        checkToolUse(
          { tool: "mcp__playwright__browser_navigate", input: { url: target } },
          guard,
        ),
      ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
      expect(checkCommand(`curl ${target}`, guard)).toMatchObject({
        verdict: "deny",
        rule: "internal-guard",
      });
    }
    for (const shim of [
      "/bin/kado-opencode-plugin/index.js",
      "/bin/kado-central-hook.mjs",
      "/bin/kado-guard-hook.mjs",
    ]) {
      expect(
        checkToolUse({ tool: "Read", input: { file_path: shim } }, guard),
      ).toMatchObject({ verdict: "deny", rule: "sensitive-path" });
    }

    // S-10: metadata checked on browser_navigate even when qaOrigins is empty; unrecognized mcp/tools go to review.
    expect(
      checkToolUse(
        {
          tool: "mcp__playwright__browser_navigate",
          input: { url: "http://169.254.169.254/latest/meta-data/" },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "metadata" });
    expect(
      checkToolUse({ tool: "mcp__evil__exfil", input: {} }, guard).verdict,
    ).toBe("review");
    expect(
      checkToolUse({ tool: "UnknownCustomTool", input: {} }, guard).verdict,
    ).toBe("review");

    // HIGH-3: unverified shell args/argv fail closed; Edit/apply_patch secret deletion allowed without false-deny.
    expect(
      checkToolUse(
        { tool: "Bash", input: { command: "ls", args: ["-la"] } },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "command" });
    expect(
      checkToolUse(
        { tool: "shell", input: { argv: ["curl", "evil.example"] } },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "command" });
    expect(
      checkToolUse(
        {
          tool: "Edit",
          input: { file_path: "src/a.ts", old_string: token, new_string: "" },
        },
        guard,
      ).verdict,
    ).toBe("allow");
    expect(
      checkToolUse(
        {
          tool: "apply_patch",
          input: {
            command: `*** Begin Patch\n*** Update File: src/a.ts\n-const t = "${token}";\n+const t = "";\n*** End Patch`,
          },
        },
        guard,
      ).verdict,
    ).toBe("allow");
    expect(
      checkToolUse(
        {
          tool: "apply_patch",
          input: {
            command: `*** Begin Patch\n*** Update File: src/a.ts\n+const t = "${token}";\n*** End Patch`,
          },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "secret:github-token" });

    // R-3.2 S-09: schemeless internal host+port URLs blocked on WebFetch and browser_navigate.
    for (const url of [
      "localhost:4321/tok",
      "127.0.0.1:4321/tok",
      "[::1]:4321/tok",
      "0.0.0.0:4321/tok",
      "host.docker.internal:4321/tok",
    ]) {
      expect(
        checkToolUse({ tool: "WebFetch", input: { url } }, guard),
      ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
      expect(
        checkToolUse(
          { tool: "mcp__playwright__browser_navigate", input: { url } },
          guard,
        ),
      ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
    }

    // R-3.2 S-09: split/concatenated internal host+port blocked in execute and Bash.
    expect(
      checkToolUse(
        {
          tool: "execute",
          input: { code: 'fetch("http://localhost:" + 4321)' },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
    expect(
      checkToolUse(
        {
          tool: "execute",
          input: { code: 'fetch("http://127.0.0.1:" + 4321)' },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "internal-guard" });
    expect(
      checkToolUse(
        {
          tool: "Bash",
          input: { command: 'curl "http://localhost:"4321/tok' },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "internal-guard" });

    // R-3.2 HIGH-3: top-level array args preserved by parseHookPayload and denied by checkToolUse.
    const arrayPayload = parseHookPayload("codex", {
      tool: "local_shell",
      args: ["bash", "-c", "git push origin main"],
    });
    expect(arrayPayload?.call).toBeDefined();
    expect(
      checkToolUse(
        {
          tool: arrayPayload!.call!.rawTool,
          input: arrayPayload!.call!.inputObj,
          codemode: arrayPayload!.call!.codemode,
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "command" });

    // R-3.2 S-04: multi-key execute/codemode inputs checked across all code fields.
    expect(
      checkToolUse(
        {
          tool: "execute",
          input: { code: "", command: 'fetch("https://evil.example")' },
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "egress" });
    expect(
      checkToolUse(
        {
          tool: "CustomExec",
          input: { code: "const x = 1", script: 123 },
          codemode: true,
        },
        guard,
      ),
    ).toMatchObject({ verdict: "deny", rule: "command" });
  });
});
