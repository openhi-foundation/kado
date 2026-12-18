import type { AssistantContext, Tool } from "../../assistant";
import { textValue } from "../../../text";
import type { CheckinInput, CheckinServices } from "../input";
import { str, BOARD, object } from "../input";
import { overview } from "./cards";

export const boardOverview = (services: CheckinServices): Tool => ({
  spec: {
    name: "board_overview",
    description:
      "Every open card on a board with where Kado stands on it: its run (queued, running, waiting for an answer or on other issues and PRs to land, finished or none), its PR's validation and fix state, feedback waiting, and when Kado last nudged anyone. Start a check-in here.",
    inputSchema: object(
      {
        board: str(BOARD),
        column: str("only cards in this column"),
      },
      ["board"],
    ),
  },
  run: run.bind(null, services),
});

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator } = services;
  const board = String(input.board);
  github.visibleOwner(c.owners, board.split("/")[0]);

  const { items, cards } = await overview(services, board, {
    c,
    only: input.column ? textValue.parse(input.column) : undefined,
  });

  const result = { board, total: items.length, cards };
  const lead = await leadNote(coordinator, board);

  return lead ? { ...result, lead } : result;
};

const leadNote = async (
  coordinator: CheckinServices["coordinator"],
  board: string,
) => {
  // Near its share of the budget the Lead does less, and the check-in says so.
  const lead = await coordinator
    .leadSpend(board.split("/")[0])
    .catch(() => undefined);

  if (!lead || !(lead.near || lead.over)) {
    return;
  }

  return {
    note: lead.over
      ? "The Lead has used its share of the monthly budget: it answers nothing and reads no PRs until the month turns or the share is raised."
      : "The Lead is near its share of the monthly budget: it answers questions but skips sweeps and PR reviews.",
    spentUsd: Math.round(lead.spentUsd * 100) / 100,
    budgetUsd: Math.round(lead.budgetUsd * 100) / 100,
  };
};
