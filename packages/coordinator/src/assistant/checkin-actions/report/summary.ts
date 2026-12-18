import type { CheckinChanges } from "../../../checkins/changes";
import {
  blockedSummary,
  groupByPerson,
  withoutRepeats,
} from "../../../checkins/changes";
import type { Coordinator } from "../../../coordinator";
import type { AssistantContext } from "../../assistant";
import type { ReportSelection } from "./changes";

const rememberAsks = async (
  coordinator: Coordinator,
  c: AssistantContext,
  reported: ReportSelection["reported"],
) => {
  // Remember who was asked, so their reply (channel or DM) counts.
  const groups = groupByPerson(reported);

  const found = await coordinator.slackMentions(
    c.team,
    groups.map((g) => g.person),
  );

  const remember = async (g: (typeof groups)[number]) => {
    const who = found.get(g.person.toLowerCase());

    if (who) {
      await coordinator.checkins.addAsks(c.team, who.user, g.items);
    }
  };

  for (const g of groups) {
    await remember(g);
  }

  return groups;
};

const blockedItems = async (
  coordinator: Coordinator,
  { board, cards, posted, retrying, at, changes }: ReportSelection,
) => {
  // Cards blocked on a person for over a day, first check-in only.
  const owner = board.split("/")[0].toLowerCase();

  // Only cards still open on this board: a closed or moved issue keeps
  // its blockedAt, so it must not be listed.
  const blockedCards = (await coordinator.listBlockedTasks())
    .filter(
      (t) => String(t.source.context?.owner ?? "").toLowerCase() === owner,
    )
    .map((t) => ({
      item: `${t.source.context?.owner}/${t.source.context?.repo}#${t.source.context?.issueNumber}`,
      since: t.blockedAt ?? "",
    }))
    .filter((b) => cards.has(b.item.toLowerCase()))
    .filter((b) => !posted.has(b.item.toLowerCase()))
    .filter((b) => !retrying.has(b.item.toLowerCase()));

  return blockedSummary(blockedCards, at, changes.first);
};

const reportSilent = (changes: CheckinChanges, added: number, moved: number) =>
  changes.silent ||
  (!changes.first && !added && !moved && !changes.resolved.length);

export const reportSummary = async (
  coordinator: Coordinator,
  c: AssistantContext,
  selection: ReportSelection,
) => {
  const { reported, changes, posted, quiet } = selection;
  const groups = await rememberAsks(coordinator, c, reported);
  const blocked = await blockedItems(coordinator, selection);

  if (c.assignmentId) {
    await coordinator.checkins.noteSurfaced(
      c.assignmentId,
      reported.map((i) => i.item),
    );
  }

  const newItems = withoutRepeats(changes.new, posted).map(quiet);

  const movedItems = changes.moved
    .filter((m) => !posted.has(m.after.item.toLowerCase()))
    .map((m) => ({ ...m, after: quiet(m.after) }));

  return {
    ...changes,
    silent: reportSilent(changes, newItems.length, movedItems.length),
    new: newItems,
    moved: movedItems,
    ...(blocked.length > 0 && { blocked }),
    unchanged: changes.first
      ? withoutRepeats(changes.unchanged, posted).map(quiet)
      : changes.unchanged.length,
    waitingOn: groups,
  };
};
