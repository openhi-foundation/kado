import { retryFacts } from "../retry";
import { retryInProgress } from "../../../checkins/changes";
import type { AssistantContext } from "../../assistant";
import { Refused } from "../../assistant";
import { parseRef } from "../../github";
import { textValue } from "../../../text";
import type { CheckinInput, CheckinServices } from "../input";
import { checkinItems } from "../input";
import { refuseUnreadyMerge } from "../access";

const latestRun = async (
  coordinator: CheckinServices["coordinator"],
  nodeId: string,
) => {
  const task = await coordinator.taskForConversation(`github:${nodeId}`);
  const last = task?.assignmentIds.at(-1);

  return last ? coordinator.getAssignment(last) : undefined;
};

/** Whether the issue's latest run is a retry still going. */
const retryRunning = async (
  { github, coordinator }: CheckinServices,
  ref: string,
  at: Date,
): Promise<boolean> => {
  const issue = await github.issue(ref).catch(() => undefined);

  if (!issue) {
    return false;
  }

  const run = await latestRun(coordinator, issue.node_id);

  return retryInProgress(run ? retryFacts(run) : "none", at);
};

const readAsks = (input: CheckinInput) => {
  const asked = checkinItems
    .parse(
      Array.isArray(input.items)
        ? input.items.slice(0, 10)
        : (input.items ?? []),
    )
    .map((i) => ({
      item: String(i.item),
      reason: String(i.reason),
      ask: textValue.parse(i.ask ?? ""),
      pick: textValue.parse(i.pick ?? ""),
      url: textValue.parse(i.url ?? ""),
      ...(Boolean(i.title) && { title: textValue.parse(i.title) }),
    }));

  if (!asked.length) {
    throw new Refused("name what's urgent");
  }

  return asked;
};

export type UrgentAsk = ReturnType<typeof readAsks>[number];

const checkRemaining = (
  items: UrgentAsk[],
  repeats: string[],
  retrying: string[],
) => {
  if (items.length) {
    return;
  }

  if (repeats.length && !retrying.length) {
    throw new Refused(
      `${repeats.join(", ")} already in this check-in's summary; it isn't sent again as a DM`,
    );
  }

  throw new Refused(
    `${retrying.join(", ")} ${retrying.length === 1 ? "has" : "have"} a retry running; nobody is asked until it fails or stalls`,
  );
};

export const selectAsks = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator, now } = services;
  const asked = readAsks(input);
  // A fresh retry running isn't a decision for anyone: not asked until
  // it fails or stalls.
  const items: typeof asked = [];
  const retrying: Array<string> = [];
  const repeats: Array<string> = [];

  const seen = new Set(
    c.assignmentId
      ? await coordinator.checkins.getSurfaced(c.assignmentId)
      : [],
  );

  const select = async (i: UrgentAsk) => {
    github.visibleOwner(c.owners, parseRef(i.item).owner);
    await refuseUnreadyMerge(
      github,
      { item: i.item, text: `${i.ask} ${i.pick}` },
      c,
    );

    if (seen.has(i.item.toLowerCase())) {
      repeats.push(i.item);
    } else if (await retryRunning(services, i.item, now())) {
      retrying.push(i.item);
    } else {
      items.push(i);
    }
  };

  for (const i of asked) {
    await select(i);
  }

  checkRemaining(items, repeats, retrying);

  return { items, leftOut: [...retrying, ...repeats] };
};
