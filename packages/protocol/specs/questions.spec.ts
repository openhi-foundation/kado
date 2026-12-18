import { describe, expect, it } from "bun:test";
import { outsideCodeFences, planOf, questionOf } from "../src/questions";

describe("outsideCodeFences", () => {
  it("tracks ``` and ~~~ fences with matching char, length >= opening, and up to 3 leading spaces", () => {
    const lines = [
      "before",
      "   ````md",
      "```",
      "inside",
      "   ````",
      "between",
      "~~~",
      "~~~inside",
      "~~~~",
      "after",
    ];
    expect(outsideCodeFences(lines)).toEqual([
      true,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ]);
  });
});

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

  it("ignores Question: inside ``` and ~~~ fenced code blocks while matching unfenced ones", () => {
    expect(
      questionOf("Example:\n```md\nQuestion: inside backticks?\n```\nDone."),
    ).toBeUndefined();
    expect(
      questionOf("Example:\n~~~\nQuestion: inside tildes?\n~~~\nDone."),
    ).toBeUndefined();
    expect(
      questionOf(
        "```md\nQuestion: inside fence?\n```\n\nQuestion: real question?",
      ),
    ).toBe("real question?");
    expect(
      questionOf(
        "Question: real question?\n\n~~~md\nQuestion: inside fence?\n~~~",
      ),
    ).toBe("real question?");
  });
});

describe("planOf", () => {
  it("ignores Plan for approval: inside fenced code blocks while matching unfenced ones", () => {
    expect(
      planOf("```md\nPlan for approval:\n- Fake step\n```"),
    ).toBeUndefined();
    expect(planOf("~~~\nPlan for approval:\n- Fake step\n~~~")).toBeUndefined();
    expect(
      planOf(
        "```md\nPlan for approval:\n- Fake\n```\n\nPlan for approval:\n- Real step",
      ),
    ).toBe("- Real step");
    expect(
      planOf("Plan for approval:\n- Real step\n\n```ts\nconst x = 1;\n```"),
    ).toBe("- Real step\n\n```ts\nconst x = 1;\n```");
  });
});
