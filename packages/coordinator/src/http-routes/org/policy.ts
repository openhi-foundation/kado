import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { z } from "zod";
import { FigmaWriteScope, Login } from "@kado/protocol";

export function orgPolicyRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("PUT", "/v1/admin/kado-orgs/:id/figma-write", async (req, p) =>
    c.setFigmaWrite(
      p.id,
      parseBody(z.strictObject({ scope: FigmaWriteScope.nullable() }), req.body)
        .scope,
      "admin",
    ),
  );
  routes.admin("PUT", "/v1/admin/kado-orgs/:id/admins", async (req, p) =>
    c.setKadoOrgAdmins(
      p.id,
      parseBody(
        z.strictObject({
          add: z.array(Login).optional(),
          remove: z.array(Login).optional(),
        }),
        req.body,
      ),
    ),
  );
  routes.admin("PUT", "/v1/admin/kado-orgs/:id/egress", async (req, p) =>
    c.setKadoOrgEgress(
      p.id,
      parseBody(
        z.strictObject({
          add: z.array(z.string().min(1).max(253)).max(50).optional(),
          remove: z.array(z.string().min(1).max(253)).max(50).optional(),
        }),
        req.body,
      ),
    ),
  );
}
