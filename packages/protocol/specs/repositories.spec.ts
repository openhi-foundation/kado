import { describe, expect, it } from "bun:test";
import { RepositorySettings } from "../src/repositories";

describe("RepositorySettings baseCi policy", () => {
  it("leaves baseCi opt-in by default and applies BaseCiPolicy defaults when present", () => {
    expect(RepositorySettings.parse({}).baseCi).toBeUndefined();
    expect(RepositorySettings.parse({ baseCi: {} }).baseCi).toEqual({
      enabled: false,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
    expect(
      RepositorySettings.parse({
        baseCi: { enabled: true, minBlockedPulls: 3, maxOpenPullShas: 10 },
      }).baseCi,
    ).toEqual({
      enabled: true,
      minBlockedPulls: 3,
      maxOpenPullShas: 10,
      maxCardsPerSweep: 1,
    });
  });

  it("rejects invalid fields and unknown keys", () => {
    for (const baseCi of [
      { minBlockedPulls: 1 },
      { maxOpenPullShas: 101 },
      { maxCardsPerSweep: 0 },
      { enabled: true, extra: true },
    ]) {
      expect(() => RepositorySettings.parse({ baseCi })).toThrow();
    }
  });
});
