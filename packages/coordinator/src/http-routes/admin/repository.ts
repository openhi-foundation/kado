import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { RepositoryName, RepositorySettings } from "@kado/protocol";

export function repositoryRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/repositories", async () => ({
    repositories: await c.listRepositories(),
  }));
  routes.admin("PUT", "/v1/admin/repositories/:owner/:repo", async (req, p) =>
    c.putRepository(
      parseBody(RepositoryName, JSON.stringify(`${p.owner}/${p.repo}`)),
      parseBody(RepositorySettings, req.body),
    ),
  );
}

export function localRunRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  // How local-model runs have done in a repository, and trusting them again.
  routes.admin(
    "GET",
    "/v1/admin/repositories/:owner/:repo/local-runs",
    async (_req, p) => {
      const repository = `${p.owner}/${p.repo}`;
      const record = await c.getLocalRuns(repository);

      const stoppedAt = record?.stoppedAt;

      const summary = {
        repository,
        recent: record?.recent ?? [],
        stopped: Boolean(stoppedAt),
      };

      return stoppedAt ? { ...summary, stoppedAt } : summary;
    },
  );
  routes.admin(
    "DELETE",
    "/v1/admin/repositories/:owner/:repo/local-runs",
    async (_req, p) => {
      await c.resetLocalRuns(`${p.owner}/${p.repo}`);

      return { reset: `${p.owner}/${p.repo}` };
    },
  );
  routes.admin(
    "DELETE",
    "/v1/admin/repositories/:owner/:repo",
    async (_req, p) => {
      await c.removeRepository(`${p.owner}/${p.repo}`);

      return { removed: `${p.owner}/${p.repo}` };
    },
  );
}
