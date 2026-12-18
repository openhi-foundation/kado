import type { Coordinator } from "../coordinator";
import type { OrgMemoryProvider } from "../memory-provider";
import type { Tool } from "./assistant";
import type { AssistantGitHub } from "./github";

import { boardOverview } from "./checkin-actions/board/overview";
import { checkinChanges } from "./checkin-actions/report/changes";
import { urgentDm } from "./checkin-actions/urgent/dm";
import { itemActivity } from "./checkin-actions/item-activity";
import { checkMerge } from "./checkin-actions/merge/readiness";
import { clearBlockers } from "./checkin-actions/merge/clear";
import { nudge } from "./checkin-actions/nudge";
import { requestReview } from "./checkin-actions/merge/review";
import { retryWork } from "./checkin-actions/retry";
import { pmRelease } from "./checkin-actions/board/release";
import { pmCloseDone } from "./checkin-actions/board/close";
import { pmReplenish } from "./checkin-actions/board/replenish";
import { limits } from "./checkin-actions/limits";
import { rememberPerson } from "./checkin-actions/remember";

/** Nudges one check-in may send, and working days between nudges on one item. */
export const NUDGES_PER_CHECKIN = 5;

export const NUDGE_EVERY_WORKING_DAYS = 2;

/** Times a check-in may restart Kado's own work on one issue. */
export const MAX_RETRIES = 2;

/**
 * Tools for keeping work moving, like a teammate would: see where every card
 * stands, read what's been said, and nudge, ask for reviews or restart
 * Kado's own work. Everything that acts is limited in code: followed
 * boards only, working hours only, a few nudges per check-in and one per
 * item every couple of working days.
 */
export const checkinTools = (deps: {
  readonly github: AssistantGitHub;
  readonly coordinator: Coordinator;
  readonly memory?: OrgMemoryProvider;
  readonly now?: () => Date;
  /** Send a DM to a Slack person. */
  readonly direct?: (
    team: string,
    user: string,
    text: string,
  ) => Promise<string>;
}): Array<Tool> => {
  const { github, coordinator } = deps;
  const now = deps.now ?? (() => new Date());

  const services = {
    deps,
    github,
    coordinator,
    now,
    NUDGES_PER_CHECKIN,
    NUDGE_EVERY_WORKING_DAYS,
    MAX_RETRIES,
  };

  return [
    boardOverview(services),
    checkinChanges(services),
    urgentDm(services),
    itemActivity(services),
    checkMerge(services),
    clearBlockers(services),
    nudge(services),
    requestReview(services),
    retryWork(services),
    pmRelease(services),
    pmCloseDone(services),
    pmReplenish(services),
    limits(services),
    rememberPerson(services),
  ];
};
