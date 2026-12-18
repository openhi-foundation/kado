// What a worker needs from a product. Nothing here may import the
// coordinator package: the worker must not depend on it.
import type { AdapterRegistry, AgentAdapter, AgentsConfig } from "@kado/agents";
import { createRegistry } from "@kado/agents";

export {
  BUILT_IN_ENGINES,
  SWE_TREE_ROOT_SKIP_DIRS,
  SWE_TREE_SKIP_DIRS,
  SWE_VERIFY_COMMAND_PATTERNS,
  checkEgress,
  connectorToolName,
  egressHostsOf,
  readToolsOf,
  runControls,
  writeToolsOf,
} from "@kado/protocol";
export type {
  Connector,
  ConnectorTool,
  Control,
  ControlAction,
  ControlVerdict,
  EgressControl,
  EgressRequest,
  EgressVerdict,
} from "@kado/protocol";

/** Kado's engines and the product's, for a worker. An engine can't reuse a first-party id. */
export const engineRegistryOf = (
  product: { readonly engines: ReadonlyArray<AgentAdapter> },
  config: AgentsConfig = {},
  options: { includeFake?: boolean } = {},
): AdapterRegistry => {
  const registry = createRegistry(config, options);
  for (const engine of product.engines) registry.register(engine);
  return registry;
};
