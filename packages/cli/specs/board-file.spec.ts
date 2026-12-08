import { describe, expect, it } from "bun:test";
import {
  parseBoardFile,
  parseRepositoryFile,
  splitBoard,
  splitRepository,
} from "../src/board-file";

describe("board file", () => {
  it("reads the frontmatter and keeps the rest as notes", () => {
    const settings = parseBoardFile(
      [
        "---",
        "columns:",
        "  working: 🍺 Drinking",
        "  review: 👀 Review",
        "issues:",
        "  sprint: current",
        "  labels: required",
        "  type: required",
        "---",
        "## Tickets",
        "",
        "Titles say what changes.",
        "",
      ].join("\n"),
    );
    expect(settings).toEqual({
      field: "Status",
      columns: { working: "🍺 Drinking", review: "👀 Review" },
      issues: {
        sprintField: "Sprint",
        sprint: "current",
        labels: "required",
        type: "required",
      },
      rules: "",
      notes: "## Tickets\n\nTitles say what changes.",
    });
  });

  it("refuses a file without frontmatter or with an unknown state", () => {
    expect(() => parseBoardFile("just notes")).toThrow("frontmatter");
    expect(() => parseBoardFile("---\ncolumns:\n  done: Done\n---\n")).toThrow(
      "columns",
    );
    expect(() => parseBoardFile("---\nswimlanes: 3\n---\n")).toThrow(
      "not valid",
    );
  });

  it("splits owner/number and refuses anything else", () => {
    expect(splitBoard("mercuryco/1")).toEqual(["mercuryco", "1"]);
    expect(() => splitBoard("mercuryco")).toThrow();
    expect(() => splitBoard("mercuryco/0")).toThrow();
  });
});

describe("repository file", () => {
  it("reads the base, branch template and notes, with defaults", () => {
    expect(parseRepositoryFile("---\nbase: develop\n---\nUse pnpm.\n")).toEqual(
      {
        base: "develop",
        branch: "{type}/{slug}-{id}",
        notes: "Use pnpm.",
      },
    );
  });

  it("reads checks for each phase, an opt-out, and branch types", () => {
    expect(
      parseRepositoryFile(
        [
          "---",
          "types: { fix: fix, '*': feat }",
          "checks:",
          "  draft: [build]",
          '  ready: ["Studio browser tests"]',
          "---",
        ].join("\n"),
      ),
    ).toMatchObject({
      types: { fix: "fix", "*": "feat" },
      checks: { draft: ["build"], ready: ["Studio browser tests"] },
    });
    expect(parseRepositoryFile("---\nchecks: none\n---\n").checks).toBe("none");
    expect(() =>
      parseRepositoryFile("---\nchecks: { draft: [] }\n---\n"),
    ).toThrow("at least one check");
  });

  it("refuses unknown placeholders and templates that reuse a branch", () => {
    expect(() =>
      parseRepositoryFile('---\nbranch: "{kind}/{id}"\n---\n'),
    ).toThrow("placeholders");
    expect(() =>
      parseRepositoryFile('---\nbranch: "{type}/{slug}"\n---\n'),
    ).toThrow("each attempt");
    expect(splitRepository("acme/app")).toEqual(["acme", "app"]);
  });
});
