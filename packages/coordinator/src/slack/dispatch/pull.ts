import { decisionOf } from "../../github/fixes";
import { shown } from "./conversation";
import { deliverySummary } from "./status";
import type { SlackRun, SlackServices } from "./run";

async function finishPull(
  run: SlackRun,
  github: NonNullable<SlackServices["github"]>,
) {
  const { context, assignment, attempt } = run;
  const { publisher, followUps, fixes } = github;

  if (context.followUp && !followUps) {
    return;
  }

  await publisher.settleSteering(context, assignment, attempt, {
    repository: `${context.owner}/${context.repo}`,
    number: Number(context.pullNumber),
  });

  const push = async () => {
    if (!attempt) {
      throw new Error("Cannot push a pull request without an attempt");
    }

    return publisher.pushOnto(context, attempt);
  };

  if (context.followUp) {
    return followUps?.finish(assignment, attempt, push);
  }

  return fixes.finish(assignment, attempt, push, (why) =>
    publisher.retitle(context, attempt, why),
  );
}

function pendingPull({ record, context }: SlackRun) {
  if (context.followUp || record.state !== "running") {
    return;
  }

  return {
    line: `Working on PR #${context.pullNumber}'s failed checks on ${record.detail?.machineName ?? "a machine"}.`,
  };
}

export async function pullStatus(run: SlackRun) {
  const { context, services, attempt } = run;

  if (!run.terminal) {
    return pendingPull(run);
  }

  if (!services.github) {
    return withoutPublisher(context);
  }

  const line = await finishPull(run, services.github);

  if (!line) {
    return;
  }

  const rest = context.followUp
    ? undefined
    : deliverySummary(attempt, decisionOf(shown(attempt)).summary);

  return { line, rest };
}

function withoutPublisher(context: SlackRun["context"]) {
  // Only check fixes still propose memory notes without a publisher.
  return context.followUp ? undefined : { line: undefined };
}
