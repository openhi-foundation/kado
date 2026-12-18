import { onExistingPull } from "./run";
import { isTerminal } from "@kado/protocol";
import type { OutboxRecord } from "../../coordinator";
import { BUDGET_HOLD } from "../../budget";
import { publishContextOf } from "../publisher";
import { MARKER, upsertStatus } from "./comments";
import type { DeliveryRun, DeliveryServices } from "./run";
import { deliverReview } from "./review";
import { deliverQa } from "./qa";
import { deliverReply, propose, publishStatus } from "./replies";
import { handleStop } from "./stops";
import { handleWait } from "./wait";
import { deliverPull } from "./pull";
import { publishChanges } from "./workspace";
import { moveCard } from "./board";
import { statusBody, withWorkspacePulls } from "./status";

async function budgetHold(destination: DeliveryRun) {
  const hold = destination.record.detail?.hold;

  if (destination.assignment.state === "queued" && hold) {
    await upsertStatus(destination, [MARKER, hold].join("\n"));
  }
}

export async function dispatch(
  services: DeliveryServices,
  record: OutboxRecord,
) {
  const context = publishContextOf(record.source);

  if (!services.app.servesRepository(context.owner, context.repo)) {
    return;
  }

  const assignment = await services.coordinator.getAssignment(
    record.assignmentId,
  );

  if (!assignment) {
    return;
  }

  const terminal = isTerminal(record.state);

  // Late queued/running records must not overwrite finished work.
  if (isTerminal(assignment.state) && !terminal) {
    return;
  }

  await deliverAssignment({
    services,
    context,
    record,
    assignment,
    terminal,
    attempt: undefined,
  });
}

async function deliverAssignment(run: DeliveryRun) {
  const { assignment, record, services } = run;

  if (record.reason === BUDGET_HOLD) {
    await budgetHold(run);

    return;
  }

  if (assignment.currentAttemptId) {
    run.attempt = await services.coordinator.getAttempt(
      assignment.assignmentId,
      assignment.currentAttemptId,
    );
  }

  const special = exclusiveDelivery(assignment);

  if (special) {
    if (run.terminal) {
      await special(run);
    }

    return;
  }

  await deliverWork(run);
}

// These tasks never change card or issue state.
function exclusiveDelivery(assignment: DeliveryRun["assignment"]) {
  if (assignment.source.context?.review) {
    return deliverReview;
  }

  if (assignment.kind === "qa") {
    return deliverQa;
  }

  if (assignment.kind === "converse") {
    return deliverReply;
  }

  return undefined;
}

async function deliverWork(run: DeliveryRun) {
  if (run.terminal) {
    await propose(run);
  }

  if (await handleStop(run)) {
    return;
  }

  if (await handleWait(run)) {
    return;
  }

  return onExistingPull(run.context) ? deliverPull(run) : deliverIssue(run);
}

async function unmovable({ context, services }: DeliveryRun) {
  if (!context.issueNodeId) {
    return [];
  }

  return (
    (await services.boards?.unmovable(context.issueNodeId, context.owner)) ?? []
  );
}

async function deliverIssue(run: DeliveryRun) {
  const { pullRequest, others } = run.terminal
    ? await publishChanges(run, run.services)
    : { pullRequest: undefined, others: [] };

  const body = statusBody(run, pullRequest, await unmovable(run));
  await publishStatus(run, withWorkspacePulls(body, others));
  await moveCard(run, pullRequest, others.length);
}
