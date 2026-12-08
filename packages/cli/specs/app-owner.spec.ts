import { describe, expect, it } from "bun:test";
import { checkOwner, connectOwner } from "../src/app-owner";

describe("connect github owner", () => {
  it("uses --owner when given", () => {
    expect(connectOwner("acme", "other")).toBe("acme");
  });
  it("defaults to the App's owner from GET /app", () => {
    expect(connectOwner(undefined, "tailspin")).toBe("tailspin");
  });
  it("asks for --owner when the App has none", () => {
    expect(() => connectOwner(undefined, undefined)).toThrow(
      "--owner required",
    );
  });
});

describe("github check owner", () => {
  it("uses --owner when given", () => {
    expect(checkOwner("acme", ["tailspin"])).toBe("acme");
  });
  it("defaults to the first allowed owner", () => {
    expect(checkOwner(undefined, ["tailspin", "gizmo"])).toBe("tailspin");
  });
  it("asks for --owner when none is allowed", () => {
    expect(() => checkOwner(undefined, [])).toThrow("--owner required");
    expect(() => checkOwner(undefined, undefined)).toThrow("--owner required");
  });
});
