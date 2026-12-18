import type { TokenRates, Usage } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import {
  bedrockRates,
  dayGap,
  metered,
  priceUsage,
  ratesFromProducts,
  sumUsage,
  usageOf,
  type PriceListProduct,
} from "../src";

/** One Price List entry, the way the API returns it: per 1,000 tokens. */
const entry = (
  model: string,
  inferenceType: string,
  usdPer1k: number,
  usagetype = "USE1-Claude-Tokens",
): PriceListProduct => ({
  product: {
    attributes: {
      model,
      servicename: `${model} (Amazon Bedrock Edition)`,
      inferenceType,
      usagetype,
    },
  },
  terms: {
    OnDemand: {
      a: {
        priceDimensions: {
          b: { unit: "1K tokens", pricePerUnit: { USD: String(usdPer1k) } },
        },
      },
    },
  },
});

const sonnet = (extra: Array<PriceListProduct> = []) => [
  entry("Claude Sonnet 4.5", "Input tokens", 0.003),
  entry("Claude Sonnet 4.5", "Output tokens", 0.015),
  entry("Claude Sonnet 4.5", "Cache read input tokens", 0.0003),
  entry("Claude Sonnet 4.5", "Cache write input tokens", 0.00375),
  ...extra,
];

/**
 * Entries shaped like the Price List API's own JSON for Bedrock's Claude
 * models in us-east-1: one product per usage type, with its attributes and
 * its on-demand term. The long context, one hour cache write, batch and
 * provisioned throughput entries sit beside the standard ones.
 */
const listed = (
  usagetype: string,
  inferenceType: string,
  feature: string,
  unit: string,
  usd: string,
  model = "Claude Sonnet 5.5",
): PriceListProduct => ({
  product: {
    attributes: {
      servicecode: "AmazonBedrockFoundationModels",
      servicename: `${model} (Amazon Bedrock Edition)`,
      provider: "Anthropic",
      model,
      regionCode: "us-east-1",
      usagetype,
      inferenceType,
      feature,
    },
  },
  terms: {
    OnDemand: {
      "SKU.JRTCKXETXF": {
        priceDimensions: {
          "SKU.JRTCKXETXF.6YS6EN2CT7": {
            unit,
            pricePerUnit: { USD: usd },
          },
        },
      },
    },
  },
});

const realSonnet = [
  listed(
    "USE1-Claude5.5Sonnet-input-tokens",
    "Input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0030000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-output-tokens",
    "Output tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0150000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-cache-read-input-token-count",
    "Cache read input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0001100000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-cache-write-input-token-count",
    "Cache write input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0027500000",
  ),
  // The one hour cache write and the cheaper-to-read tier beside it.
  listed(
    "USE1-Claude5.5Sonnet-cache-write-1h-input-token-count",
    "Cache write input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0044000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-cache-read-1h-input-token-count",
    "Cache read input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0002200000",
  ),
  // Long context tier, batch, and provisioned throughput.
  listed(
    "USE1-Claude5.5Sonnet-input-tokens-long_ctx",
    "Input tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0060000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-output-tokens-long_ctx",
    "Output tokens",
    "On-demand Inference",
    "1K tokens",
    "0.0225000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-input-tokens-batch",
    "Input tokens",
    "Batch Inference",
    "1K tokens",
    "0.0015000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-output-tokens-batch",
    "Output tokens",
    "Batch Inference",
    "1K tokens",
    "0.0075000000",
  ),
  listed(
    "USE1-ProvisionedThroughput-Claude5.5Sonnet-1M-TPM-Hour",
    "Input tokens",
    "Provisioned Throughput",
    "1M TPM Hour",
    "52.5000000000",
  ),
  listed(
    "USE1-Claude5.5Sonnet-1M-TPM-Hour",
    "Input tokens",
    "On-demand Inference",
    "1M TPM Hour",
    "40.0000000000",
  ),
];

