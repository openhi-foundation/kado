import type { AssignmentSpec, ClaimResponse } from "@kado/protocol";
import type { CheckoutProvider } from "../../checkout";
import type { AssignmentRecord, WorkerRecord } from "../../coordinator";
import type { RouteRegistry } from "../registry";
import { checkProtocol, parseBody } from "../request";
import { EnrollRequest, ClaimRequest } from "@kado/protocol";

export function claimRoutes(routes: RouteRegistry) {
  const { options } = routes;
  const c = routes.options.coordinator;
  routes.add("POST", "/v1/enroll", async (req) => {
    checkProtocol(req);
    const body = parseBody(EnrollRequest, req.body);

    return { status: 201, body: await c.enroll(body) };
  });

  routes.worker("POST", "/v1/claim", async (worker, req) => {
    const claimed = await c.claim(worker, parseBody(ClaimRequest, req.body));

    const { assignment } = claimed;
    const provider = options.checkout;

    if (!assignment || !provider || !needsCheckout(worker, assignment.kind)) {
      return claimed;
    }

    // If this fails the claim goes unstarted, and its lease expiry puts the
    // work back in the queue.
    const record = await c.getAssignment(assignment.assignmentId);

    if (!record) {
      return claimed;
    }

    return withCheckouts(claimed, record, provider);
  });
}

// Cloud and pool workers clone from checkouts, except for turns without a workspace.
function needsCheckout(worker: WorkerRecord, kind: AssignmentSpec["kind"]) {
  return (
    (worker.kind === "cloud" || Boolean(worker.memberOf)) &&
    kind !== "compact" &&
    kind !== "converse"
  );
}

async function withCheckouts(
  claimed: ClaimResponse,
  record: AssignmentRecord,
  provider: CheckoutProvider,
) {
  const result = { ...claimed };
  const checkout = await provider.checkout(record);

  if (checkout) {
    result.checkout = checkout;
  }

  const checkouts: NonNullable<ClaimResponse["checkouts"]> = [];

  // Keep repository order and skip any checkout that can't be opened.
  const addCheckout = async (repository: string) => {
    const more = await provider
      .checkoutRepository?.(repository)
      .catch(() => undefined);

    if (more) {
      checkouts.push({ ...more, repository });
    }
  };

  for (const extra of record.workspace ?? []) {
    await addCheckout(extra.repository);
  }

  if (checkouts.length) {
    result.checkouts = checkouts;
  }

  return result;
}
