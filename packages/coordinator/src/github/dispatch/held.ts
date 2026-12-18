import {
  githubNotice,
  heldReason,
  withOutboundAllowed,
} from "../../guard/outbound";
import type { OutboundHeld } from "../../guard/outbound";
import type { HeldActions } from "../../guard/held";
import { hitRule } from "../../guard/log";
import { MARKER, upsertStatus } from "./comments";
import type { Destination } from "./run";

/**
 * A file in the run's change looked like it carries a secret, so nothing
 * was published. The status says so and asks a member to allow or deny
 * it; allowed, the delivery runs again past the scan.
 */
export async function heldPublish(
  destination: Destination,
  error: OutboundHeld,
  actions?: Pick<HeldActions, "hold">,
) {
  const { context, record, services } = destination;
  const reason = `${error.where} ${heldReason(error.hits).replace(/^it /, "")}`;
  // Answered where it's asked: the run's issue, or its PR when it has no
  // issue to post a status on.
  const number = context.issueNumber || context.pullNumber;

  const request: Parameters<HeldActions["hold"]>[0] = {
    assignmentId: record.assignmentId,
    rule: hitRule(error.hits),
    reason,
    what: "change",
    send: {
      kind: "redeliver",
      outbox: record,
      fingerprint: error.fingerprint,
    },
  };

  if (number) {
    request.where = {
      kind: "github",
      installationId: context.installationId,
      repository: `${context.owner}/${context.repo}`,
      number,
    };
  }

  const held = await actions?.hold(request, { ask: !context.issueNumber });
  await withOutboundAllowed(() =>
    upsertStatus(
      destination,
      [
        MARKER,
        held
          ? githubNotice(held.id, "change", reason, services.app.accountLogin)
          : `I held this change before publishing it: ${reason} Nothing was published.`,
      ].join("\n"),
    ),
  );
}
