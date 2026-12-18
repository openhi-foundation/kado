// The coordinator's half of a product. A worker never imports this package.
import type {
  AuditHook,
  BoardAdapterRegistration,
  CoordinatorOptions,
  EgressControl,
  MemoryPolicy,
  MemoryProviderRegistration,
  ModelProviderRegistration,
  RetentionHook,
} from "@kado/coordinator";
import type { Product } from "@kado/product";

/** A product with the coordinator's registration types filled in. */
export type CoordinatorProduct = Product<
  MemoryProviderRegistration,
  BoardAdapterRegistration,
  ModelProviderRegistration,
  AuditHook,
  EgressControl,
  RetentionHook
>;

const composeAuditHooks = (
  hooks: ReadonlyArray<AuditHook>,
): AuditHook | undefined => {
  if (!hooks.length) {
    return undefined;
  }

  return async (event) => {
    for (const hook of hooks) {
      await hook(event);
    }
  };
};

/** The coordinator options a product contributes; spread them into the ones you pass. */
export const coordinatorOptionsOf = (
  product: CoordinatorProduct,
): Pick<CoordinatorOptions, "productRoles" | "audit"> => {
  const audit = composeAuditHooks(product.audit);

  return audit
    ? { productRoles: product.roles, audit }
    : { productRoles: product.roles };
};

/** The extra memory providers to pass to `routedMemory`. */
export const memoryProvidersOf = (
  product: CoordinatorProduct,
): ReadonlyArray<MemoryProviderRegistration> => product.memoryProviders;

/** The board adapters to pass as `boardAdapters` (local server) or `installBoardAdapters` (Lambda). */
export const boardAdaptersOf = (
  product: CoordinatorProduct,
): ReadonlyArray<BoardAdapterRegistration> => product.boardAdapters;

/** The model providers to build a `ModelProviderRegistry` from. */
export const modelProvidersOf = (
  product: CoordinatorProduct,
): ReadonlyArray<ModelProviderRegistration> => product.modelProviders;

/**
 * The policy to pass to `routedMemory`: the product's audit hooks (all run,
 * in order) and retention. Add `protectedOwner` to mark whose data is protected.
 */
export const memoryPolicyOf = (
  product: CoordinatorProduct,
  protectedOwner?: MemoryPolicy["protectedOwner"],
  extra: Pick<
    MemoryPolicy,
    "defaultProtectedData" | "onForgetFollowUpError"
  > = {},
): MemoryPolicy => ({
  protectedOwner,
  defaultProtectedData: extra.defaultProtectedData,
  onForgetFollowUpError: extra.onForgetFollowUpError,
  audit: composeAuditHooks(product.audit),
  retention: product.retention,
});

/** The egress controls to pass to `checkEgress`. */
export const egressControlsOf = (
  product: CoordinatorProduct,
): ReadonlyArray<EgressControl> => product.egressControls;
