import { describe, expect, test } from "bun:test";
import { boardAdapterTargets, type Coordinator } from "../src";

const coordinator = {} as Coordinator;
const adapter = (kind: string, made = kind) => ({
  kind,
  create: () => ({ kind: made, deliver: async () => {} }),
});

describe("boardAdapterTargets", () => {
  test("creates a target per adapter", () => {
    const targets = boardAdapterTargets(coordinator, [adapter("trello")]);
    expect(targets.map((t) => t.kind)).toEqual(["trello"]);
  });

  test("rejects a Kado kind, a repeat and a mismatched target", () => {
    expect(() => boardAdapterTargets(coordinator, [adapter("slack")])).toThrow(
      "would replace",
    );
    expect(() =>
      boardAdapterTargets(coordinator, [adapter("a"), adapter("a")]),
    ).toThrow("two board adapters");
    expect(() => boardAdapterTargets(coordinator, [adapter("a", "b")])).toThrow(
      "created a target of kind b",
    );
  });
});
