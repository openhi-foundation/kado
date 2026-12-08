import type { ModelTokens, Usage } from "@kado/protocol";
import { roundCents } from "./pricing";

/** Each model's tokens from two usages, a model's kinds of token added together. */
const sumByModel = (
  a: ReadonlyArray<ModelTokens> = [],
  b: ReadonlyArray<ModelTokens> = [],
): Array<ModelTokens> | undefined => {
  const merged = new Map<string, ModelTokens>();
  for (const t of [...a, ...b]) {
    const had = merged.get(t.model);
    merged.set(
      t.model,
      had
        ? {
            model: t.model,
            inputTokens: had.inputTokens + t.inputTokens,
            outputTokens: had.outputTokens + t.outputTokens,
            cacheReadTokens: had.cacheReadTokens + t.cacheReadTokens,
            cacheWriteTokens: had.cacheWriteTokens + t.cacheWriteTokens,
          }
        : t,
    );
  }
  return merged.size ? [...merged.values()].slice(0, 20) : undefined;
};

/** Two usages together; absent stays absent. */
export const sumUsage = (
  a: Usage | undefined,
  b: Usage | undefined,
): Usage | undefined => {
  if (!a) return b;
  if (!b) return a;
  const sum = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const models = [...new Set([...(a.models ?? []), ...(b.models ?? [])])];
  const cost = sum(a.costUsd, b.costUsd);
  const out: Record<string, unknown> = {
    costUsd: cost === undefined ? undefined : roundCents(cost),
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    cacheReadTokens: sum(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: sum(a.cacheWriteTokens, b.cacheWriteTokens),
    models: models.length ? models.slice(0, 20) : undefined,
    byModel: sumByModel(a.byModel, b.byModel),
    estimated: a.estimated || b.estimated || undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out as Usage;
};
