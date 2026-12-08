import { GateSettings, RepositorySettings } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { gateGuidance } from "../src/github/integration";
import { notesOf } from "../src/memory";

describe("a repository's gate", () => {
  it("is optional and rejects unknown needs", () => {
    expect(RepositorySettings.parse({}).gate).toBeUndefined();
    expect(
      RepositorySettings.parse({
        gate: {
          needs: ["dynamodb-local", "synth"],
          required: ["bun run build:all"],
        },
      }).gate,
    ).toEqual({
      needs: ["dynamodb-local", "synth"],
      required: ["bun run build:all"],
    });
    expect(GateSettings.safeParse({ needs: ["gpu"] }).success).toBe(false);
  });

  it("tells the run to report checks it couldn't run", () => {
    const text = gateGuidance(undefined);
    expect(text).toContain("Not run:");
    expect(text).not.toContain("gate needs");
  });

  it("names what the gate needs and the required checks", () => {
    const text = gateGuidance({
      needs: ["dynamodb-local", "browser"],
      required: ["bun run build:all"],
    });
    expect(text).toContain("DynamoDB Local");
    expect(text).toContain("browser");
    expect(text).toContain("`bun run build:all`");
  });

  it("reads Not run lines from a summary and keeps them visible", () => {
    const { notRun, summary } = notesOf(
      "Done.\n\nNot run: coordinator specs - no DynamoDB Local\n- Not run: e2e - no browser\n",
    );
    expect(notRun).toEqual([
      "coordinator specs - no DynamoDB Local",
      "e2e - no browser",
    ]);
    expect(summary).toContain("Not run: coordinator specs");
    expect(notesOf("All passed.").notRun).toEqual([]);
  });

  it("reads Not run lines that follow a PR description", () => {
    const { notRun, description } = notesOf(
      "Done.\n\nPR description:\nBody text.\nNot run: e2e - no browser\nPR title: fix: x",
    );
    expect(notRun).toEqual(["e2e - no browser"]);
    expect(description).toBe("Body text.");
  });

  it("holds only on a Not run line with a colon and a real check", () => {
    for (const text of [
      "Not running the e2e suite here was fine.",
      "not run anything else",
      "Not run: none",
      "Not run: None.",
      "Not run: None, everything ran",
    ]) {
      expect(notesOf(text).notRun).toEqual([]);
    }
    expect(notesOf("**Not run:** e2e").notRun).toEqual(["e2e"]);
    expect(notesOf("Not Run: e2e").notRun).toEqual(["e2e"]);
    expect(notesOf("Not run: no browser").notRun).toEqual(["no browser"]);
  });
});
