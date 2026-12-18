import { turnInstructions } from "../../assistant";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { reviewAction } from "../../guard/reviewer";
import { orgOf } from "../../budget";
import { metered, ModelKeys } from "../../models";
import type { ModelUse } from "../../models";
import type { RuntimeStore } from "./store";
import { resolveOptionalRouter, resolveRuntimeModel } from "./models";

/** API keys for model providers other than Bedrock, from `kado models keys`. */
const getModelKeys = async (): Promise<ModelKeys> => {
  const arn = process.env.KADO_MODEL_KEYS_SECRET_ARN;

  if (!arn) {
    return {};
  }

  const result = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: arn }),
  );

  return ModelKeys.parse(JSON.parse(result.SecretString ?? "{}"));
};

export class RuntimeModels {
  constructor(private readonly store: RuntimeStore) {}

  /** An organization's roles, as Kado keeps them, for the router to pick from. */
  public readonly orgRoles = async (owner: string) =>
    (await this.store.getCoordinator().orgRoles(owner)).roles;

  public readonly optionalRouter = (use: ModelUse) =>
    resolveOptionalRouter(() => this.getRouter(use));

  public routing() {
    return {
      router: this.optionalRouter,
      roles: this.orgRoles,
      instructions: turnInstructions(this.store.getCoordinator()),
    };
  }

  /** The router: the catalog's model, or Haiku on Bedrock until one is set. */
  private readonly getRouter = async (use: ModelUse) => {
    const catalog = await this.store.getCoordinator().getModelCatalog();

    return metered(
      resolveRuntimeModel({
        role: "router",
        catalog,
        keys: await getModelKeys(),
      }),
      use,
      (u, usage) =>
        this.store.getCoordinator().countModelCall(u.org, u.purpose, usage),
    );
  };

  /** The model for a turn Kado answers in the coordinator. */
  public readonly assistantModel = async (tier: "small" | "medium") =>
    resolveRuntimeModel({
      role: "assistant",
      catalog: await this.store.getCoordinator().getModelCatalog(),
      keys: await getModelKeys(),
      tier,
    });

  /** The catalog's large model for the Lead; Opus on Bedrock until one is set. */
  public readonly leadModel = async () =>
    resolveRuntimeModel({
      role: "lead",
      catalog: await this.store.getCoordinator().getModelCatalog(),
      keys: await getModelKeys(),
    });

  /**
   * The guard's reviewer for an agent's own tool calls: the router's small
   * model judges what the worker's rules sent it.
   */
  public readonly getGuardReviewer =
    () =>
    async (
      assignment: {
        readonly instructions: string;
        readonly repository: string;
      },
      request: { tool: string; input: string; why: string },
    ) =>
      reviewAction(
        await this.optionalRouter({
          org: orgOf(assignment.repository),
          purpose: "guard_review",
        }),
        {
          request: assignment.instructions,
          tool: request.tool,
          input: request.input,
          why: request.why,
        },
      );
}