describe("rates from real Price List products", () => {
  it("takes the standard on-demand rate of each kind, not the 1 hour, long context, batch or provisioned ones", () => {
    expect(
      ratesFromProducts("us.anthropic.claude-sonnet-5-5", realSonnet),
    ).toEqual({ input: 3, output: 15, cacheRead: 0.11, cacheWrite: 2.75 });
    // Whatever order the API lists them in.
    expect(
      ratesFromProducts(
        "us.anthropic.claude-sonnet-5-5",
        [...realSonnet].reverse(),
      ),
    ).toEqual({ input: 3, output: 15, cacheRead: 0.11, cacheWrite: 2.75 });
  });

  it("doesn't take the long context tier for a model that lists one", () => {
    const haiku = (usagetype: string, type: string, usd: string) =>
      listed(
        usagetype,
        type,
        "On-demand Inference",
        "1K tokens",
        usd,
        "Claude Haiku 4.5",
      );
    expect(
      ratesFromProducts("us.anthropic.claude-haiku-4-5", [
        haiku("USE1-Claude4.5Haiku-input-tokens", "Input tokens", "0.001"),
        haiku(
          "USE1-Claude4.5Haiku-input-tokens-long_ctx",
          "Input tokens",
          "0.005",
        ),
        haiku("USE1-Claude4.5Haiku-output-tokens", "Output tokens", "0.005"),
        haiku(
          "USE1-Claude4.5Haiku-cache-read-input-token-count",
          "Cache read input tokens",
          "0.0001",
        ),
        haiku(
          "USE1-Claude4.5Haiku-cache-write-input-token-count",
          "Cache write input tokens",
          "0.00125",
        ),
      ]),
    ).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
  });
});

describe("matching the model and version exactly", () => {
  const family = (model: string, name: string, scale: number) => {
    const row = (type: string, usd: number, usagetype: string) =>
      listed(
        usagetype,
        type,
        "On-demand Inference",
        "1K tokens",
        String(usd * scale),
        model,
      );
    return [
      row("Input tokens", 0.003, `USE1-${name}-input-tokens`),
      row("Output tokens", 0.015, `USE1-${name}-output-tokens`),
      row(
        "Cache read input tokens",
        0.0003,
        `USE1-${name}-cache-read-input-token-count`,
      ),
      row(
        "Cache write input tokens",
        0.00375,
        `USE1-${name}-cache-write-input-token-count`,
      ),
      row(
        "Cache write input tokens",
        0.006,
        `USE1-${name}-CacheWrite1hInputTokenCount`,
      ),
    ];
  };
  const all = [
    ...family("Claude Sonnet 5", "Claude5Sonnet", 2),
    ...family("Claude Sonnet 5.5", "Claude5.5Sonnet", 1),
    ...family("Claude Opus 5", "Claude5Opus", 3),
    ...family("Claude Opus 5.5", "Claude5.5Opus", 1.5),
  ];

  it("never mixes Sonnet 5 with 5.5, or Opus 5 with 5.5, in either order", () => {
    for (const products of [all, [...all].reverse()]) {
      expect(
        ratesFromProducts("us.anthropic.claude-sonnet-5-5", products),
      ).toEqual({
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
      });
      expect(
        ratesFromProducts("us.anthropic.claude-sonnet-5", products),
      ).toEqual({
        input: 6,
        output: 30,
        cacheRead: 0.6,
        cacheWrite: 7.5,
      });
      expect(
        ratesFromProducts("us.anthropic.claude-opus-5-5", products)?.input,
      ).toBeCloseTo(4.5, 6);
      expect(
        ratesFromProducts("us.anthropic.claude-opus-5", products)?.input,
      ).toBeCloseTo(9, 6);
    }
  });

  it("leaves out a 1 hour cache write named CacheWrite1hInputTokenCount", () => {
    expect(ratesFromProducts("claude-sonnet-5-5", all)?.cacheWrite).toBe(3.75);
  });
});

describe("rates when the price list can't say", () => {
  it("keeps the last good rates for a model when the list can't be read", async () => {
    let fail = false;
    let at = 0;
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        if (fail) throw new Error("throttled");
        return sonnet();
      },
      () => at,
    );
    const good = await rates("claude-sonnet-4-5");
    fail = true;
    at = 7 * 60 * 60_000;
    expect(await rates("claude-sonnet-4-5")).toEqual(good);
    expect(await rates("claude-haiku-4-5")).toBeUndefined();
  });

  it("prices from the Bedrock table, then list prices flagged as an estimate", async () => {
    const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    const bedrock = await priceUsage(
      usageOf("us.anthropic.claude-sonnet-5-5", tokens),
      async () => undefined,
    );
    expect(bedrock.costUsd).toBe(13.2);
    expect(bedrock.estimated).toBeUndefined();
    const ergo = await priceUsage(
      usageOf("us.amazon.ergo-1.0", tokens),
      async () => {
        throw new Error("down");
      },
    );
    expect(ergo.costUsd).toBe(4.4);
    const list = await priceUsage(
      usageOf("claude-opus-4-5", tokens),
      undefined,
    );
    expect(list).toMatchObject({ costUsd: 30, estimated: true });
  });

  it("prices usage with no model name as the model the run was asked for, as an estimate", async () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    expect(
      await priceUsage(
        usage,
        async () => undefined,
        "us.anthropic.claude-haiku-5-5",
      ),
    ).toMatchObject({ costUsd: 0.11, estimated: true });
    expect(await priceUsage(usage, async () => undefined)).toEqual(usage);
  });
});

