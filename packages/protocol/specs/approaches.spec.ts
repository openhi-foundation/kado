import { describe, expect, it } from "bun:test";
import { approachFor, approachNamedBy, OrgConfig } from "../src";

const goalCard = "Goal\nReplace the helper.\n\nAcceptance\n- Specs pass.";

describe("development approaches", () => {
  it("opts a card in to goal-driven by its Goal or Acceptance lines, by default", () => {
    expect(approachFor(goalCard)?.name).toBe("goal-driven");
    expect(approachFor("Fix the goal posts.")).toBeUndefined();
  });

  it("lets the organization pick none", () => {
    expect(approachFor(goalCard, "none")).toBeUndefined();
  });

  it("lets a card name an approach over the organization's default", () => {
    expect(approachFor("Approach: goal-driven\nTidy up.", "none")?.name).toBe(
      "goal-driven",
    );
    expect(approachFor(`Approach: none\n${goalCard}`)).toBeUndefined();
    expect(approachNamedBy("- **Approach:** Goal-Driven")).toBe("goal-driven");
  });

  it("treats an unknown approach on a card like none named", () => {
    expect(approachFor(`Approach: nope\n${goalCard}`)?.name).toBe(
      "goal-driven",
    );
    expect(approachFor("Approach: nope\nTidy up.")).toBeUndefined();
  });

  it("validates the organization's setting", () => {
    const parse = (approach: string) =>
      OrgConfig.safeParse({ settings: { approach } }).success;
    expect(parse("goal-driven")).toBe(true);
    expect(parse("none")).toBe(true);
    expect(parse("waterfall")).toBe(false);
  });
});

describe("goal line formats", () => {
  for (const line of [
    "**Goal**: ship it",
    "**Goal:** ship it",
    "## Goal: ship it",
    "## Acceptance criteria",
    "- Goal: ship it",
    "Goal",
  ]) {
    it(`opts in on ${line}`, () => {
      expect(approachFor(`${line}\nmore`)?.name).toBe("goal-driven");
    });
  }
  it("ignores prose that starts with the word", () => {
    expect(approachFor("Acceptance tests are slow")).toBeUndefined();
  });
});
