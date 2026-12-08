import {
  JR_ENGINEER,
  LOCAL_AGENT,
  builtInRole,
  comparisonModel,
  effectiveConfig,
  modelsFor,
  fallbackRatesOf,
  type OrgConfig,
} from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import {
  buildModelReport,
  parseOrgConfig,
  type PullRequestRecord,
} from "../src";

const YAML = (extra = "") => `
models:
  - name: haiku
    size: small
    cost: paid
    agent: claude
  - name: ergo
    size: small
    cost: paid
    agent: opencode
    provider: bedrock
    model: amazon-bedrock/us.amazon.ergo-1.0
settings:
  comparison: { enabled: true, role: jr-engineer, model: ergo, percent: 20${extra} }
`;

const configOf = (text: string): OrgConfig => {
  const read = parseOrgConfig(text);
  if ("error" in read) throw new Error(read.error);
  return effectiveConfig(read.config);
};

describe("model comparison", () => {
  it("prices Ergo at Bedrock's rates", () => {
    expect(fallbackRatesOf("us.amazon.ergo-1.0")).toMatchObject({
      input: 1.1,
      output: 3.3,
      cacheRead: 0.033,
      cacheWrite: 1.375,
    });
    expect(fallbackRatesOf("global.amazon.ergo-1.0")?.input).toBe(1.1);
  });

  it("runs Jr Engineer on Ergo through OpenCode for every org, after a local model", () => {
    const jr = builtInRole(JR_ENGINEER)!;
    expect(jr.agents).toEqual([LOCAL_AGENT, "opencode"]);
    const names = (c: OrgConfig) =>
      modelsFor(jr, "small", c).map((m) => m.name);
    expect(names(effectiveConfig())).toEqual(["local", "ergo", "opencode"]);
    // The plain opencode model follows as the next size up. An org with its own list still gets Ergo; one that names it keeps its own.
    const own = configOf(
      "models:\n  - { name: haiku, size: small, cost: paid, agent: claude }",
    );
    expect(names(own).slice(0, 1)).toEqual(["ergo"]);
    expect(modelsFor(jr, "small", effectiveConfig())[1]).toMatchObject({
      agent: "opencode",
      model: "amazon-bedrock/us.amazon.ergo-1.0",
    });
  });

  it("is off unless turned on, and refuses an unknown model", () => {
    const config = configOf(YAML());
    const off = configOf(YAML().replace("enabled: true", "enabled: false"));
    const none = configOf("models: []");
    const jr = { name: "jr-engineer" };
    const taken = Array.from({ length: 200 }, (_, i) => `tsk_${i}`);
    expect(taken.some((t) => comparisonModel(config, jr, t))).toBe(true);
    expect(taken.some((t) => comparisonModel(off, jr, t))).toBe(false);
    expect(taken.some((t) => comparisonModel(none, jr, t))).toBe(false);
    expect(
      parseOrgConfig(YAML().replace("model: ergo,", "model: nothing,")),
    ).toMatchObject({ error: expect.stringContaining("comparison") });
  });

  it("sends about its share of one role's cards, the same ones every time", () => {
    const config = configOf(YAML());
    const jr = { name: "jr-engineer" };
    const cards = Array.from({ length: 1000 }, (_, i) => `tsk_card_${i}`);
    const picked = cards.filter((c) => comparisonModel(config, jr, c));
    expect(picked.length).toBeGreaterThan(140);
    expect(picked.length).toBeLessThan(260);
    expect(
      picked.every((c) => comparisonModel(config, jr, c)?.name === "ergo"),
    ).toBe(true);
    expect(comparisonModel(config, { name: "sr-engineer" }, picked[0])).toBe(
      undefined,
    );
  });

  it("reports each model's outcomes side by side", () => {
    const pr = (
      taskId: string,
      modelName: string,
      more: Partial<PullRequestRecord> = {},
    ): PullRequestRecord => ({
      repository: "acme/app",
      number: Number(taskId.slice(1)),
      taskId,
      ran: { modelName },
      ...more,
    });
    const report = buildModelReport(
      [
        pr("t1", "haiku", { mergedAt: "x", checksFirstTry: true, touches: 1 }),
        pr("t2", "haiku", { mergedAt: "x", checksFirstTry: false, touches: 3 }),
        pr("t3", "haiku"),
        pr("t4", "ergo", { mergedAt: "x", checksFirstTry: true }),
      ],
      [
        { taskId: "t1", costUsd: 1 },
        { taskId: "t2", costUsd: 2 },
        { taskId: "t2", costUsd: 1, kind: "code" },
        { taskId: "t3", costUsd: 5 },
        { taskId: "t4", costUsd: 0.4 },
        { taskId: "t4", costUsd: 9, kind: "review" },
      ],
    );
    const haiku = report.find((m) => m.model === "haiku")!;
    expect(haiku).toMatchObject({
      cards: 3,
      finished: 2,
      runs: 4,
      runsPerCard: 1.33,
      merged: 2,
      humanTouchesPerPr: 1.33,
      checksFirstTry: { passed: 1, of: 2 },
      costUsd: 4,
      costPerMergedPrUsd: 2,
    });
    expect(report.find((m) => m.model === "ergo")).toMatchObject({
      finished: 1,
      runs: 1,
      costPerMergedPrUsd: 9.4,
    });
  });
});
