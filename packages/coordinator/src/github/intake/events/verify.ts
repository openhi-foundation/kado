import { z } from "zod";
import type { Intake } from "../context";
import type { IncomingRequest, IngressEnvelope } from "../../../ingress";
import { CoordinatorError } from "../../../errors";
import { createHmac } from "node:crypto";
import { safeEqual } from "../../../ids";

/** A webhook's body: any JSON, read by `normalize` once it's queued. */
const WebhookBody = z.json();

export async function verify(
  ctx: Intake,
  request: IncomingRequest,
): Promise<IngressEnvelope> {
  const signature = request.headers["x-hub-signature-256"];
  const event = request.headers["x-github-event"];
  const deliveryId = request.headers["x-github-delivery"];

  if (!signature || !event || !deliveryId) {
    throw new CoordinatorError(
      "unauthorized",
      "missing GitHub webhook headers",
    );
  }

  const expected = `sha256=${createHmac("sha256", ctx.webhookSecret).update(request.body).digest("hex")}`;

  if (!safeEqual(signature, expected)) {
    throw new CoordinatorError(
      "unauthorized",
      "webhook signature does not match",
    );
  }

  const body = parseBody(request);
  // Queued as it came; `normalize` reads it as a WireGitHubEnvelopePayload.
  const payload = { event, body };

  return {
    source: "github",
    deliveryId,
    receivedAt: new Date().toISOString(),
    payload,
  };
}

function parseBody(request: IncomingRequest) {
  try {
    return WebhookBody.parse(JSON.parse(request.body));
  } catch {
    throw new CoordinatorError("bad_request", "webhook body is not JSON");
  }
}
