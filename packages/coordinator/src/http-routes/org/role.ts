import { parseBody } from "../request";
import { RoleName, SetRoleRequest } from "@kado/protocol";
import type { RouteRegistry } from "../registry";
import { CoordinatorError } from "../../errors";

// An organization's roles: built-ins and the ones it set over them,
// and its models. Set here, with the CLI or a Slack proposal.
const roleName = (p: Record<string, string>) =>
  parseBody(RoleName, JSON.stringify(p.name));

export function roleRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/orgs/:owner/roles", async (_req, p) => {
    const found = await c.orgRoles(p.owner);

    const summary = {
      owner: p.owner,
      roles: found.roles.map(({ instructions, ...role }) => ({
        ...role,
        instructions: instructions.length,
      })),
      models: found.config.models,
      settings: found.config.settings,
      errors: found.errors,
    };

    return found.unreadable
      ? { ...summary, unreadable: found.unreadable }
      : summary;
  });
  routes.admin("GET", "/v1/admin/orgs/:owner/roles/:name", async (_req, p) => {
    const role = await c.roleFor(p.owner, p.name);

    if (!role) {
      throw new CoordinatorError(
        "not_found",
        `${p.owner} has no role ${p.name}`,
      );
    }

    const own = await c.getOrgRole(p.owner, p.name);

    return own
      ? {
          ...role,
          text: own.text,
          updatedAt: own.updatedAt,
          updatedBy: own.updatedBy,
        }
      : { ...role };
  });
}

export function roleWriteRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("PUT", "/v1/admin/orgs/:owner/roles/:name", async (req, p) => {
    const { text } = parseBody(SetRoleRequest, req.body);
    const record = await c.putOrgRole(p.owner, roleName(p), text, "admin");

    return record.role;
  });
  routes.admin(
    "DELETE",
    "/v1/admin/orgs/:owner/roles/:name",
    async (_req, p) => {
      if (!(await c.removeOrgRole(p.owner, roleName(p)))) {
        throw new CoordinatorError(
          "not_found",
          `${p.owner} hasn't set a role ${p.name}`,
        );
      }

      return { removed: p.name };
    },
  );
}
