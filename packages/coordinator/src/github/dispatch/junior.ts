import type { JuniorPullRecord } from "../../coordinator";
import type { reviewOf } from "../reviews";
import type { DeliveryRun } from "./run";

type Review = ReturnType<typeof reviewOf>;

export function reviewLines(review: Review) {
  return review.comments.map(
    (c) => `- \`${c.path}\` line ${c.line}: ${c.body}`,
  );
}

function outcome(review?: Review) {
  if (!review?.structured) {
    return "incomplete";
  }

  return review.blocking ? "blocking" : "passed";
}

function updatedJunior(
  junior: JuniorPullRecord,
  state: ReturnType<typeof outcome>,
) {
  const updated = { ...junior };

  if (junior.review) {
    updated.review = { ...junior.review, state };
  }

  if (state === "blocking") {
    updated.takenOver = {
      at: new Date().toISOString(),
      reason: "the Reviewer found blocking problems",
    };
  }

  return updated;
}

function canReview(
  junior: JuniorPullRecord | undefined,
): junior is JuniorPullRecord {
  return (
    junior !== undefined &&
    !junior.takenOver &&
    (!junior.review?.state || junior.review.state === "running")
  );
}

/**
 * The Reviewer's review of a Jr Engineer's PR is in. Nothing blocking in a
 * structured verdict: passed and people are asked next. Blocking: a Sr
 * Engineer takes over. Missing or malformed verdict: stays incomplete so
 * broken reviews never silently pass the gate or skew local-model metrics.
 */
export async function juniorVerdict(
  run: DeliveryRun,
  number: number,
  review?: Review,
) {
  if (!run.assignment.source.context?.juniorGate) {
    return;
  }

  await recordVerdict(run, number, review);
}

async function recordVerdict(
  run: DeliveryRun,
  number: number,
  review?: Review,
) {
  const { services, context } = run;
  const repository = `${context.owner}/${context.repo}`;
  const pr = await services.coordinator.getPullRequest(repository, number);
  const junior = pr?.junior;

  if (!canReview(junior)) {
    return;
  }

  const state = outcome(review);
  await services.coordinator.updatePullRequest(repository, number, {
    junior: updatedJunior(junior, state),
    applied: null,
  });

  if (review?.structured) {
    await applyReview(run, review, {
      junior,
      repository,
      number,
      blocking: state === "blocking",
    });
  }
}

async function applyReview(
  { services }: DeliveryRun,
  review: Review,
  {
    junior,
    repository,
    number,
    blocking,
  }: {
    junior: JuniorPullRecord;
    repository: string;
    number: number;
    blocking: boolean;
  },
) {
  // Only a local model's work counts toward the repository's record.
  if (junior.local) {
    await services.coordinator
      .recordLocalOutcome(repository, {
        ok: !blocking,
        reason: blocking
          ? "the Reviewer found blocking problems"
          : "the Reviewer passed it",
        ref: `${repository}#${number}`,
      })
      .catch(() => undefined);
  }

  if (blocking) {
    await services.followUps.seniorTakeover(
      repository,
      number,
      "the Reviewer found problems that must be fixed",
      [
        "The Reviewer's review:",
        "",
        review.summary,
        ...reviewLines(review),
      ].join("\n"),
    );
  }
}
