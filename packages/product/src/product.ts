import type { AgentAdapter } from "@kado/agents";
import {
  BUILT_IN_ENGINES,
  BUILT_IN_ROLES,
  RoleDefinition,
} from "@kado/protocol";
import type { Connector, Control } from "./worker";

export * from "./worker";

/**
 * A memory provider as a product declares it. The coordinator's own type
 * (`MemoryProviderRegistration`) fits; `@kado/product-coordinator` hands
 * them over typed.
 */
export interface NamedMemoryProvider {
  readonly name: string;
}

/** A board adapter as a product declares it; the coordinator's `BoardAdapterRegistration` fits. */
export interface KindedBoardAdapter {
  readonly kind: string;
}

/** A model provider as a product declares it; the coordinator's `ModelProviderRegistration` fits. */
export interface NamedModelProvider {
  readonly name: string;
}

/** An egress control as a product declares it; the coordinator's `EgressControl` fits. */
export interface NamedEgressControl {
  readonly name: string;
}

/**
 * What a product adds to Kado. Every part is optional. The type parameters
 * are the coordinator's registration types, fixed by `@kado/product-coordinator`
 * so this package never imports the coordinator.
 */
export interface ProductDefinition<
  M extends NamedMemoryProvider = NamedMemoryProvider,
  B extends KindedBoardAdapter = KindedBoardAdapter,
  P extends NamedModelProvider = NamedModelProvider,
  A extends (event: never) => unknown = (event: never) => unknown,
  E extends NamedEgressControl = NamedEgressControl,
  R extends object = object,
> {
  readonly name: string;
  readonly roles?: ReadonlyArray<RoleDefinition>;
  readonly controls?: ReadonlyArray<Control>;
  readonly connectors?: ReadonlyArray<Connector>;
  readonly memoryProviders?: ReadonlyArray<M>;
  /** Engines (agent adapters) beside Claude Code, Codex and OpenCode. */
  readonly engines?: ReadonlyArray<AgentAdapter>;
  /** Boards beside GitHub and Slack; each delivers the updates of its own source kind. */
  readonly boardAdapters?: ReadonlyArray<B>;
  /** Model providers beside Bedrock, Anthropic and OpenAI; an installation picks one by name. */
  readonly modelProviders?: ReadonlyArray<P>;
  /** Called before every read, write and delete of memory; a throw stops the operation. */
  readonly audit?: ReadonlyArray<A>;
  /** Rules for what may leave Kado; run with `checkEgress`. */
  readonly egressControls?: ReadonlyArray<E>;
  /** Retention and forget hooks for memory. */
  readonly retention?: R;
}

export class ProductError extends Error {}

const BUILT_IN_ENGINE_SET = new Set<string>(BUILT_IN_ENGINES);

/** Source kinds Kado ships (the coordinator's `BUILT_IN_BOARD_KINDS`); a product's board adapter can't take these. */
const BUILT_IN_BOARD_KINDS: ReadonlyArray<string> = [
  "github",
  "slack",
  "teams",
  "memory",
  "log",
];

/** Model providers Kado ships (the coordinator's `BUILT_IN_MODEL_PROVIDERS`); a product's can't take these names, in any case. */
const BUILT_IN_MODEL_PROVIDERS: ReadonlyArray<string> = [
  "bedrock",
  "anthropic",
  "openai",
];

/** The memory provider Kado ships (the coordinator's `DEFAULT_MEMORY_PROVIDER`); a product can't replace it. */
const BUILT_IN_MEMORY_PROVIDER = "dynamodb";

const duplicates = (names: ReadonlyArray<string>): Array<string> =>
  names.filter((n, i) => names.indexOf(n) !== i);

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A DNS name: not a wildcard, an IP address, or a URL. */
const isPlainHostname = (host: string): boolean => {
  const h = host.trim().toLowerCase();
  return HOSTNAME.test(h) && !/^[0-9.]+$/.test(h);
};

/**
 * A product, checked: names are unique within each kind, and a product
 * can't replace what Kado ships (its built-in roles, its default memory
 * provider, its engines). Throws a `ProductError` saying what clashes.
 */
export const defineProduct = <
  M extends NamedMemoryProvider = never,
  B extends KindedBoardAdapter = never,
  P extends NamedModelProvider = never,
  A extends (event: never) => unknown = never,
  E extends NamedEgressControl = never,
  R extends object = object,
