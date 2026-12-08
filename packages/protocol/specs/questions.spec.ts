import { describe, expect, it } from "bun:test";
import { questionOf } from "../src/questions";

describe("questionOf", () => {
  it("takes the last Question: line", () => {
    expect(questionOf("Did the work.\n\nQuestion: develop or main?")).toBe(
      "develop or main?",
    );
    expect(questionOf("**Question:** which provider?")).toBe("which provider?");
  });

  it("takes the list under an empty Questions: line", () => {
    expect(
      questionOf("Summary.\n\nQuestions:\n- One?\n- Two?\n\nNote: unrelated"),
    ).toBe("- One?\n- Two?");
  });

  it("doesn't wait on a summary's 'Questions for Alice:' list", () => {
    expect(
      questionOf("Summary.\n\nQuestions for Alice:\n- Generic or whole?\n"),
    ).toBeUndefined();
    expect(questionOf("No questions here.")).toBeUndefined();
  });
});
