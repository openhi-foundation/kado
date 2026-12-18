import { describe, expect, it } from "bun:test";
import { checkKadoAction, DESTRUCTIVE_TOOLS } from "../src/guard/guard";

describe("converse guard for destructive tools", () => {
  const converseRun = {
    kind: "converse" as const,
    repositories: ["acme/app"],
    related: [],
  };

  it("holds destructive tools for explicit approval in converse runs", () => {
    for (const tool of DESTRUCTIVE_TOOLS) {
      const verdict = checkKadoAction({ tool, input: {} }, converseRun);
      expect(verdict.verdict).toBe("hold");
      expect(verdict.rule).toBe("destructive");
    }
  });

  it("keeps ordinary conversation tools allowed", () => {
    expect(
      checkKadoAction(
        {
          tool: "comment",
          input: { body: "Looks good!" },
        },
        converseRun,
      ),
    ).toEqual({ verdict: "allow", rule: "tool" });
    expect(
      checkKadoAction({ tool: "list_issues", input: {} }, converseRun),
    ).toEqual({ verdict: "allow", rule: "tool" });
  });
});
