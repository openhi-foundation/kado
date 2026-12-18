import type { ReplenishPolicy } from "@kado/protocol";
import type { Capacity } from "./capacity";
import { boardCapacity, candidatesFor } from "./capacity";
import type { ReplenishmentProposal } from "../../../checkins/pm";
import { nextReplenishProposalDetail } from "../../../checkins/pm";
import type { Coordinator, BoardRecord } from "../../../coordinator";
import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { CheckinInput, CheckinServices } from "../input";
import { str, BOARD, object } from "../input";
import { findBoard } from "../access";

export const pmReplenish = (services: CheckinServices): Tool => ({
  spec: {
    name: "pm_replenish",
    description:
      "Check-ins only, as the PM: compute the ordered batch promotion of backlog cards to the board's first ready column under its opt-in replenish policy, respecting ready target, WIP room, budget, dependencies, and scope. Never moves GitHub cards itself; records proposal state and returns cardChanges for propose_card_changes.",
    inputSchema: object(
      {
        board: str(BOARD),
      },
      ["board"],
    ),
  },
  run: run.bind(null, services),
});

const noteProposal = async (
  coordinator: Coordinator,
  proposal: ReplenishmentProposal,
  mode: ReplenishPolicy["mode"],
) => {
  if (mode !== "propose" || !proposal.candidates.length) {
    return;
  }

  const existing = await coordinator.checkins.getItem(proposal.board);
  const detail = nextReplenishProposalDetail(existing.actions[0], proposal);

  if (detail !== undefined) {
    await coordinator.checkins.noteAction(
      proposal.board,
      "replenish_propose",
      detail,
    );
  }
};

type ReplenishTarget = { policy: ReplenishPolicy; targetColumn: string };

const replenishBoard = async (
  services: CheckinServices,
  record: BoardRecord,
  target: ReplenishTarget,
) => {
  const { github, coordinator } = services;
  const { policy, targetColumn } = target;
  const capacity = await boardCapacity(services, record);
  const { overBudget, idleWipSlots, readyCount } = capacity;

  const base = capacitySummary(record.board, target, capacity);

  if (
    overBudget ||
    readyCount >= policy.targetReadyCount ||
    !(idleWipSlots > 0)
  ) {
    return { ...base, candidates: [], cardChanges: [] };
  }

  const selected = await candidatesFor(services, policy, capacity);

  await noteProposal(
    coordinator,
    {
      board: record.board,
      targetColumn,
      readyCount,
      targetReadyCount: policy.targetReadyCount,
      candidates: selected,
    },
    policy.mode,
  );

  return {
    ...base,
    candidates: selected,
    cardChanges: selected.map((s) => ({
      issue: s.ref,
      column: targetColumn,
      ...(github.kadoLogin && { add_assignees: [github.kadoLogin] }),
    })),
  };
};

const requireBoard = async (
  { github, coordinator }: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const board = String(input.board);
  github.visibleOwner(c.owners, board.split("/")[0]);
  const record = await findBoard(coordinator, board);

  if (!record) {
    throw new Refused(`${board} isn't a board Kado follows`);
  }

  return record;
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  if (!c.checkin) {
    throw new Refused("only a check-in computes replenishment");
  }

  const record = await requireBoard(services, input, c);
  const policy = record.settings.replenish;
  const targetColumn = record.settings.ready?.[0];

  if (!policy || !targetColumn) {
    return {
      board: record.board,
      enabled: false,
      candidates: [],
      cardChanges: [],
    };
  }

  return replenishBoard(services, record, { policy, targetColumn });
};

const capacitySummary = (
  board: string,
  { policy, targetColumn }: ReplenishTarget,
  { readyCount, overBudget, idleWipSlots }: Capacity,
) => ({
  board,
  enabled: true,
  mode: policy.mode,
  targetColumn,
  readyCount,
  targetReadyCount: policy.targetReadyCount,
  idleWipSlots: Number.isFinite(idleWipSlots) ? idleWipSlots : null,
  overBudget,
});
