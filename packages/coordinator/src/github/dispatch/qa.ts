import { successfulSummary, threadFrom } from "./run";
import { qaCommentBody, qaSlackText } from "../qa";
import { commentOn } from "./comments";
import { deliverPreview } from "./preview";
import { notifyQa, notifyThreads, reportFor, saveTesting } from "./report";
import { screenshotsFor } from "./screenshots";
import type { DeliveryRun } from "./run";

async function qaThreads({ services, assignment }: DeliveryRun) {
  const thread = threadFrom(assignment);
  const node = assignment.source.context?.qaNodeId;

  const watchers = node
    ? await services.coordinator.issueWatchers(String(node))
    : [];

  return [...(thread ? [thread] : []), ...watchers].filter(
    (t, i, all) =>
      all.findIndex(
        (o) => o.channel === t.channel && o.threadTs === t.threadTs,
      ) === i,
  );
}

async function destination(run: DeliveryRun) {
  const { context, assignment } = run;
  const c = assignment.source.context ?? {};
  const number = Number(c.issueNumber);
  const ref = `${context.owner}/${context.repo}#${number}`;

  const link =
    assignment.source.link ??
    `https://github.com/${context.owner}/${context.repo}/issues/${number}`;

  const asker = c.requestedBy ? String(c.requestedBy) : undefined;

  return { number, ref, link, asker, threads: await qaThreads(run) };
}

type QaDestination = Awaited<ReturnType<typeof destination>>;

async function failed(
  run: DeliveryRun,
  { number, asker, link, ref, threads }: QaDestination,
) {
  const { record, assignment } = run;

  if (record.state === "canceled") {
    return;
  }

  const said = `${asker ? `@${asker} ` : ""}I couldn't finish testing this: ${assignment.reason ?? "the run failed"}.`;
  await commentOn(run, number, said).catch(() => undefined);
  await notifyThreads(
    run,
    threads,
    `QA of <${link}|${ref}> didn't finish: ${assignment.reason ?? "the run failed"}.`,
  );
}

async function postReport(run: DeliveryRun, number: number, body: string) {
  try {
    await commentOn(run, number, body);
  } catch (error) {
    await run.services.coordinator.releaseEvent(
      "qa",
      run.assignment.assignmentId,
    );
    throw error;
  }
}

async function succeeded(
  run: DeliveryRun,
  { number, asker, link, ref, threads }: QaDestination,
  summary: string,
) {
  const report = await reportFor(run, summary);
  const shots = await screenshotsFor(run);
  await postReport(
    run,
    number,
    qaCommentBody({ report, screenshots: shots, requestedBy: asker }),
  );
  const text = qaSlackText({ report, link, ref });
  await notifyQa(run, threads, { report, shots, text });
  await saveTesting(run, report);
}

export async function deliverQa(run: DeliveryRun) {
  const { assignment, services } = run;

  if (assignment.source.context?.preview) {
    await deliverPreview(run);

    return;
  }

  if (!(await services.coordinator.claimEvent("qa", assignment.assignmentId))) {
    return;
  }

  const target = await destination(run);
  const summary = successfulSummary(run);

  if (!summary) {
    await failed(run, target);

    return;
  }

  await succeeded(run, target, summary);
}
