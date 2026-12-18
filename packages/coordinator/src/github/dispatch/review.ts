import { successfulSummary, requesterMention } from "./run";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";
import { isPermissionError } from "../app";
import { postReview, reviewOf } from "../reviews";
import { commentOn } from "./comments";
import { juniorVerdict, reviewLines } from "./junior";
import { threadFrom } from "./run";
import type { DeliveryRun } from "./run";

async function finished(run: DeliveryRun, number: number, summary: string) {
  const { context } = run;
  const review = reviewOf(summary);

  await juniorVerdict(run, number, review);

  try {
    return await verifiedReview(run, number, review);
  } catch (error) {
    if (isPermissionError(error) || error instanceof z.ZodError) {
      throw error;
    }

    await reviewFallback(run, number, review);
    const reason = error instanceof Error ? error.message : String(error);

    return `Reviewed ${context.owner}/${context.repo}#${number}, posted as a comment because GitHub refused the review (${reason}).`;
  }
}

async function reviewFallback(
  run: DeliveryRun,
  number: number,
  review: ReturnType<typeof reviewOf>,
) {
  // GitHub wouldn't take it as a review (line outside the diff, etc.):
  // the review still lands, as a comment.
  const inline = reviewLines(review).join("\n");
  await commentOn(
    run,
    number,
    [review.summary, ...(inline ? ["", inline] : [])].join("\n"),
  );
}

function failureBody({ assignment }: DeliveryRun) {
  const c = assignment.source.context ?? {};
  const reason = assignment.reason ?? "the run failed";

  return c.juniorGate
    ? `The automated review gate couldn't finish (${reason}), so this PR stays a draft until reviewed.`
    : `${requesterMention(assignment)}I couldn't finish reviewing this: ${reason}.`;
}

async function unfinished(run: DeliveryRun, number: number) {
  const { context, record, assignment } = run;
  const said = `My review of ${context.owner}/${context.repo}#${number} didn't finish${record.state === "canceled" ? " (canceled)" : `: ${assignment.reason ?? "the run failed"}`}.`;
  await juniorVerdict(run, number);

  if (record.state !== "canceled") {
    await commentOn(run, number, failureBody(run)).catch(() => undefined);
  }

  return said;
}

async function reviewMessage(run: DeliveryRun) {
  const number = Number(run.assignment.source.context?.pullNumber);
  const summary = successfulSummary(run);

  if (summary) {
    return finished(run, number, summary);
  }

  return unfinished(run, number);
}

export async function deliverReview(run: DeliveryRun) {
  const { assignment, services } = run;

  if (
    !(await services.coordinator.claimEvent("review", assignment.assignmentId))
  ) {
    return;
  }

  const said = await reviewMessage(run);
  const thread = threadFrom(assignment);

  if (thread) {
    await services.notify?.(thread, said).catch(() => undefined);
  }
}

async function verifiedReview(
  { services, context, assignment }: DeliveryRun,
  number: number,
  review: ReturnType<typeof reviewOf>,
) {
  const repoPath = `/repos/${context.owner}/${context.repo}`;

  const call = (method: string, path: string, body?: JsonValue) =>
    services.app.request(
      context.installationId,
      method,
      `${repoPath}${path}`,
      body,
      context.repo,
    );

  const url = await postReview(
    call,
    number,
    String(assignment.source.context?.headSha),
    review,
    { verify: true },
  );

  return `Reviewed ${context.owner}/${context.repo}#${number}${url ? `: <${url}|the review>` : ""}.`;
}
