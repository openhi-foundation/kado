import type { ReportedItem } from "../../../checkins/changes";
import {
  compareCheckin,
  postedRecently,
  retryInProgress,
  withoutRepeats,
} from "../../../checkins/changes";
import { localTime } from "../../../checkins/hours";
import type { Coordinator } from "../../../coordinator";
import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { CheckinInput, CheckinServices } from "../input";
import { str, BOARD, object, logins } from "../input";
import { reportSummary } from "./summary";
import { reportCards } from "./facts";

export const checkinChanges = (services: CheckinServices): Tool => ({
  spec: {
    name: "checkin_changes",
    description:
      "Compare the cards you found with what the last check-in on this board reported, and remember them for the next one. Pass every open card worth reporting: its item, its state in a few words and the GitHub logins it's waiting on. Returns what's new, moved, resolved and unchanged, who each ask is waiting on (one entry per person) and whether this is the first check-in of the day. When `silent` is true, say nothing new: your final message is the nothing-to-report line. Say only what changed; on the first check-in of the day, give the full picture. An item marked `retrying` has a fresh retry running: report it if it matters, but ask nobody anything about it (no \"Let it finish?\"); it's raised again only when the retry fails or stalls. Items already sent to someone as their own DM this window are left out. When `blocked` is returned, add a Blocked section with those lines as given, one per line.",
    inputSchema: object(
      {
        board: str(BOARD),
        items: {
          type: "array",
          items: object(
            {
              item: str("owner/repo#number"),
              state: str("where it stands, in a few words"),
              waitingOn: logins("GitHub logins it's waiting on, if any"),
            },
            ["item", "state"],
          ),
        },
      },
      ["board", "items"],
    ),
  },
  run: run.bind(null, services),
});

type ReportCards = Awaited<ReturnType<typeof reportCards>>;

const saveReport = async (
  { now, coordinator }: CheckinServices,
  { board, items: withFacts }: ReportCards,
  c: AssistantContext,
) => {
  const at = now();
  const hours = await coordinator.getOrgSettings(board.split("/")[0]);
  const day = localTime(at, hours.timeZone).date;
  const previous = await coordinator.checkins.getReport(board);
  const changes = compareCheckin(previous, withFacts, day);

  const report = {
    board,
    day,
    items: withFacts,
    at: at.toISOString(),
    ...(c.assignmentId && { assignmentId: c.assignmentId }),
  };

  // Kept once the check-in posts, so a failed run doesn't hide the
  // full picture from the next one.
  if (c.assignmentId) {
    await coordinator.checkins.putPendingReport(c.assignmentId, report);
  } else {
    await coordinator.checkins.putReport(report);
  }

  return { at, previous, changes };
};

const selectReport = async (
  coordinator: Coordinator,
  { items, cards }: ReportCards,
  { at, previous, changes }: Awaited<ReturnType<typeof saveReport>>,
) => {
  // Left out: already posted on its own since the last check-in. An
  // active retry stays listed but asks nothing of anyone.
  const posted = new Set<string>();
  const retrying = new Set<string>();
  await Promise.all(
    items.map(async (i) => {
      const done = await coordinator.checkins.getItem(i.item);
      const ref = i.item.toLowerCase();

      if (postedRecently(done.actions, at, previous)) {
        posted.add(ref);
      } else if (retryInProgress(cards.get(ref)?.kado.run, at)) {
        retrying.add(ref);
      }
    }),
  );

  const quiet = (item: ReportedItem) =>
    retrying.has(item.item.toLowerCase())
      ? { ...item, waitingOn: [], retrying: true }
      : item;

  const reported = withoutRepeats(
    changes.first
      ? items
      : [...changes.new, ...changes.moved.map((m) => m.after)],
    posted,
  ).map(quiet);

  return { posted, retrying, quiet, reported };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  if (!c.checkin) {
    throw new Refused("only a check-in keeps its report");
  }

  const data = await reportCards(services, input, c);
  const saved = await saveReport(services, data, c);
  const selected = await selectReport(services.coordinator, data, saved);

  return reportSummary(services.coordinator, c, {
    ...data,
    ...saved,
    ...selected,
  });
};

export type ReportSelection = ReportCards &
  Awaited<ReturnType<typeof saveReport>> &
  Awaited<ReturnType<typeof selectReport>>;