describe("rates from the provider's price list", () => {
  it("reads each kind of token's rate per million, for the model named", () => {
    const products = [
      ...sonnet(),
      // Another model, and a model that merely starts the same.
      entry("Claude Sonnet 4", "Input tokens", 0.009),
      entry("Claude Haiku 4.5", "Input tokens", 0.001),
    ];
    expect(
      ratesFromProducts(
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        products,
      ),
    ).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  });

  it("has no rate unless the list gives every kind, and never guesses", () => {
    expect(
      ratesFromProducts("claude-sonnet-4-5", sonnet().slice(0, 3)),
    ).toBeUndefined();
    expect(ratesFromProducts("claude-opus-9", sonnet())).toBeUndefined();
  });

  it("takes global profile entries for a global profile and regional ones otherwise", () => {
    const products = [
      ...sonnet(),
      entry("Claude Sonnet 4.5", "Input tokens", 0.0027, "USE1-Global-Input"),
      entry("Claude Sonnet 4.5", "Output tokens", 0.0135, "USE1-Global-Output"),
      entry(
        "Claude Sonnet 4.5",
        "Cache read input tokens",
        0.00027,
        "USE1-Global-CacheRead",
      ),
      entry(
        "Claude Sonnet 4.5",
        "Cache write input tokens",
        0.003375,
        "USE1-Global-CacheWrite",
      ),
    ];
    expect(
      ratesFromProducts("global.anthropic.claude-sonnet-4-5", products)?.input,
    ).toBeCloseTo(2.7, 6);
    expect(
      ratesFromProducts("us.anthropic.claude-sonnet-4-5", products)?.input,
    ).toBe(3);
  });

  it("backs off while the list can't be read, and keeps the last good rates", async () => {
    let reads = 0;
    let fail = false;
    let at = 0;
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        reads++;
        if (fail) throw new Error("throttled");
        return sonnet();
      },
      () => at,
    );
    const good = await rates("claude-sonnet-4-5");
    fail = true;
    at = 7 * 60 * 60_000;
    expect(await rates("claude-sonnet-4-5")).toEqual(good);
    expect(reads).toBe(2);
    await rates("claude-sonnet-4-5");
    at += 10_000;
    await rates("claude-sonnet-4-5");
    expect(reads).toBe(2);
    at += 30_000;
    expect(await rates("claude-sonnet-4-5")).toEqual(good);
    expect(reads).toBe(3);
    // The wait doubles with each failure in a row.
    at += 31_000;
    await rates("claude-sonnet-4-5");
    expect(reads).toBe(3);
    at += 30_000;
    await rates("claude-sonnet-4-5");
    expect(reads).toBe(4);
  });

  it("saves good rates and serves them after a cold start during an outage", async () => {
    let saved: Record<string, TokenRates> | undefined;
    const store = {
      load: async () => saved,
      save: async (_: string, model: string, r: TokenRates) => {
        saved = { ...saved, [model]: r };
      },
    };
    const first = bedrockRates(
      "us-east-1",
      async () => sonnet(),
      () => 0,
      store,
    );
    const good = await first("claude-sonnet-4-5");
    expect(saved?.["claude-sonnet-4-5"]).toEqual(good!);
    const cold = bedrockRates(
      "us-east-1",
      async () => {
        throw new Error("down");
      },
      () => 0,
      store,
    );
    expect(await cold("claude-sonnet-4-5")).toEqual(good);
  });

  it("restores once for lookups made at the same time", async () => {
    let loads = 0;
    const stored = { "claude-sonnet-4-5": SONNET };
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        throw new Error("down");
      },
      () => 0,
      {
        load: async () => {
          loads++;
          await new Promise((r) => {
            setTimeout(r, 5);
          });
          return stored;
        },
        save: async () => {},
      },
    );
    const both = await Promise.all([
      rates("claude-sonnet-4-5"),
      rates("claude-sonnet-4-5"),
    ]);
    expect(both).toEqual([SONNET, SONNET]);
    expect(loads).toBe(1);
  });

  it("tries the restore again after a load fails", async () => {
    let loads = 0;
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        throw new Error("down");
      },
      () => 0,
      {
        load: async () => {
          if (++loads === 1) throw new Error("transient");
          return { "claude-sonnet-4-5": SONNET };
        },
        save: async () => {},
      },
    );
    expect(await rates("claude-sonnet-4-5")).toBeUndefined();
    expect(await rates("claude-sonnet-4-5")).toEqual(SONNET);
    expect(loads).toBe(2);
  });

  it("replaces restored rates with fresh published ones", async () => {
    const saves: Array<TokenRates> = [];
    const rates = bedrockRates(
      "us-east-1",
      async () => sonnet(),
      () => 0,
      {
        load: async () => ({
          "claude-sonnet-4-5": { ...SONNET, input: 999, output: 999 },
        }),
        save: async (_r, _m, r) => {
          saves.push(r);
        },
      },
    );
    const got = await rates("claude-sonnet-4-5");
    expect(got?.input).not.toBe(999);
    expect(await rates("claude-sonnet-4-5")).toEqual(got);
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    expect(saves).toEqual([got!]);
  });

  it("ignores restored rates that aren't four finite numbers", async () => {
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        throw new Error("down");
      },
      () => 0,
      {
        load: async () =>
          ({
            "claude-sonnet-4-5": { input: 3, output: "x" },
            "claude-haiku-4-5": { ...SONNET, cacheRead: NaN },
          }) as never,
        save: async () => {},
      },
    );
    expect(await rates("claude-sonnet-4-5")).toBeUndefined();
    expect(await rates("claude-haiku-4-5")).toBeUndefined();
  });

  it("doesn't wait for a save that never finishes", async () => {
    const rates = bedrockRates(
      "us-east-1",
      async () => sonnet(),
      () => 0,
      {
        load: async () => undefined,
        save: () => new Promise<void>(() => {}),
      },
    );
    expect(await rates("claude-sonnet-4-5")).toBeDefined();
  });

  it("still prices when the store can't be saved to", async () => {
    const rates = bedrockRates(
      "us-east-1",
      async () => sonnet(),
      () => 0,
      {
        load: async () => undefined,
        save: async () => {
          throw new Error("denied");
        },
      },
    );
    expect(await rates("claude-sonnet-4-5")).toBeDefined();
  });

  it("reads the list once for a few hours", async () => {
    let reads = 0;
    let at = 0;
    const rates = bedrockRates(
      "us-east-1",
      async () => {
        reads++;
        return sonnet();
      },
      () => at,
    );
    await rates("claude-sonnet-4-5");
    await rates("claude-sonnet-4-5");
    expect(reads).toBe(1);
    at = 7 * 60 * 60_000;
    await rates("claude-sonnet-4-5");
    expect(reads).toBe(2);
  });
});

