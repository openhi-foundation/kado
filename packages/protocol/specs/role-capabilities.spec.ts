import { describe, expect, it } from "bun:test";
import { BUILT_IN_ROLES, parseRoleFile, RoleFileError } from "../src/roles";

describe("declarative role capabilities (#408)", () => {
  it("marks only pm and lead as built-in memory writers", () => {
    const writers = BUILT_IN_ROLES.filter((r) => r.canWriteMemory).map(
      (r) => r.name,
    );
    expect(writers.toSorted()).toEqual(["lead", "pm"]);
  });

  it("parses optional boolean capability flags and leaves omitted ones undefined", () => {
    const parsed = parseRoleFile(
      "illustrator",
      [
        "---",
        "description: Makes product visuals",
        "size: small",
        "canWriteMemory: true",
        "canWriteFigma: true",
        "canGenerateImages: false",
        "---",
        "Draw clean diagrams.",
      ].join("\n"),
    );

    expect(parsed.canWriteMemory).toBe(true);
    expect(parsed.canWriteFigma).toBe(true);
    expect(parsed.canGenerateImages).toBe(false);

    const plain = parseRoleFile(
      "helper",
      [
        "---",
        "description: Plain helper role",
        "size: small",
        "---",
        "Help out.",
      ].join("\n"),
    );

    expect(plain.canWriteMemory).toBeUndefined();
    expect(plain.canWriteFigma).toBeUndefined();
    expect(plain.canGenerateImages).toBeUndefined();
  });

  it("rejects non-boolean capability frontmatter values across all capability flags", () => {
    for (const [field, badValue] of [
      ["canWriteMemory", "yes"],
      ["canWriteFigma", "maybe"],
      ["canGenerateImages", "1"],
    ]) {
      const text = [
        "---",
        "description: Bad role",
        "size: small",
        `${field}: ${badValue}`,
        "---",
        "Body.",
      ].join("\n");

      expect(() => parseRoleFile("bad-role", text)).toThrow(RoleFileError);
      expect(() => parseRoleFile("bad-role", text)).toThrow(
        `"${field}" must be true or false`,
      );
    }
  });
});
