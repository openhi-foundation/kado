import type { RouterOptions } from "../../router";
import type { RouteRegistry } from "../registry";
import { ConnectionProvider } from "@kado/protocol";
import { CoordinatorError } from "../../errors";

export function disconnectRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  routes.admin(
    "DELETE",
    "/v1/admin/kado-orgs/:id/connections/:provider/:account",
    async (_req, p) => {
      const provider = ConnectionProvider.safeParse(p.provider);

      if (!provider.success) {
        throw new CoordinatorError(
          "bad_request",
          `${p.provider} isn't a provider: github, slack, figma, contextnest, mcp or openhi`,
        );
      }

      await c.disconnectKadoOrg(p.id, provider.data, p.account);

      // With no nest left, an org still on ContextNest would fail every
      // memory read, so it goes back to Kado's own notes.
      if (provider.data === "contextnest") {
        await restoreMemory(options, p.id);
      }

      return { disconnected: true };
    },
  );
}

async function restoreMemory(options: RouterOptions, ref: string) {
  const c = options.coordinator;
  const id = await c.kadoOrgId(ref);

  // The nest's ledger is kept, so Kado's notes in it are still
  // Kado's if the nest is connected again.
  const left = (await c.kadoOrgs.connections(id)).some(
    (n) =>
      n.provider === "contextnest" &&
      n.status !== "revoked" &&
      n.capabilities.includes("memory"),
  );

  const settings = await c.getOrgSettings(id);

  if (
    !left &&
    !options.builtInMemory?.includes("contextnest") &&
    settings.memoryProvider === "contextnest"
  ) {
    await c.putOrgSettings(id, {
      ...settings,
      memoryProvider: "dynamodb",
    });
  }
}
