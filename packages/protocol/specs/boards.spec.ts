import { describe, expect, it } from "bun:test";
import {
  BaseCiPolicy,
  BoardSettings,
  ReplenishPolicy,
  StoredBaseCiPolicy,
  StoredBoardSettings,
} from "../src/boards";

describe("BoardSettings replenish policy", () => {
  it("leaves replenish opt-in by default", () => {
    const parsed = BoardSettings.parse({});
    expect(parsed.replenish).toBeUndefined();
  });

  it("accepts valid replenish policies and defaults mode to propose", () => {
    const auto = BoardSettings.parse({
      ready: ["Ready"],
      replenish: {
        targetReadyCount: 3,
        from: ["Backlog", "Icebox"],
        mode: "auto",
        maxPerSweep: 2,
      },
    });
    expect(auto.replenish).toEqual({
      targetReadyCount: 3,
      from: ["Backlog", "Icebox"],
      mode: "auto",
      maxPerSweep: 2,
    });

    const defaulted = BoardSettings.parse({
      replenish: {
        targetReadyCount: 5,
        from: ["Backlog"],
      },
    });
    expect(defaulted.replenish).toEqual({
      targetReadyCount: 5,
      from: ["Backlog"],
      mode: "propose",
    });
  });

  it("rejects invalid counts, empty from lists, bad mode, and unknown keys on write", () => {
    const invalid = [
      { targetReadyCount: 0, from: ["Backlog"], mode: "auto" },
      { targetReadyCount: -1, from: ["Backlog"], mode: "auto" },
      { targetReadyCount: 1.5, from: ["Backlog"], mode: "auto" },
      { targetReadyCount: 101, from: ["Backlog"], mode: "auto" },
      { targetReadyCount: 3, from: [], mode: "auto" },
      { targetReadyCount: 3, from: [""], mode: "auto" },
      { targetReadyCount: 3, from: ["Backlog"], mode: "auto", maxPerSweep: 0 },
      { targetReadyCount: 3, from: ["Backlog"], mode: "auto", maxPerSweep: -2 },
      { targetReadyCount: 3, from: ["Backlog"], mode: "auto", maxPerSweep: 51 },
      { targetReadyCount: 3, from: ["Backlog"], mode: "manual" },
      { targetReadyCount: 3, from: ["Backlog"], mode: "auto", extra: true },
    ];
    for (const replenish of invalid) {
      expect(() => BoardSettings.parse({ replenish })).toThrow();
      expect(() => ReplenishPolicy.parse(replenish)).toThrow();
    }
  });

  it("strips unknown keys on StoredBoardSettings reads while validating known fields", () => {
    const stored = StoredBoardSettings.parse({
      replenish: {
        targetReadyCount: 4,
        from: ["Backlog"],
        mode: "auto",
        retiredKnob: "legacy",
      },
    });
    expect(stored.replenish).toEqual({
      targetReadyCount: 4,
      from: ["Backlog"],
      mode: "auto",
    });
    expect("retiredKnob" in stored.replenish!).toBe(false);

    expect(() =>
      StoredBoardSettings.parse({
        replenish: { targetReadyCount: 0, from: ["Backlog"] },
      }),
    ).toThrow();
  });
});

describe("BoardSettings baseCi policy", () => {
  it("leaves baseCi opt-in by default and defaults BaseCiPolicy to enabled=false", () => {
    expect(BoardSettings.parse({}).baseCi).toBeUndefined();
    expect(BaseCiPolicy.parse({})).toEqual({
      enabled: false,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
    expect(BoardSettings.parse({ baseCi: { enabled: true } }).baseCi).toEqual({
      enabled: true,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
  });

  it("validates bounds and rejects unknown keys on write", () => {
    const valid = BoardSettings.parse({
      baseCi: {
        enabled: true,
        minBlockedPulls: 50,
        maxOpenPullShas: 100,
        maxCardsPerSweep: 10,
      },
    });
    expect(valid.baseCi).toEqual({
      enabled: true,
      minBlockedPulls: 50,
      maxOpenPullShas: 100,
      maxCardsPerSweep: 10,
    });

    const invalid = [
      { enabled: "yes" },
      { minBlockedPulls: 1 },
      { minBlockedPulls: 51 },
      { minBlockedPulls: 2.5 },
      { maxOpenPullShas: 0 },
      { maxOpenPullShas: 101 },
      { maxOpenPullShas: 1.5 },
      { maxCardsPerSweep: 0 },
      { maxCardsPerSweep: 11 },
      { maxCardsPerSweep: 1.5 },
      { enabled: true, extra: true },
    ];
    for (const baseCi of invalid) {
      expect(() => BoardSettings.parse({ baseCi })).toThrow();
      expect(() => BaseCiPolicy.parse(baseCi)).toThrow();
    }
  });

  it("strips unknown keys on StoredBoardSettings/StoredBaseCiPolicy reads while validating known fields", () => {
    const stored = StoredBoardSettings.parse({
      baseCi: {
        enabled: true,
        minBlockedPulls: 3,
        retiredKnob: "legacy",
      },
    });
    expect(stored.baseCi).toEqual({
      enabled: true,
      minBlockedPulls: 3,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });
    expect("retiredKnob" in stored.baseCi!).toBe(false);
    expect(
      StoredBaseCiPolicy.parse({ enabled: false, retiredKnob: 1 }),
    ).toEqual({
      enabled: false,
      minBlockedPulls: 2,
      maxOpenPullShas: 20,
      maxCardsPerSweep: 1,
    });

    expect(() =>
      StoredBoardSettings.parse({ baseCi: { minBlockedPulls: 1 } }),
    ).toThrow();
  });
});
