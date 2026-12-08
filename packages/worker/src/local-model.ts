import type { LocalModel } from "@kado/agents";
import type { LocalModelStatus } from "@kado/protocol";
import type { LocalModelConfig, WorkerConfig } from "./config";

/** The agent local work runs with, and its local model, if this machine has one. */
export const localModelOf = (
  config: Pick<WorkerConfig, "localModels" | "localAgent">,
  env: Record<string, string | undefined> = process.env,
): { agent: string; model: LocalModel } | undefined => {
  const models = config.localModels ?? {};
  const agent =
    config.localAgent ??
    (models.opencode ? "opencode" : Object.keys(models)[0]);
  const found: LocalModelConfig | undefined = agent ? models[agent] : undefined;
  if (!agent || !found?.baseUrl || !found.model) return undefined;
  const apiKey = found.apiKeyEnv ? env[found.apiKeyEnv] : undefined;
  return {
    agent,
    model: {
      baseUrl: found.baseUrl,
      model: found.model,
      api: found.api ?? (agent === "claude" ? "anthropic" : "openai"),
      ...(apiKey ? { apiKey } : {}),
    },
  };
};

/** Where a server lists its models: `/models` under an OpenAI base URL, `/v1/models` for Anthropic's. */
export const modelsUrl = (model: LocalModel): string => {
  const base = model.baseUrl.replace(/\/+$/, "");
  return model.api === "anthropic" && !/\/v1$/.test(base)
    ? `${base}/v1/models`
    : `${base}/models`;
};

/**
 * Whether the local server answers and has the model: both APIs list
 * models as `{ data: [{ id }] }`.
 */
export const checkLocalModel = async (
  agent: string,
  model: LocalModel,
  fetcher: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<LocalModelStatus> => {
  const base = { agent, model: model.model };
  try {
    const response = await fetcher(modelsUrl(model), {
      headers: model.apiKey
        ? {
            authorization: `Bearer ${model.apiKey}`,
            "x-api-key": model.apiKey,
          }
        : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return {
        ...base,
        available: false,
        detail: `the server at ${model.baseUrl} answered ${response.status}`,
      };
    }
    const body = (await response.json()) as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ name?: unknown; model?: unknown }>;
    };
    const ids = [
      ...(body.data ?? []).map((m) => String(m.id ?? "")),
      ...(body.models ?? []).flatMap((m) => [
        String(m.name ?? ""),
        String(m.model ?? ""),
      ]),
    ];
    return ids.includes(model.model)
      ? { ...base, available: true }
      : {
          ...base,
          available: false,
          detail: `the server at ${model.baseUrl} doesn't have ${model.model}`,
        };
  } catch (error) {
    return {
      ...base,
      available: false,
      detail:
        `the server at ${model.baseUrl} didn't answer (${error instanceof Error ? error.message : String(error)})`.slice(
          0,
          500,
        ),
    };
  }
};
