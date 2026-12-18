import { costExplorerBill } from "../../billing";
import { sendBudgetNotices } from "../../budget";

import { startCheckins } from "../../checkins/schedule";
import type { Coordinator } from "../../coordinator";
import { compactionTask } from "../../memory";
import {
  connectWaitingWorkspaces,
  nudgeSlowTurns,
  SlackApi,
} from "../../slack";
import type { SlackReplies } from "../../slack";
import { getMemory, getOpenHiSync, slackInstalls } from "../runtime";
import { writeEvent } from "../../substrate/utils/log";
import { sweepFailure } from "./log";

/** Once a day; the lock is never released, so it lapses a day later. */
const COMPACTION_EVERY_MS = 24 * 60 * 60_000;

const recoverBudget = async (
  coordinator: Coordinator,
  replies?: SlackReplies,
) => {
  let budgetReleased = 0;
  let budgetNotices = 0;

  try {
    budgetReleased = await coordinator.releaseHeld();

    if (replies) {
      budgetNotices = await sendBudgetNotices(
        coordinator,
        (team, channel, text) => replies.notifyChannel(team, channel, text),
      );
    }
  } catch (error) {
    sweepFailure("kado.budget_failed", error);
  }

  return { budgetReleased, budgetNotices };
};

const recoverSpend = async (coordinator: Coordinator) => {
  let billGapUsd: number | undefined;

  const report = (
    gap: Awaited<ReturnType<Coordinator["reconcileSpend"]>>[number],
  ) => {
    billGapUsd = gap.gapUsd;
    writeEvent({
      msg: gap.exceeded ? "kado.spend_gap" : "kado.spend_reconciled",
      month: gap.month,
      kadoUsd: gap.kadoUsd,
      billUsd: gap.billUsd,
      gapUsd: gap.gapUsd,
      useUsd: gap.useUsd,
    });
  };

  try {
    for (const gap of await coordinator.reconcileSpend(costExplorerBill())) {
      report(gap);
    }
  } catch (error) {
    sweepFailure("kado.spend_reconcile_failed", error);
  }

  return billGapUsd;
};

const recoverSlack = async (
  coordinator: Coordinator,
  replies?: SlackReplies,
) => {
  if (!replies) {
    return { nudged: 0, connected: 0 };
  }

  const nudged = await nudgeSlowTurns(coordinator, replies).catch(() => 0);

  const connected = await connectWaitingWorkspaces(
    coordinator,
    slackInstalls(),
    new SlackApi(),
  ).catch(() => 0);

  return { nudged, connected };
};

const recoverMemory = async (coordinator: Coordinator) => {
  let compactions = 0;

  try {
    if (
      !(await coordinator.acquireLock("memory-compaction", COMPACTION_EVERY_MS))
    ) {
      return 0;
    }

    const today = new Date().toISOString().slice(0, 10);

    const schedule = async (due: Parameters<typeof compactionTask>[0]) => {
      await coordinator.createTask(compactionTask(due, today));
      compactions++;
    };

    for (const due of await getMemory().compactions()) {
      await schedule(due);
    }
  } catch (error) {
    sweepFailure("kado.compaction_failed", error);
  }

  return compactions;
};

const recoverSync = async () => {
  try {
    const drained = Object.values((await getOpenHiSync()?.drainAll()) ?? {});

    return drained.reduce((n, r) => n + r.sent, 0);
  } catch (error) {
    sweepFailure("kado.openhi_sync_failed", error);

    return 0;
  }
};

export const maintain = async (
  coordinator: Coordinator,
  replies?: SlackReplies,
) => {
  const openhiSent = await recoverSync();
  let checkins = 0;

  try {
    checkins = await startCheckins(coordinator);
  } catch (error) {
    sweepFailure("kado.checkins_failed", error);
  }

  const budget = await recoverBudget(coordinator, replies);
  const billGapUsd = await recoverSpend(coordinator);
  const slack = await recoverSlack(coordinator, replies);
  const compactions = await recoverMemory(coordinator);

  return { checkins, openhiSent, compactions, ...slack, ...budget, billGapUsd };
};
