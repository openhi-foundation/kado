import { describe, expect, it } from "bun:test";
import { matchesGlob as nodeMatchesGlob } from "node:path/posix";
import { globError, globMatches } from "../src/glob";

describe("globMatches", () => {
  it("matches segments, globstars, classes and alternatives", () => {
    expect(globMatches("src/app.ts", "src/*.ts")).toBe(true);
    expect(globMatches("src/x/app.ts", "src/*.ts")).toBe(false);
    expect(globMatches("a/b/c", "a/**/c")).toBe(true);
    expect(globMatches("a/c", "a/**/c")).toBe(true);
    expect(globMatches("a", "a/**")).toBe(false);
    expect(globMatches("a/b", "a/{b,c}")).toBe(true);
    expect(globMatches("a/d", "a/[!b]")).toBe(true);
    expect(globMatches(".env", "**")).toBe(true);
    expect(globMatches("A", "[a-z]")).toBe(false);
  });

  it("agrees with node:path/posix matchesGlob on a path/pattern matrix", () => {
    // hooks.ts used to make Node treat dotfiles like any name by swapping "."
    // for a sentinel on both sides; do the same so the oracle is comparable.
    const dot = String.fromCodePoint(57_856);
    const nodeMatch = (path: string, pattern: string) =>
      nodeMatchesGlob(path.replaceAll(".", dot), pattern.replaceAll(".", dot));
    const paths = [
      "a",
      "a/b",
      "a/b/c",
      "src/app.ts",
      "src/x/app.ts",
      "src/x/y/app.test.ts",
      ".env",
      ".github/workflows/ci.yml",
      "docs/README.md",
      "b/c",
      "A",
    ];
    const patterns = [
      "a",
      "*",
      "**",
      "a/*",
      "a/**",
      "**/c",
      "a/**/c",
      "*/b",
      "src/*.ts",
      "src/**/*.ts",
      "**/*.ts",
      "*.ts",
      "?",
      "a/?",
      "[a-z]",
      "[!a-z]",
      "[^a]",
      "{a,b}/c",
      "a/{b,c}",
      "{src,docs}/**",
      "src/{x,y}/*.ts",
      ".*",
      "**/.env",
      ".github/**",
      "**/*.{ts,md}",
      "docs/*.md",
      "*/*/*",
      "**/workflows/*.yml",
    ];
    expect(paths.length * patterns.length).toBe(308);
    for (const path of paths)
      for (const pattern of patterns)
        expect([path, pattern, globMatches(path, pattern)]).toEqual([
          path,
          pattern,
          nodeMatch(path, pattern),
        ]);
  });

  it("fails closed on a pattern with too many brace alternatives", () => {
    const many = "{a,b}".repeat(9);
    expect(() => globMatches("a", many)).toThrow("brace alternatives");
    expect(globError(many)).toContain("brace alternatives");
    expect(globError("{a,b}".repeat(8))).toBeUndefined();
  });

  it("fails closed on a segment that cannot compile", () => {
    expect(() => globMatches("a", "[z-a]")).toThrow("invalid glob");
    expect(globError("src/[z-a]/*.ts")).toContain("invalid glob");
    expect(globError("src/[a-z]/*.ts")).toBeUndefined();
  });
});
