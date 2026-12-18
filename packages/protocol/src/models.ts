import { z } from "zod";
import { ModelSize, sizeRank } from "./roles";

/**
 * How much model a request needs. Requests name a size, never a model id;
 * each runtime (a pool's agents, a laptop's) maps sizes to its own models,
 * from whichever provider it uses.
 */

/** A runtime's models for each tier; a size left out uses the agent's default. */
export const TierModels = z.partialRecord(ModelSize, z.string().min(1));
export type TierModels = z.infer<typeof TierModels>;

/** Where a model is served: Bedrock, the Anthropic API, or anything OpenAI-compatible (OpenAI, Azure, Ollama, LM Studio). */
export const ModelProvider = z.enum(["bedrock", "anthropic", "openai"]);
export type ModelProvider = z.infer<typeof ModelProvider>;

/**
 * The installation's models, set by cloud admins. The router is a small,
 * fast model that reads each message first and picks its tier. `assistant`
 * names the Bedrock models for conversation turns Kado answers itself,
 * without a machine: the medium size, or small for an organization over
 * its monthly cap.
 */
export const ModelCatalog = z
  .object({
    router: z
      .object({
        provider: ModelProvider,
        model: z.string().min(1),
        /** For OpenAI-compatible servers other than OpenAI's own. */
        baseUrl: z.url().optional(),
      })
      .strict(),
    assistant: TierModels.optional(),
  })
  .strict();
export type ModelCatalog = z.infer<typeof ModelCatalog>;

/** The lower of two sizes, for caps. */
export const capTier = (size: ModelSize, cap: ModelSize | undefined) =>
  cap && sizeRank(size) > sizeRank(cap) ? cap : size;

/** What one model call or run used, by kind of token, as the provider counted it. */
export interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/**
 * Dollars per million tokens, for each kind of token a provider reports
 * and charges for. Cache writes and reads have rates of their own: they
 * aren't fractions of the input rate.
 */
export interface TokenRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/**
 * A model's published rates, read from the provider (its pricing API
 * where it has one) for the model, region and profile in use. Undefined
 * when the provider doesn't say, so a guess never stands in for a price.
 */
export type RateLookup = (model: string) => Promise<TokenRates | undefined>;

/** What tokens cost at these rates, in dollars. */
export const costOf = (tokens: TokenCounts, rates: TokenRates): number =>
  (tokens.inputTokens * rates.input +
    tokens.outputTokens * rates.output +
    tokens.cacheReadTokens * rates.cacheRead +
    tokens.cacheWriteTokens * rates.cacheWrite) /
  1_000_000;

/**
 * Built-in rates for a Claude model the provider's pricing API doesn't
 * list, from its id as Claude Code or Bedrock reports it. List prices for
 * input and output; cache reads a tenth of input and cache writes a
 * quarter more, so a figure from here is an estimate. Undefined for a
 * model this doesn't know.
 */
export const fallbackRatesOf = (model: string): TokenRates | undefined => {
  const id = model.toLowerCase();
  const rates = (input: number, output: number): TokenRates => ({
    input,
    output,
    cacheRead: input * 0.1,
    cacheWrite: input * 1.25,
  });
  // Amazon Ergo, as Bedrock lists it (us.amazon.ergo-1.0, global.amazon.ergo-1.0).
  if (id.includes("amazon.ergo")) {
    return { input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375 };
  }
  if (id.includes("opus")) {
    // Opus 4 and 4.1 (and Claude 3 Opus) cost three times what later ones do.
    if (/3-opus/.test(id)) return rates(15, 75);
    const version = /opus-(\d+)(?:-(\d)(?!\d))?/.exec(id);
    const major = Number(version?.[1] ?? 0);
    const minor = Number(version?.[2] ?? 0);
    return major === 4 && minor <= 1 ? rates(15, 75) : rates(5, 25);
  }
  if (id.includes("sonnet")) return rates(3, 15);
  if (id.includes("haiku")) {
    if (/3-haiku/.test(id)) return rates(0.25, 1.25);
    if (/3-5-haiku/.test(id)) return rates(0.8, 4);
    return rates(1, 5);
  }
  return undefined;
};
