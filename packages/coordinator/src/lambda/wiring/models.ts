import type { ModelCatalog } from "@kado/protocol";
import type { ChatModel } from "../../assistant";
import { CoordinatorError } from "../../errors";
import type { ModelKeys } from "../../models";
import { resolveChatModel } from "../../models";
import { ModelProviderRegistry } from "../../regulated";
import type { ModelProviderRegistration } from "../../regulated";

let modelProviderRegistry: ModelProviderRegistry | undefined;

let modelProtectedData: boolean | undefined;

/**
 * Product-supplied model providers resolved beside Kado's built-ins; install
 * before handling traffic. `protectedData` is passed explicitly when routing
 * through the registry.
 */
export const installModelProviders = (
  providers: ReadonlyArray<ModelProviderRegistration> | undefined,
  options: { readonly protectedData?: boolean } = {},
): void => {
  modelProviderRegistry = providers
    ? new ModelProviderRegistry(providers)
    : undefined;
  modelProtectedData = providers ? options.protectedData : undefined;
};

const isModelProtectedData = (env: NodeJS.ProcessEnv = process.env): boolean =>
  modelProtectedData ?? env.KADO_PROTECTED_DATA === "1";

/**
 * Returns the optional router model when available, swallowing non-policy
 * setup errors while letting `CoordinatorError` policy/provider failures
 * fail closed.
 */
export const resolveOptionalRouter = async (
  load: () => Promise<ChatModel>,
): Promise<ChatModel | undefined> => {
  try {
    return await load();
  } catch (error) {
    if (error instanceof CoordinatorError) {
      throw error;
    }

    return undefined;
  }
};

/** Claude's tiers on Bedrock for turns Kado answers itself, until the catalog names them. */
const ASSISTANT_MODELS = {
  small: "us.anthropic.claude-haiku-5-5",
  medium: process.env.KADO_ASSISTANT_MODEL ?? "us.anthropic.claude-sonnet-5-5",
} as const;

type ModelOptions = {
  readonly role: "router" | "assistant" | "lead";
  readonly catalog?: ModelCatalog;
  readonly keys: ModelKeys;
  readonly tier?: "small" | "medium";
  readonly env?: NodeJS.ProcessEnv;
};

const routerProvider = (
  env: NodeJS.ProcessEnv,
  router?: ModelCatalog["router"],
) => env.KADO_ROUTER_PROVIDER || router?.provider || "bedrock";

const routerOptions = (
  env: NodeJS.ProcessEnv,
  router?: ModelCatalog["router"],
) => ({
  provider: routerProvider(env, router),
  model: router?.model ?? env.KADO_ROUTER_MODEL ?? ASSISTANT_MODELS.small,
  baseUrl: routerBaseUrl(env, router),
});

const routerBaseUrl = (
  env: NodeJS.ProcessEnv,
  router?: ModelCatalog["router"],
) =>
  env.KADO_ROUTER_PROVIDER
    ? env.KADO_ROUTER_BASE_URL || undefined
    : router?.baseUrl;

const toolOptions = (args: ModelOptions, env: NodeJS.ProcessEnv) => ({
  provider: env.KADO_ASSISTANT_PROVIDER || "bedrock",
  baseUrl: env.KADO_ASSISTANT_BASE_URL || undefined,
  model: toolModelId(args, env),
});

const toolModelId = (args: ModelOptions, env: NodeJS.ProcessEnv) =>
  args.role === "lead"
    ? (args.catalog?.assistant?.large ?? "us.anthropic.claude-opus-5-5")
    : assistantId(args, env);

const assistantId = ({ catalog, tier }: ModelOptions, env: NodeJS.ProcessEnv) =>
  catalog?.assistant?.[tier ?? "medium"] ?? assistantDefault(tier, env);

const assistantDefault = (
  tier: ModelOptions["tier"],
  env: NodeJS.ProcessEnv,
) =>
  tier === "small"
    ? ASSISTANT_MODELS.small
    : (env.KADO_ASSISTANT_MODEL ?? ASSISTANT_MODELS.medium);

/**
 * Resolves the router, assistant, or lead model through Kado's built-ins or
 * the installed `ModelProviderRegistry`. Tool-capable paths (`assistant`,
 * `lead`) reject text-only built-in providers fail-closed.
 */
export const resolveRuntimeModel = (args: ModelOptions): ChatModel => {
  const env = args.env ?? process.env;
  const protectedData = isModelProtectedData(env);

  if (args.role === "router") {
    return resolveChatModel({
      ...routerOptions(env, args.catalog?.router),
      keys: args.keys,
      registry: modelProviderRegistry,
      protectedData,
      requireTools: false,
    });
  }

  return resolveChatModel({
    ...toolOptions(args, env),
    keys: args.keys,
    registry: modelProviderRegistry,
    protectedData,
    maxTokens: 4_000,
    requireTools: true,
  });
};
