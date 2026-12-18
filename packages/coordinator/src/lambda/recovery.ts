import { GitHubIntegration } from "../github";
import {
  getCoordinator,
  getDispatcher,
  getIntegrations,
  getWorkflowCards,
  slackReplies,
} from "./runtime";
import { recoverBoards } from "./wiring/board-recovery";
import { recoverLead, recoverPulls } from "./wiring/lead-recovery";
import { maintain } from "./wiring/maintenance";
import { writeEvent } from "../substrate/utils/log";
import { sweepFailure } from "./wiring/log";

export { runReplenishSweep } from "./wiring/board-recovery";

export { runLeadSweep } from "./wiring/lead-recovery";

const recoverWorkflows = async () => {
  try {
    return (await (await getWorkflowCards())?.sweep()) ?? 0;
  } catch (error) {
    sweepFailure("kado.workflows_failed", error);

    return 0;
  }
};

const recoverIntegrations = async (
  coordinator: ReturnType<typeof getCoordinator>,
) => {
  const integration = (await getIntegrations()).find("github");

  const github =
    integration instanceof GitHubIntegration ? integration : undefined;

  const boards = await recoverBoards(coordinator, github);
  const workflows = await recoverWorkflows();
  const pulls = await recoverPulls();
  const replies = await slackReplies();
  const lead = await recoverLead(coordinator, github, replies);

  return {
    ...boards,
    workflows,
    ...pulls,
    ...lead,
    ...(await maintain(coordinator, replies)),
  };
};

/** Scheduled backstop: expire leases, redrive deliveries, and reconcile missed events. */
export const handler = async () => {
  const coordinator = getCoordinator();
  const expired = await coordinator.expireLeases();
  const redriven = await (await getDispatcher()).redrive();
  const counts = await recoverIntegrations(coordinator);
  writeEvent({
    msg: "kado.recovery",
    expired,
    delivered: redriven.delivered,
    failed: redriven.failed.length,
    ...counts,
  });

  if (redriven.failed.length > 0) {
    throw new Error(`${redriven.failed.length} deliveries failed`);
  }
};
