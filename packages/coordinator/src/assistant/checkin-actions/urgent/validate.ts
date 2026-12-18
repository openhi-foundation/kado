import type { UrgentItem } from "../../../checkins/changes";
import { unansweredNudges, URGENT_REASONS } from "../../../checkins/changes";
import type { Coordinator } from "../../../coordinator";
import type { AssistantContext } from "../../assistant";
import { Refused } from "../../assistant";
import type { AssistantGitHub } from "../../github";
import { parseRef } from "../../github";
import type { CheckinServices } from "../input";
import type { UrgentAsk } from "./select";

const checkLink = (
  github: AssistantGitHub,
  c: AssistantContext,
  i: UrgentAsk,
) => {
  const { owner, repo, number } = parseRef(i.item);
  github.visibleOwner(c.owners, owner);

  const link = new RegExp(
    `^https://github\\.com/${owner}/${repo}/(issues|pull)/${number}(?:[/?#].*)?$`,
    "i",
  );

  if (!link.test(i.url)) {
    throw new Refused(`${i.item}'s link doesn't go to it`);
  }

  if (
    /\b(merge|review)/i.test(`${i.ask} ${i.pick}`) &&
    !/\/pull\/\d+/.test(i.url)
  ) {
    throw new Refused(
      `${i.item} isn't a PR: a merge or review ask is about the PR itself, so give its owner/repo#N and its /pull/ link, with the run's issue only as a second link in the ask`,
    );
  }
};

const verifyUrgency = async (coordinator: Coordinator, i: UrgentAsk) => {
  if (i.reason === "nudged_twice_no_reply") {
    const done = await coordinator.checkins.getItem(i.item);

    if (unansweredNudges(done.actions) < 2) {
      throw new Refused(`${i.item} hasn't been nudged twice unanswered`);
    }
  }
};

const checkAsk = (i: UrgentAsk): UrgentItem => {
  const reason = URGENT_REASONS.find((value) => value === i.reason);

  if (!reason) {
    throw new Refused(`${i.item} isn't urgent: ${i.reason}`);
  }

  if (!i.ask || !i.pick || !i.url) {
    throw new Refused(`${i.item} needs an ask, your pick and a link`);
  }

  return { ...i, reason };
};

export const validateAsks = async (
  { github, coordinator }: CheckinServices,
  c: AssistantContext,
  asks: UrgentAsk[],
) => {
  const items: UrgentItem[] = [];

  for (const ask of asks) {
    const i = checkAsk(ask);
    checkLink(github, c, i);
    await verifyUrgency(coordinator, i);
    items.push(i);
  }

  return items;
};
