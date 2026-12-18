import type {
  JsonValue,
  ModelTokens as ModelUsage,
  Usage,
} from "@kado/protocol";

/** Tokens one model used, as Claude Code counts them. */
export interface ModelTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/** Each model's tokens, for the coordinator to price at the provider's rates. */
const byModelOf = (
  byModel: ReadonlyMap<string, ModelTokens>,
): Array<ModelUsage> =>
  [...byModel].slice(0, 20).map(([model, tokens]) => ({ model, ...tokens }));

/** Rounded to a hundredth of a cent, which is all a cap needs. */
const roundCents = (usd: number) => Math.round(usd * 10_000) / 10_000;

const count = (value: JsonValue | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;

/** Claude's usage object (input_tokens and so on) as token counts. */
export const tokensOf = (usage: JsonValue | undefined): ModelTokens => {
  const u = (usage ?? {}) as Record<string, JsonValue>;
  return {
    inputTokens: count(u.input_tokens ?? u.inputTokens),
    outputTokens: count(u.output_tokens ?? u.outputTokens),
    cacheReadTokens: count(u.cache_read_input_tokens ?? u.cacheReadInputTokens),
    cacheWriteTokens: count(
      u.cache_creation_input_tokens ?? u.cacheCreationInputTokens,
    ),
  };
};

const sumTokens = (a: ModelTokens, b: ModelTokens): ModelTokens => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

/** Tokens as a run's usage, without a cost. */
export const usageOfTokens = (
  tokens: ModelTokens,
  models: ReadonlyArray<string>,
): Usage => ({
  inputTokens: tokens.inputTokens,
  outputTokens: tokens.outputTokens,
  cacheReadTokens: tokens.cacheReadTokens,
  cacheWriteTokens: tokens.cacheWriteTokens,
  ...(models.length ? { models: [...models].slice(0, 20) } : {}),
});

/**
 * Usage from a run's token totals, for agents that report them without a
 * per-model breakdown: the model the run was asked for (when it says), the
 * agent's own cost when it gave one. Undefined when nothing was counted.
 */
export const usageOfCounts = (
  model: string | undefined,
  tokens: ModelTokens,
  costUsd?: number,
): Usage | undefined => {
  const counted =
    tokens.inputTokens +
    tokens.outputTokens +
    tokens.cacheReadTokens +
    tokens.cacheWriteTokens;
  if (!counted && !costUsd) return undefined;
  // A provider-qualified name ("anthropic/claude-sonnet-4-5") is priced by its model.
  const name = model?.split("/").pop() || undefined;
  return {
    ...usageOfTokens(tokens, name ? [name] : []),
    ...(costUsd ? { costUsd: roundCents(costUsd) } : {}),
    ...(name && counted
      ? { byModel: byModelOf(new Map([[name, tokens]])) }
      : {}),
  };
};

/** A run result's usage field, when any tokens were counted. */
export const usageField = (
  model: string | undefined,
  tokens: ModelTokens,
  costUsd?: number,
) => {
  const usage = usageOfCounts(model, tokens, costUsd);
  return usage ? { usage } : {};
};

/** No tokens, to add to. */
export const NO_TOKENS: ModelTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/** Two token counts together. */
export const addTokens = sumTokens;

/** A number a tool reported, or zero. */
export const countOf = count;

/**
 * Totals seen so far in a Claude Code stream, for a run that ends without
 * its result event (canceled, or stopped at its time limit). Each API
 * message can arrive as several assistant events carrying the same usage,
 * so the last one per message id counts.
 */
export class StreamUsage {
  private readonly messages = new Map<
    string,
    { model: string; tokens: ModelTokens }
  >();

  /** Note an assistant event's message usage. */
  public see(message: JsonValue | undefined): void {
    const m = (message ?? {}) as Record<string, JsonValue>;
    if (!m.usage || typeof m.model !== "string") return;
    const id =
      typeof m.id === "string" ? m.id : `anonymous-${this.messages.size}`;
    this.messages.set(id, { model: m.model, tokens: tokensOf(m.usage) });
  }

  /** What was seen, by model, for the coordinator to price; undefined when nothing was. */
  public usage(): Usage | undefined {
    const byModel = this.byModel();
    if (!byModel) return undefined;
    return {
      ...usageOfTokens([...byModel.values()].reduce(sumTokens), [
        ...byModel.keys(),
      ]),
      byModel: byModelOf(byModel),
    };
  }

  /** The tokens seen, per model. */
  public byModel(): Map<string, ModelTokens> | undefined {
    if (!this.messages.size) return undefined;
    const byModel = new Map<string, ModelTokens>();
    for (const { model, tokens } of this.messages.values()) {
      const had = byModel.get(model);
      byModel.set(model, had ? sumTokens(had, tokens) : tokens);
    }
    return byModel;
  }
}

/**
 * Claude Code's result event as usage: its own cost (`total_cost_usd`) and
 * tokens, with each model's tokens by kind from its per-model breakdown
 * (or from the stream when the event has none). The coordinator prices
 * those at the provider's rates.
 */
export const usageOfResult = (
  result: Record<string, JsonValue>,
  seen?: StreamUsage,
): Usage | undefined => {
  const reportedByModel = (result.modelUsage ?? {}) as Record<
    string,
    Record<string, JsonValue>
  >;
  const models = Object.keys(reportedByModel);
  const reported = result.total_cost_usd;
  const cost =
    typeof reported === "number" && Number.isFinite(reported) && reported >= 0
      ? roundCents(reported)
      : undefined;
  if (!result.usage && cost === undefined) return seen?.usage();
  const reportedTokens = new Map(
    models.map((m) => [m, tokensOf(reportedByModel[m])] as const),
  );
  const hasTokens = [...reportedTokens.values()].some(
    (t) => t.inputTokens + t.outputTokens > 0,
  );
  const perModel = hasTokens ? reportedTokens : seen?.byModel();
  return {
    ...usageOfTokens(tokensOf(result.usage), models),
    ...(cost !== undefined ? { costUsd: cost } : {}),
    ...(perModel?.size ? { byModel: byModelOf(perModel) } : {}),
  };
};

const mergeByModel = (
  a: ReadonlyArray<ModelUsage> = [],
  b: ReadonlyArray<ModelUsage> = [],
): Array<ModelUsage> | undefined => {
  const merged = new Map<string, ModelTokens>();
  for (const { model, ...tokens } of [...a, ...b]) {
    const had = merged.get(model);
    merged.set(model, had ? sumTokens(had, tokens) : tokens);
  }
  return merged.size ? byModelOf(merged) : undefined;
};

/**
 * Two runs' usage together, for a task whose agent ran more than once (a
 * retry on the default model, an answered question). Absent stays absent.
 */
export const addUsage = (
  a: Usage | undefined,
  b: Usage | undefined,
): Usage | undefined => {
  if (!a) return b;
  if (!b) return a;
  const sum = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const out: Record<string, unknown> = {
    costUsd: sum(a.costUsd, b.costUsd),
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    cacheReadTokens: sum(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: sum(a.cacheWriteTokens, b.cacheWriteTokens),
    models: [...new Set([...(a.models ?? []), ...(b.models ?? [])])].slice(
      0,
      20,
    ),
    byModel: mergeByModel(a.byModel, b.byModel),
    estimated: a.estimated || b.estimated || undefined,
  };
  if (typeof out.costUsd === "number") out.costUsd = roundCents(out.costUsd);
  if (!(out.models as Array<string>).length) delete out.models;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as Usage;
};
