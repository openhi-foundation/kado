import type { RouterOptions } from "../../router";
import type { Coordinator } from "../../coordinator";
import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { ConnectRequest } from "@kado/protocol";
import { CoordinatorError } from "../../errors";
import { assertMcpUrl } from "../../mcp-connector";

export function connectionRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  routes.admin("PUT", "/v1/admin/kado-orgs/:id/connections", async (req, p) => {
    const request = parseBody(ConnectRequest, req.body);

    // ConnectRequest requires the URL exactly for MCP, OpenHI and ContextNest.
    if (!request.url) {
      return c.connectKadoOrg(p.id, request, "admin");
    }

    const store = requireNest(options, request.provider);
    await assertMcpUrl(request.url, options.lookup).catch((error: unknown) => {
      throw new CoordinatorError(
        "bad_request",
        error instanceof Error ? error.message : "that URL isn't allowed",
      );
    });

    if (request.provider === "openhi") {
      await enforceOpenHi(c, p.id, request);
    }

    const connection = await c.connectKadoOrg(p.id, request, "admin");

    if (request.provider !== "contextnest") {
      return connection;
    }

    // Keep an unreachable nest as a failed connection so operators see why.
    const failure = await store.verify({
      kadoOrg: await c.kadoOrgId(p.id),
      connection,
    });

    return failure
      ? { ...connection, status: "failed", lastError: failure.message }
      : { ...connection, status: "active" };
  });
}

function requireNest(
  options: RouterOptions,
  provider: ConnectRequest["provider"],
) {
  if (options.contextnest) {
    return options.contextnest;
  }

  const message =
    provider === "contextnest"
      ? "this installation has no ContextNest secret store; deploy the latest version first"
      : `this installation has no secret store for ${provider === "mcp" ? "MCP" : "OpenHI"} keys; deploy the latest version first`;

  throw new CoordinatorError("bad_request", message);
}

async function enforceOpenHi(
  c: Coordinator,
  ref: string,
  request: ConnectRequest,
) {
  // One OpenHI API per Kado org: an outbox entry has one delivery
  // state, so a second connection would never be sent to.

  const other = (await c.kadoOrgs.connections(await c.kadoOrgId(ref))).find(
    (n) =>
      n.provider === "openhi" &&
      n.status !== "revoked" &&
      n.accountId.toLowerCase() !== request.accountId.toLowerCase(),
  );

  if (other) {
    throw new CoordinatorError(
      "bad_request",
      `this Kado org already syncs to OpenHI as ${other.accountId}; disconnect it first (kado org disconnect <org> openhi ${other.accountId})`,
    );
  }
}
