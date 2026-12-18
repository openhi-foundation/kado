import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str } from "../checkin-actions/input";
import { visible } from "./access";

export const listRoles = ({ github, coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "list_roles",
    description:
      "An organization's roles as Kado keeps them: the built-ins and the ones it set (source org), with what each needs, plus its models and their settings. Read this before proposing a role or models.",
    inputSchema: object({ org: str("GitHub organization") }, ["org"]),
  },
  run: async ({ org }, c) => {
    visible(github, c, String(org));
    const found = await coordinator.orgRoles(String(org));
    const own = await coordinator.getOrgModels(String(org));

    return {
      roles: found.roles.map((r) => ({
        name: r.name,
        displayName: r.displayName,
        description: r.description,
        source: r.source,
        ...(r.machine
          ? {
              size: r.size,
              agents: r.agents,
              needs: r.needs,
              ...(r.prefer && { prefer: r.prefer }),
              ...(r.cost && { cost: r.cost }),
              ...(r.image && { image: r.image }),
            }
          : { machine: false }),
        instructions: r.instructions,
      })),
      models: found.config.models,
      settings: found.config.settings,
      modelsSet: Boolean(own),
      ...(own && { modelsText: own.text }),
      ...(found.errors.length > 0 && { errors: found.errors }),
    };
  },
});