const SONNET: TokenRates = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

describe("pricing a usage", () => {
  it("falls back to the built-in rates for a model the list doesn't have, and calls it an estimate", async () => {
    const usage = usageOf("claude-opus-4-5", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    const priced = await priceUsage(usage, async () => undefined);
    expect(priced).toMatchObject({ costUsd: 30, estimated: true });
  });

  it("keeps the agent's own cost for a model nothing prices", async () => {
    const usage = {
      ...usageOf("gpt-5", { inputTokens: 10, outputTokens: 10 }),
      costUsd: 0.5,
    };
    expect(await priceUsage(usage, async () => undefined)).toEqual(usage);
  });

  it("prices input, output, cache write and cache read each at its own rate", async () => {
    const usage = usageOf("claude-sonnet-4-5", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });
    // 3 + 15 + 0.30 + 3.75
    expect(await priceUsage(usage, async () => SONNET)).toMatchObject({
      costUsd: 22.05,
    });
  });

  it("drops the estimate flag once it's priced, and keeps what it can't price", async () => {
    const usage: Usage = {
      ...usageOf("claude-sonnet-4-5", {
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
      costUsd: 99,
      estimated: true,
    };
    const priced = await priceUsage(usage, async () => SONNET);
    expect(priced.costUsd).toBe(3);
    expect(priced.estimated).toBeUndefined();
    // No published rate and no built-in one: the agent's figure stands.
    const other: Usage = {
      ...usageOf("gpt-5", { inputTokens: 1_000_000, outputTokens: 0 }),
      costUsd: 99,
    };
    expect(await priceUsage(other, async () => undefined)).toEqual(other);
    expect(
      await priceUsage(other, async () => {
        throw new Error("pricing API down");
      }),
    ).toEqual(other);
    expect(await priceUsage(other, undefined)).toEqual(other);
    // Rates unreadable for a Claude model: the built-in ones, as an estimate.
    expect(
      await priceUsage(usage, async () => {
        throw new Error("pricing API down");
      }),
    ).toMatchObject({ costUsd: 3, estimated: true });
  });

  it("replays a November of runs to within 5% of the provider's bill", async () => {
    // Three kinds of run, each reporting all four kinds of token. The bill
    // is what the provider charged for the same tokens: $60 input, $120
    // output, $210 cache reads and $286.88 cache writes (42% of it).
    const run = (n: number): Usage =>
      usageOf("us.anthropic.claude-sonnet-4-5", {
        inputTokens: 20_000_000 / 3 + n,
        outputTokens: 8_000_000 / 3 + n,
        cacheReadTokens: 700_000_000 / 3 + n,
        cacheWriteTokens: 76_500_000 / 3 + n,
      });
    const month = [run(0), run(0), run(0)].reduce<Usage | undefined>(
      sumUsage,
      undefined,
    )!;
    const bill = 676.88;
    const cost = (await priceUsage(month, async () => SONNET)).costUsd!;
    expect(Math.abs(cost - bill) / bill).toBeLessThan(0.05);
    // Without the cache write rate, the same tokens run 42% low.
    const withoutWrites = await priceUsage(month, async () => ({
      ...SONNET,
      cacheWrite: 0,
    }));
    expect(withoutWrites.costUsd! / bill).toBeLessThan(0.6);
  });
});

describe("counting every model call", () => {
  const reply = {
    message: { role: "assistant" as const, content: [{ text: "{}" }] },
    stopReason: "end_turn",
    usage: { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 50 },
  };
  const model = {
    modelId: "us.anthropic.claude-haiku-5-5",
    converse: async () => reply,
  };

  it("attributes each call to the org and purpose it served", async () => {
    const counted: Array<unknown> = [];
    const routed = metered(
      model,
      { org: "acme", purpose: "routing" },
      async (use, usage) => void counted.push([use, usage]),
    );
    await routed.converse({ system: "", messages: [], tools: [] });
    expect(counted).toEqual([
      [
        { org: "acme", purpose: "routing" },
        {
          inputTokens: 100,
          outputTokens: 10,
          cacheWriteTokens: 50,
          models: ["us.anthropic.claude-haiku-5-5"],
          byModel: [
            {
              model: "us.anthropic.claude-haiku-5-5",
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 50,
            },
          ],
        },
      ],
    ]);
  });

  it("answers even when it can't be counted", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const guarded = metered(
      model,
      { org: "acme", purpose: "guard_review" },
      async () => {
        throw new Error("table unavailable");
      },
      (line) => lines.push(line),
    );
    expect(
      await guarded.converse({ system: "", messages: [], tools: [] }),
    ).toBe(reply);
    expect(lines).toMatchObject([
      { msg: "kado.model_spend_failed", org: "acme", purpose: "guard_review" },
    ]);
  });
});

describe("reconciling with the bill", () => {
  it("keeps Kado's figure when it's within 5% of the bill", () => {
    const gap = dayGap(100, 104);
    expect(gap.exceeded).toBe(false);
    expect(gap.useUsd).toBe(100);
  });

  it("uses the bill when it's more than 5% above Kado's figure", () => {
    const gap = dayGap(100, 130);
    expect(gap).toMatchObject({ exceeded: true, gapUsd: 30, useUsd: 130 });
    expect(gap.gapShare).toBeCloseTo(30 / 130, 6);
  });

  it("uses Kado's figure when it's the higher one, and still records the gap", () => {
    const gap = dayGap(130, 100);
    expect(gap).toMatchObject({ exceeded: true, gapUsd: -30, useUsd: 130 });
  });

  it("is quiet when both are zero, and loud when only the bill has anything", () => {
    expect(dayGap(0, 0).exceeded).toBe(false);
    expect(dayGap(0, 12)).toMatchObject({ exceeded: true, useUsd: 12 });
  });
});
