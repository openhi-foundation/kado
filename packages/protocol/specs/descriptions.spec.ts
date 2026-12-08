import { describe, expect, it } from "bun:test";
import {
  DESCRIPTION_LIMIT,
  shortenKeepingDescription,
  splitDescription,
} from "../src/descriptions";

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

describe("PR descriptions in a final message", () => {
  it("keeps a 6,000-character description whole after a long reply", () => {
    const description = "d".repeat(6000);
    const text = `${"r".repeat(5000)}\n\nPR description:\n${description}\n\nPR title: fix: x`;
    const kept = shortenKeepingDescription(text, 4000, cut);
    const split = splitDescription(kept);
    expect(split.description).toBe(description);
    expect(split.summary.length).toBeLessThanOrEqual(4000 + 20);
    expect(kept).toContain("PR title: fix: x");
  });

  it("flags a description over GitHub's limit instead of returning it", () => {
    const text = `Done.\n\nPR description:\n${"d".repeat(DESCRIPTION_LIMIT + 500)}`;
    const split = splitDescription(shortenKeepingDescription(text, 4000, cut));
    expect(split.tooLong).toBe(true);
    expect(split.description).toBeUndefined();
  });

  it("leaves a message without a description alone", () => {
    expect(splitDescription("Just a reply.")).toEqual({
      summary: "Just a reply.",
    });
  });
});
