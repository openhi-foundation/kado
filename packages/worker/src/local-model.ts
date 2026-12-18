import type { LocalModel } from "@kado/agents";
import type { LocalModelStatus } from "@kado/protocol";
import { z } from "zod";
import type { LocalModelConfig, WorkerConfig } from "./config";

const ModelList = z.object({
  data: z.array(z.object({ id: z.string().nullish() })).nullish(),
  models: z
    .array(
      z.object({
        name: z.string().nullish(),
        model: z.string().nullish(),
      }),
    )
    .nullish(),
});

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

export type LocalModelListResult =
  | { readonly ok: true; readonly models: Array<string> }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly unauthorized?: boolean;
      readonly detail: string;
    };

/**
 * Fetches model ids from a local OpenAI-compatible or Ollama `/models` URL.
 * Supports `{ data: [{ id }] }` and `{ models: [{ name, model }] }`.
 */
export const listLocalModels = async (
  url: string,
  options: {
    readonly apiKey?: string;
    readonly fetcher?: typeof fetch;
    readonly timeoutMs?: number;
  } = {},
): Promise<LocalModelListResult> => {
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, {
      redirect: options.apiKey ? "error" : "follow",
      headers: options.apiKey
        ? {
            authorization: `Bearer ${options.apiKey}`,
            "x-api-key": options.apiKey,
          }
        : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: response.status,
        unauthorized: true,
        detail: `answered ${response.status}`,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        detail: `answered ${response.status}`,
      };
    }
    const body = ModelList.parse(await response.json());
    const models = [
      ...new Set(
        [
          ...(body.data ?? []).map((m) => m.id ?? ""),
          ...(body.models ?? []).flatMap((m) => [m.name ?? "", m.model ?? ""]),
        ].filter(Boolean),
      ),
    ];
    return { ok: true, models };
  } catch (error) {
    return {
      ok: false,
      detail: `didn't answer (${error instanceof Error ? error.message : String(error)})`,
    };
  }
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
  const listed = await listLocalModels(modelsUrl(model), {
    apiKey: model.apiKey,
    fetcher,
    timeoutMs,
  });
  if (!listed.ok) {
    return {
      ...base,
      available: false,
      detail: `the server at ${model.baseUrl} ${listed.detail}`.slice(0, 500),
    };
  }
  return listed.models.includes(model.model)
    ? { ...base, available: true }
    : {
        ...base,
        available: false,
        detail: `the server at ${model.baseUrl} doesn't have ${model.model}`,
      };
};
