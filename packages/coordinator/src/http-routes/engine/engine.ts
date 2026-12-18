import type { RouteRegistry } from "../registry";
import type { EngineIdentity, EngineCards } from "../../engine-cards";
import type { HttpRequest, HttpResponse } from "../../router";
import { need } from "./admin";
import { requireBearer, parseBody } from "../request";
import {
  HandOffRequest,
  present,
  AssignRequest,
  ResumeRequest,
} from "../../engine-cards";
import { CoordinatorError } from "../../errors";
import { ocelResponse } from "../events";

const engineRegistrar =
  (routes: RouteRegistry) =>
  (
    method: string,
    path: string,
    handler: (
      identity: { engine: EngineIdentity; cards: EngineCards },
      request: HttpRequest,
      params: Record<string, string>,
    ) => Promise<HttpResponse["body"]>,
  ) => {
    routes.add(method, path, async (request, params) => {
      const cards = need(routes.options);
      const engine = await cards.authenticate(requireBearer(request));

      return {
        status: 200,
        body: await handler({ engine, cards }, request, params),
      };
    });
  };

export function engineRoutes(routes: RouteRegistry) {
  const engineRoute = engineRegistrar(routes);
  engineRoute("POST", "/v1/engine/cards", async ({ engine, cards }, req) => {
    const { card, duplicate } = await cards.handOff(
      engine,
      parseBody(HandOffRequest, req.body),
    );

    return { ...present(card), duplicate };
  });
  engineEvents(routes);
  engineRoute(
    "GET",
    "/v1/engine/cards/:card",
    async ({ engine, cards }, _r, p) =>
      present(await cards.get(engine, p.card)),
  );
  engineRoute(
    "POST",
    "/v1/engine/cards/:card/assign",
    async ({ engine, cards }, req, p) =>
      present(
        await cards.assign(engine, p.card, parseBody(AssignRequest, req.body)),
      ),
  );
  engineRoute(
    "POST",
    "/v1/engine/cards/:card/resume",
    async ({ engine, cards }, req, p) =>
      present(
        await cards.resume(engine, p.card, parseBody(ResumeRequest, req.body)),
      ),
  );
}

function engineEvents(routes: RouteRegistry) {
  const { options } = routes; // A connected engine (a GraphFlow) reads its Kado org's OCEL log, a page
  // at a time; the next page's cursor is in the x-next-cursor header.
  routes.add("GET", "/v1/engine/events", async (request) => {
    const cards = need(options);
    const token = requireBearer(request);
    const engine = await cards.authenticate(token);
    const scope = await options.coordinator.kadoOrgs.resolve(engine.org);

    if (!scope) {
      throw new CoordinatorError("not_found", "no Kado org for this engine");
    }

    return ocelResponse(options.coordinator, scope.githubOrgs, request);
  });
}
