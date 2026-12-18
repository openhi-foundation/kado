import type { RouterOptions } from "../../router";
import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { OrgSettings } from "@kado/protocol";
import { CoordinatorError } from "../../errors";
import { ocelResponse } from "../events";
import { z } from "zod";

export function orgSettingsRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/orgs/:owner/settings", async (_req, p) =>
    c.getOrgSettings(p.owner),
  );
  routes.admin("PUT", "/v1/admin/orgs/:owner/settings", async (req, p) => {
    const settings = parseBody(OrgSettings, req.body);

    // Choosing ContextNest without a nest to read would fail every run's
    // memory read, so it needs one connected first.
    // Only when the provider is being switched on, not when it's echoed back.
    if (
      settings.memoryProvider === "contextnest" &&
      (await c.getOrgSettings(p.owner)).memoryProvider !== "contextnest"
    ) {
      await requireConnectedNest(options, p.owner);
    }

    return c.putOrgSettings(p.owner, settings);
  });
  // Models side by side: outcomes and cost per model, for comparing them.
  routes.admin("GET", "/v1/admin/orgs/:owner/model-report", async (_req, p) =>
    c.modelReport(p.owner),
  );
  // The organization's run and card events as an OCEL 2.0 object-centric
  // event log, a page at a time (see `ocelPage`). An operator reads any
  // organization's; a connected engine reads its own Kado org's below.
  routes.add("GET", "/v1/admin/orgs/:owner/events", async (req, p) => {
    await routes.requireAdmin(req);

    return ocelResponse(c, [p.owner], req);
  });
  // Monthly spend against each organization's cap, and setting the cap.
  routes.admin("GET", "/v1/admin/spend", async () => ({
    spend: await c.listSpend(),
  }));
  routes.admin("GET", "/v1/admin/orgs/:owner/spend", async (_req, p) =>
    c.orgSpend(p.owner),
  );
  routes.admin("PUT", "/v1/admin/orgs/:owner/cap", async (req, p) =>
    c.setMonthlyCap(
      p.owner,
      parseBody(z.object({ usd: z.number().min(0).max(1_000_000) }), req.body)
        .usd,
    ),
  );
}

async function requireConnectedNest(options: RouterOptions, ref: string) {
  if (
    options.builtInMemory?.includes("contextnest") ||
    (await options.contextnest?.connected(ref))
  ) {
    return;
  }

  throw new CoordinatorError("bad_request", nestSetupMessage(options));
}

function nestSetupMessage(options: RouterOptions) {
  return options.contextnest
    ? "connect a ContextNest nest first: kado org connect <org> contextnest <label> --url <nest mcp url> --key-stdin"
    : "ContextNest isn't available in this installation";
}
