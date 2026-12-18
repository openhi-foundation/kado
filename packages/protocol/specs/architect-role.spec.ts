import { describe, expect, it } from "bun:test";
import { ARCHITECT_ROLE, RoleDefinition, builtInRole } from "../src";

describe("the built-in Architect role", () => {
  it("is shipped as a valid role", () => {
    const role = builtInRole(ARCHITECT_ROLE);
    expect(RoleDefinition.safeParse(role).success).toBe(true);
    expect(role?.displayName).toBe("Architect");
    expect(role?.source).toBe("built-in");
  });

  it("covers Mermaid, GFL and the process owner's approval", () => {
    const text = builtInRole(ARCHITECT_ROLE)?.instructions ?? "";
    expect(text).toContain("Mermaid");
    expect(text).toContain("GFL");
    expect(text).toContain("process owner");
  });
});
