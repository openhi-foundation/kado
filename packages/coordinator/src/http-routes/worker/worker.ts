import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { GuardReviewRequest, egressAllowlist } from "@kado/protocol";
import type { GuardReview } from "@kado/protocol";

export function workerRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  // The guard's reviewer, for the worker holding the run's lease.
  routes.worker(
    "POST",
    "/v1/assignments/:id/guard/review",
    async (worker, req, p) => {
      const request = parseBody(GuardReviewRequest, req.body);
      const assignment = await c.leased(worker, p.id);

      if (!options.guardReviewer) {
        return {
          verdict: "ask",
          reason: "no reviewer is set up",
        } satisfies GuardReview;
      }

      return options.guardReviewer(assignment, request);
    },
  );
  // A QA run's logins, for the worker holding its lease and no other.
  routes.worker(
    "GET",
    "/v1/assignments/:id/secrets",
    async (worker, _req, p) => {
      const assignment = await c.leasedQa(worker, p.id);

      return {
        secrets: options.secrets
          ? await options.secrets.values(assignment.repository.split("/")[0])
          : [],
      };
    },
  );
  // The org skill library, for the worker holding this run's lease.
  routes.worker("GET", "/v1/assignments/:id/skills", async (worker, _req, p) =>
    c.assignmentSkills(worker, p.id),
  );
}

export function workerIdentityRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.worker("GET", "/v1/whoami", async (worker) => ({
    workerId: worker.workerId,
    machineName: worker.machineName,
  }));
  // The allowlist for a worker's own egress proxy (a laptop's sidecar):
  // the base list and its Kado orgs' extra hosts.
  routes.worker("GET", "/v1/egress", async (worker, req) => ({
    hosts: egressAllowlist(
      await c.guard.workerEgress(
        worker,
        (req.query?.owners ?? "")
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean)
          .slice(0, 50),
      ),
    ),
  }));
}
