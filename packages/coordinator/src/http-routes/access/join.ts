import { CoordinatorError } from "../../errors";
import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { JoinRequestBody, ApproveJoinBody } from "@kado/protocol";

const decision = (value: string): boolean => {
  if (value === "approve") {
    return true;
  }

  if (value === "deny") {
    return false;
  }

  throw new CoordinatorError("not_found", "no such route");
};

export function joinRoutes(routes: RouteRegistry) {
  routes.person("GET", "/v1/me/pools", async (session) => ({
    pools: await routes.access().pools(session.login),
  }));
  routes.person("POST", "/v1/me/workers", async (session, req) =>
    routes.access().join(session.login, parseBody(JoinRequestBody, req.body)),
  );
  routes.person("GET", "/v1/me/join-requests/:id", async (session, _req, p) =>
    routes.access().requestStatus(session.login, p.id),
  );
  routes.person("GET", "/v1/me/join-requests", async (session) => ({
    requests: await routes.access().pending(session.login),
  }));
  routes.person(
    "POST",
    "/v1/me/join-requests/:id/:decision",
    async (session, req, p) =>
      routes
        .access()
        .decide(
          p.id,
          decision(p.decision),
          session.login,
          parseBody(ApproveJoinBody, req.body),
        ),
  );
  adminJoinRoutes(routes);
}

function adminJoinRoutes(routes: RouteRegistry) {
  routes.admin("GET", "/v1/admin/join-requests", async () => ({
    requests: await routes.access().pending(),
  }));
  routes.admin(
    "POST",
    "/v1/admin/join-requests/:id/:decision",
    async (req, p) =>
      routes
        .access()
        .decide(
          p.id,
          decision(p.decision),
          undefined,
          parseBody(ApproveJoinBody, req.body),
        ),
  );
}
