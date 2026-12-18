import type { RouteRegistry } from "../registry";
import { CoordinatorError } from "../../errors";
import { parseBody } from "../request";
import { BoardName, BoardSettings, ModelCatalog } from "@kado/protocol";

export function catalogRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/boards", async () => ({
    boards: await c.listBoards(),
  }));
  routes.admin("PUT", "/v1/admin/boards/:owner/:number", async (req, p) => {
    if (!options.boards) {
      throw new CoordinatorError(
        "bad_request",
        "GitHub is not connected; run kado connect github",
      );
    }

    return options.boards.set(
      parseBody(BoardName, JSON.stringify(`${p.owner}/${p.number}`)),
      parseBody(BoardSettings, req.body),
    );
  });
  routes.admin("DELETE", "/v1/admin/boards/:owner/:number", async (_req, p) => {
    await c.removeBoard(`${p.owner}/${p.number}`);

    return { removed: `${p.owner}/${p.number}` };
  });

  routes.admin("GET", "/v1/admin/models", async () => ({
    catalog: (await c.getModelCatalog()) ?? null,
  }));
  routes.admin("PUT", "/v1/admin/models", async (req) =>
    c.putModelCatalog(parseBody(ModelCatalog, req.body)),
  );
}