>(
  definition: ProductDefinition<M, B, P, A, E, R>,
): Product<M, B, P, A, E, R> => {
  const { name } = definition;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new ProductError(
      `product name "${name}" must be lowercase letters, digits and dashes`,
    );
  }
  // Copies, frozen, so a caller can't change the product after it's defined.
  const copy = <T>(items: ReadonlyArray<T> | undefined): ReadonlyArray<T> =>
    Object.freeze([...(items ?? [])]);
  const product = {
    name,
    roles: copy(definition.roles),
    controls: copy(definition.controls),
    connectors: copy(definition.connectors),
    memoryProviders: copy(definition.memoryProviders),
    engines: copy(definition.engines),
    boardAdapters: copy(definition.boardAdapters),
    modelProviders: copy(definition.modelProviders),
    audit: copy(definition.audit),
    egressControls: copy(definition.egressControls),
    retention: Object.freeze({ ...definition.retention }) as Readonly<R>,
  };
  const check = (kind: string, names: ReadonlyArray<string>) => {
    const dup = duplicates(names);
    if (dup.length) {
      throw new ProductError(`${name} has two ${kind} named ${dup[0]}`);
    }
  };
  check(
    "roles",
    product.roles.map((r) => r.name),
  );
  check(
    "controls",
    product.controls.map((c) => c.name),
  );
  check(
    "connectors",
    product.connectors.map((c) => c.name),
  );
  check(
    "memory providers",
    product.memoryProviders.map((m) => m.name),
  );
  check(
    "engines",
    product.engines.map((e) => e.id),
  );
  check(
    "board adapters",
    product.boardAdapters.map((b) => b.kind),
  );
  check(
    "model providers",
    product.modelProviders.map((m) => m.name),
  );
  check(
    "egress controls",
    product.egressControls.map((c) => c.name),
  );
  for (const provider of product.modelProviders) {
    if (BUILT_IN_MODEL_PROVIDERS.includes(provider.name.toLowerCase())) {
      throw new ProductError(
        `${name}'s model provider ${provider.name} would replace a Kado one; give it another name`,
      );
    }
  }
  for (const adapter of product.boardAdapters) {
    if (BUILT_IN_BOARD_KINDS.includes(adapter.kind)) {
      throw new ProductError(
        `${name}'s board adapter ${adapter.kind} would replace a Kado one; give it another kind`,
      );
    }
  }
  for (const connector of product.connectors) {
    const dup = duplicates((connector.tools ?? []).map((t) => t.name));
    if (dup.length) {
      throw new ProductError(
        `${name}'s connector ${connector.name} has two tools named ${dup[0]}`,
      );
    }
  }
  for (const connector of product.connectors) {
    for (const host of connector.egress ?? []) {
      if (!isPlainHostname(host)) {
        throw new ProductError(
          `${name}'s connector ${connector.name} egress "${host}" must be a plain hostname (no wildcard, IP address, scheme, port or path)`,
        );
      }
    }
  }
  for (const engine of product.engines) {
    if (BUILT_IN_ENGINE_SET.has(engine.id)) {
      throw new ProductError(
        `${name}'s engine ${engine.id} would replace a Kado engine; give it another id`,
      );
    }
  }
  for (const role of product.roles) {
    try {
      RoleDefinition.parse(role);
    } catch (error) {
      throw new ProductError(
        `${name}'s role ${role.name} is not valid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (BUILT_IN_ROLES.some((b) => b.name === role.name)) {
      throw new ProductError(
        `${name}'s role ${role.name} would replace a Kado built-in; give it another name`,
      );
    }
  }
  if (
    product.memoryProviders.some((m) => m.name === BUILT_IN_MEMORY_PROVIDER)
  ) {
    throw new ProductError(
      `${name} can't replace the ${BUILT_IN_MEMORY_PROVIDER} memory provider`,
    );
  }
  return Object.freeze(product);
};

export type Product<
  M extends NamedMemoryProvider = never,
  B extends KindedBoardAdapter = never,
  P extends NamedModelProvider = never,
  A extends (event: never) => unknown = never,
  E extends NamedEgressControl = never,
  R extends object = object,
> = Readonly<Required<ProductDefinition<M, B, P, A, E, R>>>;
