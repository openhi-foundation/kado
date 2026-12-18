import type { TaskRecord, OutboxRecord } from "../../coordinator";
import { threadDestination } from "./run";
import type { HeldActions } from "../../guard/held";
import { hitRule } from "../../guard/log";
import { heldReason, withOutboundAllowed } from "../../guard/outbound";
import type { OutboundHeld } from "../../guard/outbound";
import type { SlackServices } from "./run";

function heldLocation(
  c: TaskRecord["source"]["context"],
): Pick<Parameters<HeldActions["hold"]>[0], "where"> {
  if (!c?.team || !c.channel) {
    return {};
  }

  return {
    where: {
      kind: "slack",
      team: String(c.team),
      channel: String(c.channel),
      threadTs: String(c.threadTs ?? "dm"),
    },
  };
}

/**
 * A file in the run's change looked like it carries a secret, so nothing
 * was published: the thread is asked to allow or deny it.
 */
export async function heldPublish(
  services: SlackServices,
  record: OutboxRecord,
  { error, held }: { error: OutboundHeld; held?: Pick<HeldActions, "hold"> },
) {
  const task = await services.coordinator.getTask(record.taskId);

  const destination = threadDestination(task);
  const reason = `${error.where} ${heldReason(error.hits).replace(/^it /, "")}`;
  await held?.hold({
    assignmentId: record.assignmentId,
    rule: hitRule(error.hits),
    reason,
    what: "change",
    ...heldLocation(task?.source.context),
    send: {
      kind: "redeliver",
      outbox: record,
      fingerprint: error.fingerprint,
    },
  });

  if (destination) {
    await withOutboundAllowed(() =>
      services.replies.status(
        destination.task,
        `Held before publishing: ${reason} Nothing was published.`,
        "",
      ),
    );
  }
}
