import { costExplorerBill } from "../billing";
import { sendBudgetNotices } from "../budget";
import { startCheckins } from "../checkins";
import { GitHubApp, GitHubIntegration, LeadSweep } from "../github";
import { compactionTask } from "../memory";
import {
  getCoordinator,
  getDispatcher,
  getIntegrations,
  getMemory,
  leadWith,
  getGitHubSettings,
  getPullRequests,
  getWorkflowCards,
  slackInstalls,
  slackReplies,
} from "./runtime";
import { connectWaitingWorkspaces, nudgeSlowTurns, SlackApi } from "../slack";

/** Once a day; the lock is never released, so it lapses a day later. */
const COMPACTION_EVERY_MS = 24 * 60 * 60_000;
/** How often the Lead sweeps every open PR and waiting run. */
const LEAD_SWEEP_EVERY_MS = 30 * 60_000;
/** How often to look again at what waiting tasks wait on. */
const WAITS_EVERY_MS = 15 * 60_000;
/** How often to sweep ready columns for cards nothing started. */
const READY_SWEEP_EVERY_MS = 15 * 60_000;

/**
 * Scheduled backstop: expire leases, redeliver outbox records the stream
 * dispatcher missed, look again at held requests that are due, and bring
 * Kado's open PRs in line with their checks if an event was missed.
 */
export const handler = async () => {
  const coordinator = getCoordinator();
  const expired = await coordinator.expireLeases();
  const redriven = await (await getDispatcher()).redrive();
  let released = 0;
  const github = (await getIntegrations()).find("github");
  if (github instanceof GitHubIntegration) {
    for (const task of await github.recheckHolds()) {
      await coordinator.createTask(task);
      released++;
    }
  }
  // Open cards assigned to Kado that sit in a ready column with nothing
  // running on them: no event will start those.
  let readySwept = 0;
  if (
    github instanceof GitHubIntegration &&
    (await coordinator.acquireLock("ready-sweep", READY_SWEEP_EVERY_MS))
  ) {
    try {
      for (const task of await github.sweepReadyColumns()) {
        // One card that won't start mustn't strand the rest.
        try {
          // A start that got in first leaves a duplicate: not ours to count.
          if (!(await coordinator.createTask(task)).duplicate) readySwept++;
        } catch (error) {
          console.error(
            JSON.stringify({
              msg: "kado.ready_sweep_task_failed",
              title: task.title,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          msg: "kado.ready_sweep_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  let unblocked = 0;
  if (github instanceof GitHubIntegration) {
    // Waits that have all landed need only room, which opens any minute.
    unblocked += await github
      .sweepWaits({ landedOnly: true })
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({
            msg: "kado.waits_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return 0;
      });
  }
  if (
    github instanceof GitHubIntegration &&
    (await coordinator.acquireLock("dependency-waits", WAITS_EVERY_MS))
  ) {
    unblocked += await github.sweepWaits().catch((error: unknown) => {
      console.error(
        JSON.stringify({
          msg: "kado.waits_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return 0;
    });
  }
  // Workflow runs a restart or a crash left with something undone.
  let workflows = 0;
  try {
    workflows = (await (await getWorkflowCards())?.sweep()) ?? 0;
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.workflows_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  let reconciled = 0;
  let followedUp = 0;
  try {
    const pulls = await getPullRequests();
    reconciled = (await pulls?.reconcileStale()) ?? 0;
    // Feedback on Kado's PRs that has settled: answer it.
    followedUp = (await pulls?.followUps.startDue()) ?? 0;
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.pr_reconcile_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  // The Lead's sweep of open PRs and runs waiting on an answer.
  let leadPulls = 0;
  let leadAnswered = 0;
  try {
    const pulls = await getPullRequests();
    const settings = await getGitHubSettings();
    if (
      pulls &&
      settings &&
      (await coordinator.acquireLock("lead-sweep", LEAD_SWEEP_EVERY_MS))
    ) {
      const lead = leadWith(new GitHubApp(settings));
      const swept = await new LeadSweep(coordinator, pulls, lead).run();
      leadPulls = swept.pulls;
      leadAnswered = swept.answered;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.lead_sweep_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  let checkins = 0;
  try {
    checkins = await startCheckins(coordinator);
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.checkins_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  // Work held for a monthly cap goes once the cap is raised or the month
  // turns; warnings and cap notices go to the check-in channels.
  let budgetReleased = 0;
  let budgetNotices = 0;
  const replies = await slackReplies();
  try {
    budgetReleased = await coordinator.releaseHeld();
    if (replies) {
      const api = new SlackApi();
      const installs = slackInstalls();
      budgetNotices = await sendBudgetNotices(
        coordinator,
        async (team, channel, text) => {
          const install = await installs.get(team);
          if (!install) return false;
          await api.call("chat.postMessage", install.botToken, {
            channel,
            text,
          });
          return true;
        },
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.budget_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  // Kado's month-to-date count of model spend is checked against the
  // provider's bill (at most hourly); budgets use the higher figure. A gap
  // past 5% is logged for Kado's own admins, not posted to any org.
  let billGapUsd: number | undefined;
  try {
    for (const gap of await coordinator.reconcileSpend(costExplorerBill())) {
      billGapUsd = gap.gapUsd;
      console.log(
        JSON.stringify({
          msg: gap.exceeded ? "kado.spend_gap" : "kado.spend_reconciled",
          month: gap.month,
          kadoUsd: gap.kadoUsd,
          billUsd: gap.billUsd,
          gapUsd: gap.gapUsd,
          useUsd: gap.useUsd,
        }),
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.spend_reconcile_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  let nudged = 0;
  let connected = 0;
  if (replies) {
    nudged = await nudgeSlowTurns(coordinator, replies).catch(() => 0);
    connected = await connectWaitingWorkspaces(
      coordinator,
      slackInstalls(),
      new SlackApi(),
    ).catch(() => 0);
  }
  let compactions = 0;
  try {
    if (
      await coordinator.acquireLock("memory-compaction", COMPACTION_EVERY_MS)
    ) {
      const today = new Date().toISOString().slice(0, 10);
      for (const due of await getMemory().compactions()) {
        await coordinator.createTask(compactionTask(due, today));
        compactions++;
      }
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "kado.compaction_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  console.log(
    JSON.stringify({
      msg: "kado.recovery",
      expired,
      delivered: redriven.delivered,
      failed: redriven.failed.length,
      released,
      readySwept,
      unblocked,
      workflows,
      reconciled,
      followedUp,
      leadPulls,
      leadAnswered,
      checkins,
      compactions,
      nudged,
      connected,
      budgetReleased,
      budgetNotices,
      billGapUsd,
    }),
  );
  if (redriven.failed.length > 0) {
    throw new Error(`${redriven.failed.length} deliveries failed`);
  }
};
