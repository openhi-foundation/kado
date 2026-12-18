import { GetProductsCommand, PricingClient } from "@aws-sdk/client-pricing";
import {
  GetCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  costOf,
  fallbackRatesOf,
  type ModelTokens,
  type RateLookup,
  type TokenRates,
  type Usage,
} from "@kado/protocol";
import { z } from "zod";
import { key as tableKey } from "../table";

/**
 * Bedrock's rates for the models Kado runs, per million tokens, for when
 * the Price List API can't be read or doesn't list the model. Undefined
 * for any other model.
 */
export const bedrockFallbackRatesOf = (
  model: string,
): TokenRates | undefined => {
  const id = model.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  if (/sonnet-5-5(?!\d)/.test(id))
    return { input: 2.2, output: 11, cacheWrite: 2.75, cacheRead: 0.11 };
  if (/haiku-5-5(?!\d)/.test(id))
    return { input: 0.11, output: 0.55, cacheWrite: 0.1375, cacheRead: 0.011 };
  if (/ergo-1-0(?!\d)/.test(id))
    return { input: 1.1, output: 3.3, cacheWrite: 1.375, cacheRead: 0.033 };
  return undefined;
};

/** Rounded to a hundredth of a cent, which is all a cap needs. */
export const roundCents = (usd: number) => Math.round(usd * 10_000) / 10_000;

/**
 * Price a usage at the provider's published rates, each kind of token at
 * its own: input, output, cache write and cache read. A model the
 * provider's pricing API doesn't give a rate for is priced from the
 * built-in Bedrock rates, then from Anthropic's list prices, and the
 * list-price figure is flagged as an estimate. Usage that names no model
 * is priced as the model the run was asked for (`runModel`), flagged as
 * an estimate; with neither, or a model nothing prices, it keeps the
 * cost it came with.
 */
export const priceUsage = async (
  usage: Usage,
  rates: RateLookup | undefined,
  runModel?: string,
): Promise<Usage> => {
  let byModel = usage.byModel;
  let estimated = false;
  if (!byModel?.length) {
    const counted =
      (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (!runModel || !counted) return usage;
    estimated = true;
    byModel = [
      {
        model: runModel,
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      },
    ];
  }
  let total = 0;
  for (const tokens of byModel) {
    let rate = await rates?.(tokens.model).catch(() => undefined);
    if (!rate) rate = bedrockFallbackRatesOf(tokens.model);
    if (!rate) {
      rate = fallbackRatesOf(tokens.model);
      estimated = true;
    }
    if (!rate) return usage;
    total += costOf(tokens, rate);
  }
  const { estimated: _estimated, ...rest } = usage;
  return {
    ...rest,
    costUsd: roundCents(total),
    ...(estimated ? { estimated } : {}),
  };
};

/** One model call's tokens as usage, for pricing; its cost is the provider's rates' to say. */
export const usageOf = (
  modelId: string | undefined,
  tokens: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  },
): Usage => {
  const read = tokens.cacheReadTokens ?? 0;
  const write = tokens.cacheWriteTokens ?? 0;
  const byModel: ModelTokens | undefined = modelId
    ? {
        model: modelId,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadTokens: read,
        cacheWriteTokens: write,
      }
    : undefined;
  return {
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    ...(read ? { cacheReadTokens: read } : {}),
    ...(write ? { cacheWriteTokens: write } : {}),
    ...(modelId ? { models: [modelId] } : {}),
    ...(byModel ? { byModel: [byModel] } : {}),
  };
};

/* ------------------------------------------------------------------------ */
/* Bedrock's rates, from the AWS Price List API                              */
/* ------------------------------------------------------------------------ */

