import { describe, expect, test } from "bun:test";
import {
  BUILT_IN_ROLES,
  LEAD_ROLE,
  builtInRole,
  leadBudgetUsd,
  leadNearBudget,
  parseRoleFile,
  tierOfSize,
} from "../src";

describe("the Lead role", () => {
  test("is built in, large, and runs on the large model", () => {
    const lead = builtInRole(LEAD_ROLE);
    expect(lead?.size).toBe("large");
    expect(tierOfSize(lead!.size)).toBe("large");
    expect(lead?.machine).toBe(true);
    expect(BUILT_IN_ROLES.filter((r) => r.name === "lead")).toHaveLength(1);
  });

  test("instructions cover answering, sign-off, unsticking, causes and limits", () => {
    const text = builtInRole(LEAD_ROLE)!.instructions;
    for (const part of [
      "record it in memory",
      "options to pick from",
      "ready for final sign-off",
      "PR owner's review",
      "urgent item in the check-in",
      "file one card",
      "Never merge, deploy",
    ]) {
      expect(text.toLowerCase()).toContain(part.toLowerCase());
    }
  });

  test("an organization overrides it like any role", () => {
    const role = parseRoleFile(
      "lead",
      "---\ndescription: Our lead\nsize: huge\n---\nBe brief.",
    );
    expect(role.size).toBe("huge");
    expect(role.displayName).toBe("Lead");
  });

  test("spend is a share of the effective cap, 30% by default, and warns near it", () => {
    expect(leadBudgetUsd({ monthlyCapUsd: 1000 }, 100)).toBe(300);
    expect(leadBudgetUsd({ monthlyCapUsd: 1000, leadShare: 0.1 }, 100)).toBe(
      100,
    );
    // No cap of its own: the installation default applies.
    expect(leadBudgetUsd({}, 100)).toBe(30);
    expect(leadBudgetUsd({ leadShare: 0.5 }, 100)).toBe(50);
    expect(leadNearBudget(23, { monthlyCapUsd: 100 }, 100)).toBe(false);
    expect(leadNearBudget(24, { monthlyCapUsd: 100 }, 100)).toBe(true);
    expect(leadNearBudget(24, {}, 100)).toBe(true);
  });
});
