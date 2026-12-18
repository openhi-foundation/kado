import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { CreateKadoOrgRequest } from "@kado/protocol";
import { z } from "zod";

const MigrationBody = z.object({
  id: z.string().optional(),
  dryRun: z.boolean().optional(),
  maxPages: z.int().positive().optional(),
  cursors: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

export function migrationRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  // Kado orgs: one Slack workspace, many GitHub organizations, and the
  // settings, cap and spend they share.
  routes.admin("GET", "/v1/admin/kado-orgs", async () => {
    const orgs = [];

    for (const org of await c.kadoOrgs.list()) {
      orgs.push(await c.kadoOrgView(org.id));
    }

    return { orgs };
  });
  routes.admin("POST", "/v1/admin/kado-orgs", async (req) =>
    c.kadoOrgs.create(parseBody(CreateKadoOrgRequest, req.body)),
  );
  routes.admin("POST", "/v1/admin/kado-orgs/migrate", async (req) =>
    c.migrateKadoOrgs(
      parseBody(z.object({ apply: z.boolean().optional() }), req.body).apply ===
        true,
    ),
  );
  routes.admin("GET", "/v1/admin/migrations", async () => ({
    migrations: await c.migrations.status(),
  }));
  routes.admin("POST", "/v1/admin/migrations/run", async (req) => {
    const body = parseBody(MigrationBody, req.body);

    // Cursors steer dry runs only: a real run resumes from stored state, so
    // a caller can't skip records and still complete the migration.
    return {
      results: await c.migrations.run({
        id: body.id,
        dryRun: body.dryRun,
        maxPages: body.maxPages,
        cursors: body.dryRun === true ? body.cursors : undefined,
      }),
    };
  });
  routes.admin("POST", "/v1/admin/pulls/backfill-open", async () => ({
    changed: await c.backfillOpenPullIndex(),
  }));
  routes.admin("GET", "/v1/admin/kado-orgs/:id", async (_req, p) =>
    c.kadoOrgView(p.id),
  );
}
