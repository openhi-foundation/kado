import type { RouteRegistry } from "../registry";
import { CoordinatorError } from "../../errors";
import { owner, parseBody } from "../request";
import { SetSecretRequest } from "@kado/protocol";
import { secretName } from "../../secrets";
/**
 * Logins QA runs may use: operators set, list and delete them. Listing
 * shows names, fields and dates, never values.
 */

export function secretRoutes(routes: RouteRegistry) {
  const { options } = routes;

  const store = () => {
    if (!options.secrets) {
      throw new CoordinatorError("not_found", "secrets are not set up");
    }

    return options.secrets;
  };

  routes.admin("GET", "/v1/admin/orgs/:owner/secrets", async (_req, p) => ({
    secrets: await store().list(owner(p)),
  }));
  routes.admin("PUT", "/v1/admin/orgs/:owner/secrets/:name", async (req, p) => {
    const body = parseBody(SetSecretRequest, req.body);

    const fields = { fields: body.fields, createdBy: "operator" };

    return store().set(
      owner(p),
      secretName(p.name),
      body.description ? { description: body.description, ...fields } : fields,
    );
  });
  routes.admin(
    "DELETE",
    "/v1/admin/orgs/:owner/secrets/:name",
    async (_req, p) => {
      const name = secretName(p.name);

      if (!(await store().remove(owner(p), name))) {
        throw new CoordinatorError("not_found", `no secret ${name}`);
      }

      return { removed: name };
    },
  );
}
