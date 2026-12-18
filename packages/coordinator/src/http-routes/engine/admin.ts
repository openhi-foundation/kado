import type { RouterOptions } from "../../router";
import type { EngineCards } from "../../engine-cards";
import { CoordinatorError } from "../../errors";
import { KadoOrgId } from "@kado/protocol";
import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { z } from "zod";
import { present, OutcomeRequest } from "../../engine-cards";

export const need = (options: RouterOptions): EngineCards => {
  const cards = options.engine;

  if (!cards) {
    throw new CoordinatorError(
      "not_found",
      "outside engines are not set up on this installation",
    );
  }

  return cards;
};

const org = (id: string) => {
  const parsed = KadoOrgId.safeParse(id);

  if (!parsed.success) {
    throw new CoordinatorError("bad_request", "not a Kado org id");
  }

  return parsed.data;
};

export function engineAdminRoutes(routes: RouteRegistry) {
  const { options } = routes;
  // Connecting an engine: the token is returned once.
  routes.admin("POST", "/v1/admin/kado-orgs/:id/engines", async (req, p) => {
    const { name } = parseBody(
      z.object({ name: z.string().regex(/^[\w.-]{1,60}$/) }),
      req.body,
    );

    const { id, token } = await need(options).connect(org(p.id), name);

    return { id, name, org: org(p.id), token };
  });
  routes.admin(
    "DELETE",
    "/v1/admin/kado-orgs/:id/engines/:engine",
    async (_req, p) => {
      await need(options).revoke(org(p.id), p.engine);

      return { revoked: true };
    },
  );
  // Kado records how a card's work was decided.
  routes.admin(
    "POST",
    "/v1/admin/kado-orgs/:id/engine-cards/:card/outcome",
    async (req, p) =>
      present(
        await need(options).decide(
          org(p.id),
          p.card,
          parseBody(OutcomeRequest, req.body),
        ),
      ),
  );
}
