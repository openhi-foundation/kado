import { z } from "zod";
import type { RouteRegistry } from "../registry";
import { parseBody } from "../request";
import { AssignmentStateSchema } from "@kado/protocol";
import { CoordinatorError } from "../../errors";

const CreateTaskBody = z.object({
  deliveryId: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  instructions: z.string().max(100_000),
  repository: z.string().min(1),
  baseRef: z.string().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  agentProfile: z.string().optional(),
  workspace: z
    .array(
      z.object({
        repository: z.string().min(1),
        baseRef: z.string().default("HEAD"),
        note: z.string().default(""),
      }),
    )
    .max(10)
    .optional(),
});

const GrantBody = z.object({
  ttlMinutes: z.int().min(1).max(1440).optional(),
});

export function taskRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("POST", "/v1/admin/grants", async (req) =>
    c.createGrant(parseBody(GrantBody, req.body).ttlMinutes),
  );
  routes.admin("POST", "/v1/admin/tasks", async (req) => {
    const body = parseBody(CreateTaskBody, req.body);

    return c.createTask({
      ...body,
      source: { kind: "operator", deliveryId: body.deliveryId },
    });
  });
  routes.admin("GET", "/v1/admin/assignments", async (req) => {
    const state = assignmentFilter(req.query?.state);

    // A run's instructions can be long, and the whole list has to fit in
    // one Lambda response (6 MB): read one run for them.
    const assignments = await c.listAssignments(state);

    return {
      assignments: assignments.map(
        ({ instructions: _instructions, resume: _resume, ...rest }) => rest,
      ),
    };
  });
  routes.admin("GET", "/v1/admin/assignments/:id", (_req, p) =>
    c.describeAssignment(p.id),
  );
  routes.admin("POST", "/v1/admin/assignments/:id/cancel", async (_req, p) => ({
    state: await c.requestCancel(p.id),
  }));
  routes.admin("POST", "/v1/admin/assignments/:id/requeue", async (_req, p) => {
    await c.requeue(p.id);

    return { state: "queued" };
  });
}

export function workerAdminRoutes(routes: RouteRegistry) {
  const c = routes.options.coordinator;
  routes.admin("GET", "/v1/admin/workers", async () => ({
    workers: await c.listWorkers(),
  }));
  routes.admin("POST", "/v1/admin/workers/:id/revoke", async (_req, p) => {
    await c.revokeWorker(p.id);

    return { revoked: p.id };
  });
}

function assignmentFilter(raw: string | undefined) {
  if (!raw) {
    return undefined;
  }

  const state = AssignmentStateSchema.safeParse(raw);

  if (!state.success) {
    throw new CoordinatorError("bad_request", `unknown state ${raw}`);
  }

  return state.data;
}
