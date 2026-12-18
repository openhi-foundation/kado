import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import {
  StartRequest,
  LeaseRef,
  EventsRequest,
  ResultRequest,
  ReconcileRequest,
  WaitRequest,
  SessionUpload,
} from "@kado/protocol";
import { CoordinatorError } from "../../errors";

export function assignmentRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.worker("POST", "/v1/assignments/:id/start", (worker, req, p) =>
    c.start(worker, p.id, parseBody(StartRequest, req.body)),
  );
  routes.worker("POST", "/v1/assignments/:id/heartbeat", (worker, req, p) =>
    c.heartbeat(worker, p.id, parseBody(LeaseRef, req.body)),
  );
  routes.worker("POST", "/v1/assignments/:id/events", (worker, req, p) =>
    c.appendEvents(worker, p.id, parseBody(EventsRequest, req.body)),
  );
  routes.worker("POST", "/v1/assignments/:id/result", (worker, req, p) =>
    c.reportResult(worker, p.id, parseBody(ResultRequest, req.body)),
  );
  routes.worker("POST", "/v1/assignments/:id/reconcile", (worker, req, p) =>
    c.reconcile(worker, p.id, parseBody(ReconcileRequest, req.body)),
  );
  routes.worker("POST", "/v1/assignments/:id/wait", async (worker, req, p) => {
    await c.wait(worker, p.id, parseBody(WaitRequest, req.body));

    return { waiting: true };
  });
  routes.worker(
    "POST",
    "/v1/assignments/:id/answered",
    async (worker, req, p) => {
      await c.answered(worker, p.id, parseBody(LeaseRef, req.body));

      return { running: true };
    },
  );
}

export function artifactRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.worker(
    "POST",
    "/v1/assignments/:id/session",
    async (worker, req, p) => {
      await c.putSession(worker, p.id, parseBody(SessionUpload, req.body));

      return { saved: true };
    },
  );
  routes.worker("GET", "/v1/assignments/:id/session", (worker, _req, p) =>
    c.getSession(worker, p.id),
  );
  routes.worker("GET", "/v1/assignments/:id/partial", (worker, req, p) => {
    const repository = req.query?.repository;

    if (!repository) {
      throw new CoordinatorError("bad_request", "name the repository");
    }

    return c.getPartial(worker, p.id, repository);
  });
  routes.worker(
    "GET",
    "/v1/assignments/:id/attachments/:index",
    (worker, _req, p) => c.getAttachment(worker, p.id, Number(p.index)),
  );
  routes.worker("POST", "/v1/assignments/:id/uploads", (worker, _req, p) =>
    c.uploadSlot(worker, p.id),
  );
}
