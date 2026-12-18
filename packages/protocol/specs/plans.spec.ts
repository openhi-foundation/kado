import { describe, expect, it } from "bun:test";
import { mayGenerateImages } from "../src/images";
import {
  APPROVED_PROMPT,
  DESIGN_OPTIONS_INSTRUCTIONS,
  PLAN_INSTRUCTIONS,
  pickedOption,
  planDecision,
  PLAN_MARKER,
  approvesPlan,
  needsPlan,
  planFeedbackPrompt,
  planPending,
} from "../src/plans";
import { questionOf } from "../src/questions";

const card = { labels: ["Security", "size:L"], columns: ["Icebox"] };

describe("needsPlan", () => {
  it("matches by label, column, issue type or size, ignoring case", () => {
    expect(needsPlan([{ labels: ["security"] }], card)).toBe(true);
    expect(needsPlan([{ columns: ["icebox"] }], card)).toBe(true);
    expect(
      needsPlan([{ types: ["Feature"] }], { ...card, type: "feature" }),
    ).toBe(true);
    expect(needsPlan([{ sizes: ["l"] }], card)).toBe(true);
  });

  it("doesn't match cards the rules don't name", () => {
    expect(needsPlan([], card)).toBe(false);
    expect(needsPlan([undefined, { labels: ["infra"] }], card)).toBe(false);
    expect(needsPlan([{ types: ["Bug"] }], card)).toBe(false);
    expect(needsPlan([{ sizes: ["S"] }], card)).toBe(false);
  });
});

describe("plans for approval", () => {
  it("takes a multi-paragraph plan as the question to wait on", () => {
    const text =
      "Looked around.\n\nPlan for approval:\n\n## Changes\nEdit a.ts\n\n## Risks\nNone";
    expect(questionOf(text)).toBe("## Changes\nEdit a.ts\n\n## Risks\nNone");
  });

  it("reads approvals, and everything else as feedback", () => {
    for (const yes of [
      "approved",
      "Approved.",
      "  LGTM!",
      "go ahead",
      "ship it!",
      "yes, approved",
    ]) {
      expect(approvesPlan(yes)).toBe(true);
    }
    for (const notYes of [
      "Approved?",
      "LGTM?",
      "go ahead?",
      "ship it?",
      "approved, but use a queue",
      "also cover the retry path",
      "not approved",
    ]) {
      expect(approvesPlan(notYes)).toBe(false);
    }
    expect(APPROVED_PROMPT).toContain("approved");
    expect(planFeedbackPrompt("use a queue")).toContain("use a queue");
  });

  it("is pending until approved", () => {
    const instructions = `Do it.\n\n${PLAN_MARKER}\n...`;
    expect(planPending({ instructions })).toBe(true);
    expect(planPending({ instructions, planApproved: true })).toBe(false);
    expect(planPending({ instructions: "Do it." })).toBe(false);
  });
});

describe("design options", () => {
  const designer = {
    instructions: ["task", DESIGN_OPTIONS_INSTRUCTIONS].join("\n"),
  };

  it("waits on the plan approval gate", () => {
    expect(planPending(designer)).toBe(true);
    expect(planPending({ ...designer, planApproved: true })).toBe(false);
  });

  it("takes a named option as the pick", () => {
    for (const reply of [
      "Option B",
      "option 2",
      "B",
      "let's go with option b",
    ]) {
      const decision = planDecision(designer, reply);
      expect(decision.approved).toBe(true);
      if (decision.approved) expect(decision.told).toContain("option B");
    }
    const approved = planDecision(designer, "approved");
    expect(approved.approved).toBe(true);
    if (approved.approved) expect(approved.told).toContain("Build Option A");
  });

  it("takes a pick only for complete affirmative replies", () => {
    for (const reply of [
      "not option A, too busy",
      "option A or B?",
      "Option A and option B",
      "I don't like option A",
      "A lot of white space",
      "A or B",
      "Option A is too busy",
      "option A looks off",
      "Option B? not sure",
      "Option B?",
      "Option B is unacceptable",
      "Option B fails accessibility",
      "Option A,",
      "Option A, please revise",
      "option A, it's cleaner",
      "option a/b",
    ]) {
      expect(pickedOption(reply)).toBeUndefined();
    }
    for (const [reply, expected] of [
      ["Option A.", "A"],
      ["Option A, please", "A"],
      ["pick B!", "B"],
      ["Option C please", "C"],
      ["go with option 2", "B"],
    ] as const) {
      expect(pickedOption(reply)).toBe(expected);
    }
  });

  it("treats other replies as changes, and only a plan's own approval counts elsewhere", () => {
    expect(planDecision(designer, "make A bluer").approved).toBe(false);
    expect(
      planDecision({ instructions: PLAN_INSTRUCTIONS }, "option B").approved,
    ).toBe(false);
    expect(
      planDecision({ instructions: PLAN_INSTRUCTIONS }, "lgtm").approved,
    ).toBe(true);
  });
});

describe("mayGenerateImages", () => {
  it("is on for the Designer and off for other roles unless settings allow", () => {
    expect(mayGenerateImages(undefined, { role: "designer" })).toBe(true);
    expect(mayGenerateImages(undefined, { role: "jr-engineer" })).toBe(false);
    expect(mayGenerateImages(undefined, {})).toBe(false);
    expect(
      mayGenerateImages({ roles: ["Jr-Engineer"] }, { role: "jr-engineer" }),
    ).toBe(true);
    expect(
      mayGenerateImages(
        { labels: ["Needs-Art"] },
        {
          role: "sr-engineer",
          labels: ["needs-art"],
        },
      ),
    ).toBe(true);
    expect(mayGenerateImages({ labels: ["art"] }, { labels: ["bug"] })).toBe(
      false,
    );
    expect(
      mayGenerateImages(undefined, {
        role: "illustrator",
        roleDefinition: { canGenerateImages: true },
      }),
    ).toBe(true);
    expect(
      mayGenerateImages(undefined, {
        role: "designer",
        roleDefinition: { canGenerateImages: false },
      }),
    ).toBe(false);
    expect(
      mayGenerateImages(undefined, {
        role: "designer",
        roleDefinition: {},
      }),
    ).toBe(true);
    expect(
      mayGenerateImages(
        { roles: ["designer"] },
        { role: "designer", roleDefinition: { canGenerateImages: false } },
      ),
    ).toBe(true);
  });
});
