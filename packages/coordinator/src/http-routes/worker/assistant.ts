import type { RouteRegistry } from "../registry";
import { requireBearer, parseBody } from "../request";
import { CoordinatorError } from "../../errors";
import { z } from "zod";
import { JsonValue } from "@kado/protocol";

export function assistantRoutes(routes: RouteRegistry) {
  const { options } = routes;
  // An agent answering a conversation turn uses Kado's tools with its
  // run's token, which dies with the lease.
  routes.add("GET", "/v1/assistant/tools", async (req) => {
    const token = requireBearer(req);
    await options.coordinator.authenticateNotesToken(token);

    if (!options.assistantTools) {
      throw new CoordinatorError("not_found", "the assistant isn't set up");
    }

    return {
      status: 200,
      body: { tools: options.assistantTools.describe() },
    };
  });
  routes.add("POST", "/v1/assistant/tools/:tool", async (req, p) => {
    const token = requireBearer(req);

    const assignment = await options.coordinator.authenticateNotesToken(token);

    if (!options.assistantTools) {
      throw new CoordinatorError("not_found", "the assistant isn't set up");
    }

    const input = parseBody(z.record(z.string(), JsonValue), req.body);

    return {
      status: 200,
      body: {
        result: await options.assistantTools.run(p.tool, input, assignment),
      },
    };
  });
}
