import { describe, expect, it } from "bun:test";
import { OrgSettings, StoredOrgSettings } from "../src/orgs";

describe("OrgSettings baseCi policy", () => {
  it("leaves baseCi opt-in by default and defaults nested fields to disabled", () => {
    expect(OrgSettings.parse({}).baseCi).toBeUndefined();
    expect(OrgSettings.parse({ baseCi: {} }).baseCi).toEqual({
      enabled: false,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
    expect(OrgSettings.parse({ baseCi: { enabled: true } }).baseCi).toEqual({
      enabled: true,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
  });

  it("rejects invalid fields and unknown keys on write", () => {
    for (const baseCi of [
      { minBlockedPulls: 1 },
      { maxOpenPullShas: 0 },
      { maxCardsPerSweep: 11 },
      { enabled: true, retiredKnob: 1 },
    ]) {
      expect(() => OrgSettings.parse({ baseCi })).toThrow();
    }
  });

  it("strips unknown keys on StoredOrgSettings reads while validating known fields", () => {
    const stored = StoredOrgSettings.parse({
      baseCi: { enabled: true, maxOpenPullShas: 5, retiredKnob: "old" },
    });
    expect(stored.baseCi).toEqual({
      enabled: true,
      minBlockedPulls: 2,
      maxOpenPullShas: 5,
      maxCardsPerSweep: 1,
    });
    expect("retiredKnob" in stored.baseCi!).toBe(false);

    expect(() =>
      StoredOrgSettings.parse({ baseCi: { maxCardsPerSweep: 0 } }),
    ).toThrow();
  });
});
