import { waitRefsOf, saveForAnswer, listed } from "../questions";
import { provenance } from "../publisher";
import { MARKER, quotedSummary, shown } from "./comments";
import { unblock } from "./board";
import { deliverQuestion } from "./question";
import { publishStatus } from "./replies";
import { requireAttempt, onExistingPull, successfulSummary } from "./run";
import type { DeliveryRun } from "./run";

function dependencies(run: DeliveryRun) {
  const { context } = run;
  const summary = successfulSummary(run);

  if (!summary || onExistingPull(context)) {
    return [];
  }

  return waitRefsOf(summary, `${context.owner}/${context.repo}`);
}

export async function handleWait(run: DeliveryRun) {
  const { context } = run;
  const named = dependencies(run);

  if (!named.length) {
    return false;
  }

  // A run can't wait for its own issue to land: when it names it, the
  // card said to wait for someone's word here, so that's what it waits for.
  const own = context.issueNumber
    ? `${context.owner}/${context.repo}#${context.issueNumber}`.toLowerCase()
    : undefined;

  const waitOn = named.filter((ref) => ref !== own);

  if (waitOn.length) {
    await deliverWait(run, waitOn);
  } else {
    await deliverQuestion(
      run,
      "this card says to wait for a go-ahead here before I start.",
    );
  }

  return true;
}

async function trackDependencies(
  { services, record }: DeliveryRun,
  on: ReadonlyArray<string>,
) {
  for (const ref of on) {
    await services.coordinator.putWaitOn(ref, record.taskId);
  }

  const unseen: string[] = [];

  const checkVisibility = async (ref: string) => {
    if ((await services.waits.stateOf(ref)) === "unknown") {
      unseen.push(ref);
    }
  };

  for (const ref of on) {
    await checkVisibility(ref);
  }

  return unseen;
}

function waitStatus(
  run: DeliveryRun,
  on: ReadonlyArray<string>,
  unseen: ReadonlyArray<string>,
) {
  const attempt = requireAttempt(run);
  const summary = shown(attempt).trim();

  return [
    MARKER,
    `Waiting on ${listed(on)}. I'll carry on when ${on.length === 1 ? "it lands" : "they've all landed"}; reply here if you'd rather I start sooner.`,
    ...unseenWarning(unseen),
    ...quotedSummary(summary),
    "",
    provenance(attempt),
  ].join("\n");
}

/**
 * The run is waiting on other issues or PRs to land. Its work is kept as
 * for a question, and Kado watches them: once they've all landed it
 * carries on by itself, and a reply here before then answers as usual.
 * The card goes back to the board's ready column to wait there.
 */
async function deliverWait(run: DeliveryRun, on: ReadonlyArray<string>) {
  const { services, record, context, assignment } = run;
  // Already carried on (it landed, or someone answered): a redelivery
  // mustn't put the wait back.
  const task = await services.coordinator.getTask(record.taskId);

  if (task && task.assignmentIds.at(-1) !== assignment.assignmentId) {
    return;
  }

  await saveForAnswer(
    services.coordinator,
    services.publisher,
    context,
    assignment,
    requireAttempt(run),
    on,
  );
  const unseen = await trackDependencies(run, on);
  await publishStatus(run, waitStatus(run, on, unseen));

  if (context.issueNodeId) {
    await services.boards?.move(context.issueNodeId, "ready", {
      owner: context.owner,
    });
    await unblock(run);
  }

  // Everything may have landed already.
  await services.waits.settle(record.taskId, on);
}

function unseenWarning(unseen: ReadonlyArray<string>) {
  return unseen.length
    ? [
        "",
        `I can't see ${listed(unseen)}, so I won't notice when ${unseen.length === 1 ? "it lands" : "they land"}. Tell me here when ${unseen.length === 1 ? "it does" : "they do"}.`,
      ]
    : [];
}
