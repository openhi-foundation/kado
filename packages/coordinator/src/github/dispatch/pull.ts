import { decisionOf } from "../fixes";
import { provenance } from "../publisher";
import { MARKER, quotedSummary, shown, upsertStatus } from "./comments";
import { requireAttempt, machineNameOf } from "./run";
import type { DeliveryRun } from "./run";

export async function deliverPull(run: DeliveryRun) {
  const { services, context, assignment, attempt, terminal } = run;

  if (terminal) {
    await services.publisher.settleSteering(context, assignment, attempt, {
      repository: `${context.owner}/${context.repo}`,
      number: Number(context.pullNumber),
    });
  }

  if (context.followUp) {
    if (terminal) {
      await followUp(run);
    }

    return;
  }

  await deliverFix(run);

  if (run.record.state === "succeeded") {
    await services.commentScreenshots(
      context,
      assignment,
      attempt,
      Number(context.pullNumber),
    );
  }
}

async function followUp(run: DeliveryRun) {
  const { services, context, assignment, attempt } = run;
  const mergeBase = assignment.source.context?.mergeBase;
  await services.followUps.finish(assignment, attempt, () =>
    services.publisher.pushMerging(
      context,
      requireAttempt(run),
      mergeBase ? String(mergeBase) : undefined,
    ),
  );
  await redescribe(run);
}

/**
 * A run on a PR that wrote a corrected description puts it on the PR. Its
 * reply is already posted, so a failure here doesn't redeliver it.
 */
async function redescribe({ record, context, services, attempt }: DeliveryRun) {
  if (record.state !== "succeeded" || !attempt) {
    return;
  }

  await services.publisher.redescribe(context, attempt).catch(() => false);
}

async function deliverFix(run: DeliveryRun) {
  const { services, assignment, context, attempt, terminal, record } = run;

  if (!terminal) {
    if (record.state === "running") {
      await upsertStatus(
        run,
        [
          MARKER,
          `Working on PR #${context.pullNumber}'s failed checks on ${machineNameOf(record)}.`,
        ].join("\n"),
      );
    }

    return;
  }

  const line = await services.fixes.finish(
    assignment,
    attempt,
    () => services.publisher.pushOnto(context, requireAttempt(run)),
    (why) => services.publisher.retitle(context, attempt, why),
  );

  await redescribe(run);

  if (!line) {
    return;
  }

  await upsertStatus(run, fixStatus(run, line));
}

function fixStatus({ attempt }: DeliveryRun, line: string) {
  const summary = decisionOf(shown(attempt)).summary.trim();

  return [
    MARKER,
    line,
    ...quotedSummary(summary),
    ...(attempt ? ["", provenance(attempt)] : []),
  ].join("\n");
}
