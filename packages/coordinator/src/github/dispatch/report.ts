import { secretValues } from "@kado/protocol";
import type { PostedScreenshot } from "../../screenshots";
import type { SlackThread } from "../../slack/replies";
import { unlessUnsupported } from "../../memory-provider";
import { needsLogin, qaReportOf, redactReport } from "../qa";
import type { QaReport, QaLearned } from "../qa";
import type { DeliveryRun } from "./run";

export async function reportFor(
  { services, context }: DeliveryRun,
  summary: string,
) {
  const hidden = services.qa.secrets
    ? secretValues(await services.qa.secrets.values(context.owner))
    : [];

  return redactReport(qaReportOf(summary), hidden);
}

export async function notifyThreads(
  { services }: Pick<DeliveryRun, "services">,
  threads: SlackThread[],
  text: string,
) {
  for (const thread of threads) {
    await services.notify?.(thread, text).catch(() => undefined);
  }
}

export async function notifyQa(
  { services, context }: DeliveryRun,
  threads: SlackThread[],
  {
    report,
    shots,
    text,
  }: { report: QaReport; shots: PostedScreenshot[]; text: string },
) {
  if (!services.qa.slack) {
    await notifyThreads({ services }, threads, text);

    return;
  }

  const login = needsLogin(report)
    ? { owner: context.owner, repo: context.repo }
    : undefined;

  for (const thread of threads) {
    await services.qa.slack
      .postReport(thread, text, shots, login)
      .catch(() => undefined);
  }
}

async function saveNote(
  { services, context, assignment }: DeliveryRun,
  index: number,
  learned: QaLearned,
) {
  const { memory } = services;

  if (!memory) {
    return;
  }

  // A read-only memory provider keeps no testing notes.
  await unlessUnsupported(
    () =>
      memory.addTesting(
        context.owner,
        { ...learned, repository: learned.repository ?? context.repo },
        `${assignment.assignmentId}:${index}`,
      ),
    undefined,
  );
}

export async function saveTesting(run: DeliveryRun, report: QaReport) {
  if (!run.services.memory) {
    return;
  }

  for (const [index, learned] of report.learned.entries()) {
    await saveNote(run, index, learned);
  }
}
