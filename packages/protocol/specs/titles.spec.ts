import { describe, expect, it } from "bun:test";
import { isCutTitle, prTitle } from "../src/titles";

describe("PR titles", () => {
  it("treats a title that trails off as cut short", () => {
    expect(isCutTitle("feat(sdk): @…")).toBe(true);
    expect(isCutTitle("fix: keep the sidebar...")).toBe(true);
    expect(isCutTitle("feat(sdk): @")).toBe(true);
    expect(isCutTitle("chore:")).toBe(true);
  });

  it("keeps whole titles, scoped or not", () => {
    expect(isCutTitle("feat(sdk): @acme/sdk from site-kit")).toBe(false);
    expect(isCutTitle("fix!: drop the old route")).toBe(false);
    expect(isCutTitle("Add a CONTRIBUTING guide")).toBe(false);
  });

  it("falls back to the task's title", () => {
    expect(prTitle("feat(sdk): @…", "feat(sdk): @acme/sdk")).toBe(
      "feat(sdk): @acme/sdk",
    );
    expect(prTitle(undefined, "task")).toBe("task");
    expect(prTitle("fix: a real title", "task")).toBe("fix: a real title");
  });
});