/** A product the Price List API returns: attributes and its on-demand terms. */
export const PriceListProduct = z.object({
  product: z
    .object({ attributes: z.record(z.string(), z.string()).optional() })
    .optional(),
  terms: z
    .object({
      OnDemand: z
        .record(
          z.string(),
          z.object({
            priceDimensions: z
              .record(
                z.string(),
                z.object({
                  unit: z.string().optional(),
                  pricePerUnit: z.record(z.string(), z.string()).optional(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
export type PriceListProduct = z.infer<typeof PriceListProduct>;

/**
 * A model's family and version, from a Bedrock model id or a Price List
 * model name: "us.anthropic.claude-sonnet-5-5-v1:0" and "Claude Sonnet
 * 5.5" are both "sonnet 5.5"; "claude-3-5-haiku" and "Claude 3.5 Haiku"
 * both "haiku 3.5". Whole versions only, so 5 and 5.5 never match.
 */
const modelKeyOf = (text: string): string | undefined => {
  const words = text
    .toLowerCase()
    .replace(/^(us|eu|apac|global|jp|au)\./, "")
    .replace(/^[a-z]+\./, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/-latest$/, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const version = words.filter((w) => /^\d{1,2}$/.test(w)).join(".");
  const family = words.filter(
    (w) =>
      !/^\d+$/.test(w) &&
      !["claude", "anthropic", "amazon", "bedrock", "edition"].includes(w),
  )[0];
  return family ? `${family} ${version}` : undefined;
};

/** A model id's inference profile prefix: "us", "eu", "global", or none. */
const profileOf = (model: string) =>
  /^(us|eu|apac|global|jp|au)\./.exec(model.toLowerCase())?.[1];

/** Which kind of token a price list entry is for. */
const kindOf = (
  attributes: Record<string, string>,
): keyof TokenRates | undefined => {
  const what = `${attributes.inferenceType ?? ""} ${attributes.usagetype ?? ""}`
    .toLowerCase()
    .replace(/[-_]/g, " ");
  if (what.includes("cache")) {
    if (/(write|creation)/.test(what)) return "cacheWrite";
    if (/read/.test(what)) return "cacheRead";
    return undefined;
  }
  if (what.includes("output")) return "output";
  if (what.includes("input")) return "input";
  return undefined;
};

/**
 * What marks an entry as something other than standard on-demand tokens:
 * the long context tier, the one hour cache write, batch, provisioned
 * throughput (priced per model unit or "1M TPM Hour"), and the latency
 * and priority tiers. Those cost differently and aren't what a Kado call
 * is billed at.
 */
const NOT_STANDARD =
  /\blong ctx\b|\blong context\b|1 ?h|\bbatch\b|\bprovisioned\b|\btpm\b|\bmodel units?\b|\bcommitment\b|\blatency\b|\bpriority\b|\bflex\b|\breserved\b/;

/** Whether a product is the standard on-demand price of a kind of token. */
const isStandard = (
  attributes: Record<string, string>,
  unit: string,
): boolean => {
  if (attributes.feature && !/on[- ]?demand/i.test(attributes.feature)) {
    return false;
  }
  const text = [...Object.values(attributes), unit]
    .join(" ")
    .toLowerCase()
    .replace(/[-_]/g, " ");
  return /token/.test(unit.toLowerCase()) && !NOT_STANDARD.test(text);
};

/**
 * A model's rates from Price List products: the entries naming the model
 * in the region, a rate for each kind of token, per million. A model
 * served through a global profile uses the global entries, any other the
 * regional ones. Undefined unless the products give all four kinds.
 */
export const ratesFromProducts = (
  model: string,
  products: ReadonlyArray<PriceListProduct>,
): TokenRates | undefined => {
  const want = modelKeyOf(model);
  if (!want) return undefined;
  const global = profileOf(model) === "global";
  const found: Partial<Record<keyof TokenRates, number>> = {};
  for (const entry of products) {
    const attributes = entry.product?.attributes ?? {};
    if (modelKeyOf(attributes.model ?? attributes.servicename ?? "") !== want) {
      continue;
    }
    if (/global/i.test(attributes.usagetype ?? "") !== global) continue;
    const kind = kindOf(attributes);
    if (!kind) continue;
    for (const term of Object.values(entry.terms?.OnDemand ?? {})) {
      for (const dimension of Object.values(term.priceDimensions ?? {})) {
        const usd = Number(dimension.pricePerUnit?.USD);
        if (!Number.isFinite(usd) || usd <= 0) continue;
        const unit = (dimension.unit ?? "").toLowerCase();
        if (!isStandard(attributes, unit)) continue;
        found[kind] = unit.includes("1m")
          ? usd
          : unit.includes("1k")
            ? usd * 1000
            : usd * 1_000_000;
      }
    }
  }
  const { input, output, cacheRead, cacheWrite } = found;
  return input !== undefined &&
    output !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
    ? { input, output, cacheRead, cacheWrite }
    : undefined;
};

/** Reads Price List products for a region, one page at a time. */
export type ProductSource = (
  region: string,
) => Promise<ReadonlyArray<PriceListProduct>>;

/** Bedrock's third-party foundation models in the AWS Price List API. */
export const priceListProducts =
  (
    client: PricingClient = new PricingClient({ region: "us-east-1" }),
  ): ProductSource =>
  async (region) => {
    const out: Array<PriceListProduct> = [];
    let next: string | undefined;
    do {
      const page = await client.send(
        new GetProductsCommand({
          ServiceCode: "AmazonBedrockFoundationModels",
          Filters: [
            { Type: "TERM_MATCH", Field: "regionCode", Value: region },
            { Type: "TERM_MATCH", Field: "provider", Value: "Anthropic" },
          ],
          NextToken: next,
          MaxResults: 100,
        }),
      );
      for (const item of page.PriceList ?? []) {
        out.push(
          typeof item === "string"
            ? PriceListProduct.parse(JSON.parse(item))
            : PriceListProduct.parse(item),
        );
      }
      next = page.NextToken;
    } while (next);
    return out;
  };

const sameRates = (a: TokenRates | undefined, b: TokenRates) =>
  !!a &&
  (Object.keys(b) as Array<keyof TokenRates>).every((k) => a[k] === b[k]) &&
  (Object.keys(a) as Array<keyof TokenRates>).every((k) => a[k] === b[k]);

/** The wait after a failed read, doubled for each failure in a row up to the cap. */
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;

/** How long published rates are kept before they're read again. */
const RATES_TTL_MS = 6 * 60 * 60_000;

/** Whether a stored value is four finite, positive rates, safe to price with. */
const isTokenRates = (value: unknown): value is TokenRates => {
  if (!value || typeof value !== "object") return false;
  const rates = value as Record<string, unknown>;
  return (["input", "output", "cacheRead", "cacheWrite"] as const).every(
    (k) =>
      typeof rates[k] === "number" &&
      Number.isFinite(rates[k]) &&
      (rates[k] as number) > 0,
  );
};

/** Where the last good rates are kept so they outlive a cold start. */
export interface RatesStore {
  load(region: string): Promise<Record<string, TokenRates> | undefined>;
  /** Saves one model's rates, leaving every other model's as they are. */
  save(region: string, model: string, rates: TokenRates): Promise<void>;
}

/** The last good rates in the coordinator's table. */
export class DynamoRatesStore implements RatesStore {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  public async load(region: string) {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: tableKey.bedrockRates(region),
      }),
    );
    const stored: unknown = Item?.rates;
    if (!stored || typeof stored !== "object") return undefined;
    // A malformed entry is dropped, not trusted, so it can't yield NaN costs.
    return Object.fromEntries(
      Object.entries(stored).filter(([, rates]) => isTokenRates(rates)),
    ) as Record<string, TokenRates>;
  }

  public async save(region: string, model: string, rates: TokenRates) {
    const Key = tableKey.bedrockRates(region);
    // Create the map if it's absent, then set the one model in it, so
    // containers saving different models never overwrite each other.
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key,
        UpdateExpression: "SET #rates = if_not_exists(#rates, :empty)",
        ExpressionAttributeNames: { "#rates": "rates" },
        ExpressionAttributeValues: { ":empty": {} },
      }),
    );
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key,
        UpdateExpression: "SET #rates.#model = :rates",
        ExpressionAttributeNames: { "#rates": "rates", "#model": model },
        ExpressionAttributeValues: { ":rates": rates },
      }),
    );
  }
}

/**
 * Bedrock's published rates for a model, from the Price List API for the
 * region Kado runs in, kept for a few hours. Rates are never hard-coded;
 * only rates the Price List gave, saved by a `store`, are read back. When the API can't be read or doesn't list the model, the
 * last rates it gave for that model stand, and a model it never gave
 * has none (the caller's own fallbacks price it). With a `store`, the
 * last good rates are saved as they change and read back after a cold
 * start, so an outage then doesn't drop a model to list prices.
 */
export const bedrockRates = (
  region: string,
  products: ProductSource = priceListProducts(),
  now: () => number = Date.now,
  store?: RatesStore,
): RateLookup => {
  let cached: { at: number; products: ReadonlyArray<PriceListProduct> };
  const lastGood = new Map<string, TokenRates>();
  let failures = 0;
  let retryAt = 0;
  let restoring: Promise<void> | undefined = store
    ? undefined
    : Promise.resolve();
  return async (model) => {
    // One load shared by every lookup; a failed one is tried again next time.
    restoring ??= (async () => {
      for (const [id, rates] of Object.entries(
        (await store?.load(region)) ?? {},
      )) {
        if (!lastGood.has(id) && isTokenRates(rates)) lastGood.set(id, rates);
      }
    })().catch((error: unknown) => {
      restoring = undefined;
      console.warn("Saved Bedrock rates could not be read", error);
    });
    await restoring;
    if ((!cached || now() - cached.at > RATES_TTL_MS) && now() >= retryAt) {
      try {
        cached = { at: now(), products: await products(region) };
        failures = 0;
      } catch {
        // Back off while it keeps failing, and keep what was last read.
        failures += 1;
        retryAt =
          now() + Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
      }
    }
    if (!cached) return lastGood.get(model);
    const rates = ratesFromProducts(model, cached.products);
    if (rates && !sameRates(lastGood.get(model), rates)) {
      lastGood.set(model, rates);
      // Not awaited: a slow or failing save never delays or fails a lookup.
      // Keeping them in memory still serves this container.
      void Promise.resolve()
        .then(() => store?.save(region, model, rates))
        .catch((error: unknown) => {
          console.warn("Bedrock rates could not be saved", error);
        });
    }
    return rates ?? lastGood.get(model);
  };
};
