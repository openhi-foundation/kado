import { describe, expect, it } from "bun:test";
import { Connection, FigmaWriteScope, mayWriteFigma } from "../src";

describe("FigmaWriteScope", () => {
  it("defaults to adding only", () => {
    expect(FigmaWriteScope.parse({ files: ["AbCdEfGhIjKl"] })).toEqual({
      files: ["AbCdEfGhIjKl"],
      projects: [],
      mode: "add",
    });
  });

  it("needs a file or a project, and sane ids", () => {
    expect(FigmaWriteScope.safeParse({}).success).toBe(false);
    expect(FigmaWriteScope.safeParse({ files: ["../x"] }).success).toBe(false);
    expect(FigmaWriteScope.safeParse({ projects: ["12a"] }).success).toBe(
      false,
    );
    expect(FigmaWriteScope.safeParse({ projects: ["123"] }).success).toBe(true);
  });

  it("rides on a Connection, never a secret", () => {
    const c = Connection.parse({
      provider: "figma",
      accountId: "figma",
      status: "active",
      connectedBy: "admin",
      connectedAt: "2026-11-01T00:00:00Z",
      figmaWrite: { projects: ["123"], mode: "edit" },
    });
    expect(c.figmaWrite?.mode).toBe("edit");
  });
});

describe("mayWriteFigma", () => {
  it("is the Designer's alone by default and honors explicit role capabilities", () => {
    expect(mayWriteFigma("Designer")).toBe(true);
    expect(mayWriteFigma("sr-engineer")).toBe(false);
    expect(mayWriteFigma(undefined)).toBe(false);
    expect(mayWriteFigma({ name: "illustrator", canWriteFigma: true })).toBe(
      true,
    );
    expect(mayWriteFigma({ name: "designer", canWriteFigma: false })).toBe(
      false,
    );
    expect(mayWriteFigma({ name: "designer" })).toBe(true);
    expect(mayWriteFigma({ name: "sr-engineer" })).toBe(false);
  });
});
