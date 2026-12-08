import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { BoardSettings } from "../src/boards";
import { resolveWorkflow } from "../src/workflow-delivery";
import { OrgWorkflows, RunReport } from "../src/workflows";

const example = (name: string) =>
  JSON.parse(
    readFileSync(
      join(__dirname, "../../../docs/examples/workflows", name),
      "utf8",
    ),
  );

describe("the published workflow examples", () => {
  it("parse, and the board example resolves against the registry example", () => {
    const org = OrgWorkflows.parse(example("registry.json"));
    const board = BoardSettings.parse(example("design-brief-board.json"));
    const r = resolveWorkflow({ org, board, column: "Review" });
    if ("refused" in r) throw new Error(r.refused);
    expect(r.workflow).toMatchObject({ name: "design-brief", version: "2" });
    expect(r.step).toBe("2");
    expect(RunReport.parse(example("provider-run-report.json")).step).toBe("2");
    // The workflow's holders say who holds the role; outcome labels come from the object.
    expect(r.workflow.lanes.find((l) => l.role === "reviewer")?.people).toEqual(
      ["alice"],
    );
    expect(
      r.workflow.steps.find((s) => s.id === "2")?.next.map((e) => e.label),
    ).toEqual(["yes", "revise"]);
    expect(r.workflow.expected).toEqual({
      kind: "artifact",
      artifact: "design-brief",
      format: "markdown",
    });
    expect(r.workflow.engine).toEqual({
      kind: "provider",
      provider: "acme",
      workflow: "design-brief",
      inputs: { audience: "operations" },
    });
  });
});
