import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import {
  SetOrgModelsRequest,
  softwareDelivery,
  SetOrgWorkflowsRequest,
} from "@kado/protocol";

export function orgConfigRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/orgs/:owner/models", async (_req, p) => {
    const [own, found] = await Promise.all([
      c.getOrgModels(p.owner),
      c.orgRoles(p.owner),
    ]);

    return {
      owner: p.owner,
      // What Kado uses: the organization's, the built-ins filling in.
      models: found.config.models,
      settings: found.config.settings,
      ...(own
        ? {
            text: own.text,
            updatedAt: own.updatedAt,
            updatedBy: own.updatedBy,
          }
        : { builtIn: true }),
    };
  });
  routes.admin("PUT", "/v1/admin/orgs/:owner/models", async (req, p) => {
    const { text } = parseBody(SetOrgModelsRequest, req.body);
    const record = await c.putOrgModels(p.owner, text, "admin");

    return record
      ? { owner: p.owner, config: record.config }
      : { owner: p.owner, builtIn: true };
  });
}

export function workflowRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  // The organization's workflow registry and the people behind its roles.
  routes.admin("GET", "/v1/admin/orgs/:owner/workflows", async (_req, p) => {
    const own = await c.getOrgWorkflows(p.owner);

    const def = softwareDelivery({
      columns: { testing: "Testing" },
    }).definition;

    const defaultConfig = {
      workflows: [{ ...def, current: "1", holders: { reviewer: [] } }],
    };

    return own
      ? {
          owner: p.owner,
          config: own.config,
          text: own.text,
          updatedAt: own.updatedAt,
          updatedBy: own.updatedBy,
          defaultConfig,
        }
      : { owner: p.owner, builtIn: true, defaultConfig };
  });
  routes.admin("PUT", "/v1/admin/orgs/:owner/workflows", async (req, p) => {
    const { text } = parseBody(SetOrgWorkflowsRequest, req.body);
    const record = await c.putOrgWorkflows(p.owner, text, "admin");

    return record
      ? { owner: p.owner, config: record.config }
      : { owner: p.owner, builtIn: true };
  });
}
