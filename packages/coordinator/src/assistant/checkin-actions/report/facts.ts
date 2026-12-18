import type { CheckinReport } from "../../../checkins/changes";
import type { AssistantContext } from "../../assistant";
import { textValue } from "../../../text";
import type { CheckinInput, CheckinServices } from "../input";
import { loginNames, checkinItems } from "../input";
import { refuseUnreadyMerge } from "../access";
import { overview } from "../board/cards";

type OverviewCard = Awaited<ReturnType<typeof overview>>["cards"][number];

// Match Array.sort's default UTF-16 order, including stringified entry tuples.
const compareText = (a: string | string[], b: string | string[]) =>
  Number(String(a) > String(b)) - Number(String(a) < String(b));

const runState = (run: OverviewCard["kado"]["run"]) =>
  run && run !== "none" ? [run.state, run.reason ?? null] : [run ?? null, null];

const waitingState = (kado: OverviewCard["kado"]) => [
  (kado.waitingOn ?? []).toSorted(compareText),
  kado.waitingForAnswer ?? false,
];

const pullState = (kado: OverviewCard["kado"]) => [
  kado.kadosPr ?? false,
  kado.phase ?? null,
  kado.fix ?? null,
  kado.feedbackWaiting ?? 0,
];

/**
 * The facts a card's move is judged by, not the model's wording: its
 * column, run, PR validation and who it waits on.
 */
const factsOf = (card: OverviewCard): string => {
  const { kado } = card;

  return JSON.stringify([
    Object.entries(card.columns).toSorted(compareText),
    card.state ?? null,
    ...runState(kado.run),
    ...waitingState(kado),
    ...pullState(kado),
    kado.leftToPeople ?? false,
    kado.urgent?.kind ?? null,
  ]);
};

export const reportCards = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
): Promise<
  Pick<CheckinReport, "board" | "items"> & { cards: Map<string, OverviewCard> }
> => {
  const { github } = services;
  const board = String(input.board);
  github.visibleOwner(c.owners, board.split("/")[0]);

  const items = checkinItems
    .parse(input.items ?? [])
    .map((i) => ({
      item: String(i.item),
      state: textValue.parse(i.state ?? ""),
      waitingOn: loginNames.parse(i.waitingOn ?? []),
    }))
    .slice(0, 200);

  // Moved is judged by the board's facts; the wording is for display.
  const cards = new Map(
    (
      await overview(services, board, { c }).catch(() => ({ cards: [] }))
    ).cards.map((card) => [(card.issue ?? "").toLowerCase(), card]),
  );

  const withFacts = items.map((i) => {
    const card = cards.get(i.item.toLowerCase());

    return card ? { ...i, facts: factsOf(card) } : i;
  });

  // Nobody is told a PR is ready to merge unless GitHub would take it.
  for (const i of items) {
    await refuseUnreadyMerge(github, { item: i.item, text: i.state }, c);
  }

  return { board, items: withFacts, cards };
};
