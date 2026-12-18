import type { RouteRegistry } from "../registry";
import type { HttpResponse, HttpRequest, RouterOptions } from "../../router";
import { CoordinatorError } from "../../errors";
import { z } from "zod";
import type { Session } from "../../access";

export function mcpRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.add("POST", "/v1/mcp", async (req): Promise<HttpResponse> => {
    const mcp = checkMcpRequest(options, req);
    let session: Session;

    try {
      session = await routes.sessionOf(req);
    } catch (error) {
      if (error instanceof CoordinatorError && error.code === "unauthorized") {
        mcp.denied("not signed in");

        // Lets an MCP client start discovering how to sign in.
        return {
          status: 401,
          body: { error: error.code, message: error.message },
          headers: { "www-authenticate": 'Bearer realm="kado"' },
        };
      }

      throw error;
    }

    const reply = await mcp.handle(session.login, req.body);

    // A notification has no answer: 202 and nothing else.
    return reply === undefined
      ? { status: 202, body: "", headers: { "content-type": "text/plain" } }
      : { status: 200, body: reply };
  });
  mcpMethods(routes);
}

function mcpMethods(routes: RouteRegistry) {
  // Kado doesn't stream: the transport allows saying so.
  routes.add("GET", "/v1/mcp", async () => ({
    status: 405,
    body: {
      error: "method_not_allowed",
      message: "POST JSON-RPC to /v1/mcp",
    },
    headers: { allow: "POST" },
  }));
  routes.add("DELETE", "/v1/mcp", async () => ({
    status: 405,
    body: {
      error: "method_not_allowed",
      message: "Kado keeps no MCP sessions to end",
    },
    headers: { allow: "POST" },
  }));
}

function checkMcpRequest(options: RouterOptions, req: HttpRequest) {
  if (!options.mcp) {
    throw new CoordinatorError(
      "not_found",
      "MCP is not set up on this installation",
    );
  }

  const mcp = options.mcp;
  // DNS-rebinding defence: a browser page may not drive this endpoint.
  const origin = req.headers.origin;

  if (origin !== undefined && !originAllowed(options, origin)) {
    mcp.denied("origin not allowed");
    throw new CoordinatorError("forbidden", "that origin is not allowed");
  }

  if (!z.string().optional().safeParse(req.body).success) {
    mcp.denied("body not text");
    throw new CoordinatorError("bad_request", "send JSON text");
  }

  return mcp;
}

// Host and forwarded headers are client input, not proof of origin.
function originAllowed(options: RouterOptions, origin: string) {
  return options.mcpOrigins?.includes(origin) ?? false;
}
