import type { Coordinator } from "../coordinator";
import type { HttpRequest, HttpResponse } from "../router";
import { isoTime, isCursor, OCEL_PAGE_MAX } from "../ocel";
import { CoordinatorError } from "../errors";

/** One page of the OCEL log: `since` (ISO), `after` (cursor), `limit`. */
export async function ocelResponse(
  c: Coordinator,
  owners: ReadonlyArray<string>,
  request: HttpRequest,
): Promise<HttpResponse> {
  const { since, after, limit } = request.query ?? {};
  const from = parseSince(since);

  if (after !== undefined && !isCursor(after)) {
    throw new CoordinatorError("bad_request", "after is not a cursor");
  }

  const size = pageLimit(limit);

  const { log, next } = await c.events.export(owners, {
    since: from,
    after,
    limit: size,
  });

  const response = { status: 200, body: log };

  return next ? { ...response, headers: { "x-next-cursor": next } } : response;
}

function parseSince(since?: string) {
  const from = since === undefined ? undefined : isoTime(since);

  if (since !== undefined && !from) {
    throw new CoordinatorError("bad_request", "since must be an ISO timestamp");
  }

  return from;
}

function pageLimit(limit?: string) {
  if (limit === undefined) {
    return undefined;
  }

  const size = Number(limit);

  if (!Number.isInteger(size) || size < 1 || size > OCEL_PAGE_MAX) {
    throw new CoordinatorError(
      "bad_request",
      `limit must be a whole number from 1 to ${OCEL_PAGE_MAX}`,
    );
  }

  return size;
}
