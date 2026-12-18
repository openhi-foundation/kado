import { z } from "zod";
import {
  GitHubApp,
  LeadSweep,
  DrinkingSweep,
  isPermissionError,
} from "../../github";
import type { GitHubIntegration, LeadSweepResult } from "../../github";
import type { Coordinator } from "../../coordinator";
import type { SlackReplies } from "../../slack";
import {
  getPullRequests,
  getGitHubSettings,
  getBoards,
  leadWith,
} from "../runtime";
import { sweepFailure } from "./log";

/** How often the Lead sweeps every open PR and waiting run. */
const LEAD_SWEEP_EVERY_MS = 30 * 60_000;

/**
 * Run the Lead's scheduled sweep (open PRs, stalled questions, and
 * base-branch CI breakages). Rethrows CoordinatorError, permission errors,
 * and schema validation errors fail-closed per caller contract; transient
 * errors are logged and isolated.
 */
export const runLeadSweep = async (
  sweep: Pick<LeadSweep, "run">,
): Promise<LeadSweepResult> => {
  try {
    return await sweep.run();
  } catch (error) {
    sweepFailure("kado.lead_sweep_failed", error);

    if (leadFailureIsFatal(error)) {
      throw error;
    }

    return {
      pulls: 0,
      answered: 0,
      skipped: [],
      baseCiOpened: 0,
      baseCiStarted: 0,
    };
  }
};

export const recoverPulls = async () => {
  let reconciled = 0;
  let followedUp = 0;

  try {
    const pulls = await getPullRequests();

    if (pulls) {
      reconciled = await pulls.reconcileStale();
      followedUp = await pulls.followUps.startDue();
    }
  } catch (error) {
    sweepFailure("kado.pr_reconcile_failed", error);
  }

  return { reconciled, followedUp };
};

export const recoverLead = async (
  coordinator: Coordinator,
  github?: GitHubIntegration,
  replies?: SlackReplies,
) => {
  let counts = {
    leadPulls: 0,
    leadAnswered: 0,
    baseCiOpened: 0,
    baseCiStarted: 0,
  };

  try {
    const scheduled = await scheduledLead(coordinator, github, replies);

    if (!scheduled) {
      return counts;
    }

    const { app, boards, sweep } = scheduled;
    const swept = await runLeadSweep(sweep);
    counts = {
      leadPulls: swept.pulls,
      leadAnswered: swept.answered,
      baseCiOpened: swept.baseCiOpened,
      baseCiStarted: swept.baseCiStarted,
    };

    if (boards) {
      await new DrinkingSweep(coordinator, boards, app).run();
    }
  } catch (error) {
    reportLeadFailure(error);
  }

  return counts;
};

const scheduledLead = async (
  coordinator: Coordinator,
  github?: GitHubIntegration,
  replies?: SlackReplies,
) => {
  const pulls = await getPullRequests();
  const settings = await getGitHubSettings();

  if (
    !pulls ||
    !settings ||
    !(await coordinator.acquireLock("lead-sweep", LEAD_SWEEP_EVERY_MS))
  ) {
    return undefined;
  }

  const app = new GitHubApp(settings);

  const lead = leadWith(app);
  const boards = await getBoards();

  const sweep = new LeadSweep(coordinator, pulls, lead, undefined, undefined, {
    app,
    boards,
    integration: github,
    notifySlack: replies?.notifyChannel.bind(replies),
  });

  return { app, boards, sweep };
};

const leadFailureIsFatal = (cause: unknown) =>
  isPermissionError(cause) || cause instanceof z.ZodError;

const reportLeadFailure = (cause: unknown) => {
  if (leadFailureIsFatal(cause)) {
    throw cause;
  }

  sweepFailure("kado.lead_sweep_failed", cause);
};
