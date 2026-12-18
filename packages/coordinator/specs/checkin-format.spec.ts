import { describe, expect, it } from "bun:test";
import { checkinFormatProblems } from "../src/checkins/changes";
import { shortenRefLabels } from "../src/slack/api";

const good = [
  "*Urgent (1)*",
  "• <https://github.com/acme/app/pull/34|app#34> — CI is red → Bump it or ignore it? I'd bump it.",
  "*Quick decisions (2)*",
  "• <https://github.com/acme/app/issues/5|app#5> — needs a review → Can you review it? I'd start here.",
  "• <https://github.com/acme/web/issues/6|web#6> — behind main → Update the branch? I'd say yes.",
].join("\n");

describe("shortenRefLabels", () => {
  it("drops the owner from the label", () => {
    expect(
      shortenRefLabels(
        "<https://github.com/acme/app/issues/5|acme/app#5> is stuck",
      ),
    ).toBe("<https://github.com/acme/app/issues/5|app#5> is stuck");
  });

  it("drops a parenthetical title after the link", () => {
    expect(
      shortenRefLabels(
        "<https://github.com/acme/app/pull/7|acme/app#7> (Fix the login page) is red",
      ),
    ).toBe("<https://github.com/acme/app/pull/7|app#7> is red");
  });

  it("leaves short labels and other links alone, and names a bare number's repo", () => {
    const text =
      "<https://github.com/acme/app/issues/5|app#5> <https://github.com/acme/app/issues/6|#6> <https://example.com|acme/app#5>";
    expect(shortenRefLabels(text)).toBe(
      "<https://github.com/acme/app/issues/5|app#5> <https://github.com/acme/app/issues/6|app#6> <https://example.com|acme/app#5>",
    );
  });
});

describe("shortenRefLabels edge cases", () => {
  it("keeps a short status parenthetical but drops a title-like one", () => {
    expect(
      shortenRefLabels(
        "<https://github.com/acme/app/pull/7|acme/app#7> (CI red)",
      ),
    ).toBe("<https://github.com/acme/app/pull/7|app#7> (CI red)");
    expect(
      shortenRefLabels(
        "<https://github.com/acme/app/pull/7|acme/app#7> (Fix the login page now)",
      ),
    ).toBe("<https://github.com/acme/app/pull/7|app#7>");
  });

  it("leaves a label alone when its number isn't the URL's", () => {
    const text = "<https://github.com/acme/app/issues/9|see #5>";
    expect(shortenRefLabels(text)).toBe(text);
    const other = "<https://github.com/acme/app/issues/9|acme/app#5>";
    expect(shortenRefLabels(other)).toBe(other);
  });
});

describe("checkinFormatProblems", () => {
  it("accepts a check-in with zero urgent items", () => {
    expect(
      checkinFormatProblems(
        "*Urgent (0)*\n*Quick decisions (1)*\n• <https://github.com/a/b/issues/1|b#1> — x → y?",
      ),
    ).toEqual([]);
  });

  it("accepts a check-in with zero quick decisions", () => {
    expect(
      checkinFormatProblems(
        "*Urgent (1)*\n• <https://github.com/a/b/issues/1|b#1> — x → y?\n*Quick decisions (0)*",
      ),
    ).toEqual([]);
  });

  it("flags propose_ tools as a token only", () => {
    const bullet = (t: string) =>
      `*Urgent (1)*\n• <https://github.com/a/b/issues/1|b#1> — ${t} → y?\n*Quick decisions (0)*`;
    expect(checkinFormatProblems(bullet("see propose_issue"))).toContain(
      "mentions a tool: propose_",
    );
    expect(checkinFormatProblems(bullet("we should propose it"))).toEqual([]);
  });

  it("accepts Urgent then Quick decisions with matching counts", () => {
    expect(checkinFormatProblems(good)).toEqual([]);
  });

  it("flags a count that doesn't match its bullets", () => {
    expect(
      checkinFormatProblems(
        good.replace("Quick decisions (2)", "Quick decisions (3)"),
      ),
    ).toEqual(["Quick decisions count doesn't match its bullets"]);
  });

  it("flags a missing Urgent header and a wrapped bullet", () => {
    const problems = checkinFormatProblems(
      "*Quick decisions (1)*\n• <https://github.com/a/b/issues/1|b#1> — x → y?\nsecond line",
    );
    expect(problems).toContain("doesn't start with *Urgent (N)*");
    expect(problems.some((p) => p.startsWith("not a one-line bullet"))).toBe(
      true,
    );
  });

  it("flags long labels", () => {
    expect(
      checkinFormatProblems(good.replace("|app#5>", "|acme/app#5>")).length,
    ).toBeGreaterThan(0);
  });

  it("fails on internal tool names", () => {
    expect(
      checkinFormatProblems(
        good.replace("CI is red", "merge_readiness says no"),
      ),
    ).toContain("mentions a tool: merge_readiness");
  });
});
