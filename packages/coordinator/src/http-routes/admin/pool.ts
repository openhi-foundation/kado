import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import {
  WorkerMembership,
  PoolId,
  PoolSettings,
  PoolAssignment,
  TaskSize,
} from "@kado/protocol";

export function poolRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  // An operator adds a computer to a pool, at some levels, or takes it out.
  routes.admin("PUT", "/v1/admin/workers/:id/membership", async (req, p) => {
    const { pool, levels, local } = parseBody(WorkerMembership, req.body);

    return c.joinPool(p.id, parseBody(PoolId, JSON.stringify(pool)), {
      levels,
      local,
    });
  });
  routes.admin(
    "DELETE",
    "/v1/admin/workers/:id/membership",
    async (_req, p) => {
      await c.leavePool(p.id);

      return { left: p.id };
    },
  );
}

export function poolSettingsRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/pools", async () => ({
    pools: (await c.pools.list()).map(({ resources, ...pool }) => ({
      ...pool,
      provisioned: Boolean(resources.taskDefinitionArn),
      running: resources.running ?? 0,
      checkedAt: resources.checkedAt,
    })),
    owners: await c.pools.listOwners(),
  }));
  routes.admin("PUT", "/v1/admin/pools/:id", async (req, p) =>
    c.pools.put(
      parseBody(PoolId, JSON.stringify(p.id)),
      parseBody(PoolSettings, req.body),
    ),
  );
  routes.admin("DELETE", "/v1/admin/pools/:id", async (_req, p) => {
    await c.pools.remove(p.id);

    return { removing: p.id };
  });
  routes.admin("PUT", "/v1/admin/owners/:owner", async (req, p) => {
    const { pool, size } = parseBody(PoolAssignment, req.body);

    return c.pools.assignOwner(p.owner, pool, size);
  });
  routes.admin("DELETE", "/v1/admin/owners/:owner", async (req, p) => {
    const size = req.query?.size ? TaskSize.parse(req.query.size) : undefined;
    await c.pools.unassignOwner(p.owner, size);

    return size ? { unassigned: p.owner, size } : { unassigned: p.owner };
  });
}
