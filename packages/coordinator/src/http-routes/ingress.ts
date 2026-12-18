import type { RouterOptions, HttpRequest } from "../router";
import type { RouteRegistry } from "./registry";
import { CoordinatorError } from "../errors";
import { isReply } from "../ingress";

export function ingressRoutes(routes: RouteRegistry) {
  const { options } = routes;
  routes.add("POST", "/v1/ingress/:source", async ({ headers, body }, p) => {
    const { integration, queue } = requireIngress(options, p.source); // Verify and durably queue before acknowledging; the work happens later.

    const verified = await integration.verify({
      headers,
      body: body ?? "",
    });

    if (isReply(verified)) {
      return verified.reply;
    }

    await queue.send(verified);

    return {
      status: integration.acknowledge ?? 202,
      body: { accepted: verified.deliveryId },
    };
  });

  routes.add("POST", "/v1/teams/messages", async (req) => {
    if (!options.teams) {
      throw new CoordinatorError("not_found", "Teams is not set up");
    }

    return options.teams.handle(req);
  });

  routes.add("GET", "/v1/oauth/:source", async (req, p) => {
    // A CLI sign-in comes back on the App's one callback too; its state
    // says so.
    const query = req.query ?? {};

    if (options.access?.owns(query.state)) {
      return options.access.complete(query);
    }

    return integrationOAuth(options, p.source, query);
  });
}

function integrationOAuth(
  options: RouterOptions,
  source: string,
  query: NonNullable<HttpRequest["query"]>,
) {
  const integration = options.integrations?.find(source);

  if (!integration?.oauth) {
    throw new CoordinatorError("not_found", `no install for ${source}`);
  }

  return integration.oauth(query);
}

function requireIngress(options: RouterOptions, source: string) {
  if (!options.integrations || !options.ingressQueue) {
    throw new CoordinatorError("not_found", `no integration ${source}`);
  }

  const integration = options.integrations.get(source);

  return { integration, queue: options.ingressQueue };
}
