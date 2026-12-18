import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str, BOARD } from "../checkin-actions/input";
import { visible } from "./access";
import { textValue } from "../../text";
import { sprintsOn } from "../github";
import type { BoardItem, Project } from "../github";

const sprintItems = (
  items: Array<BoardItem>,
  { project, today }: { project: Project; today: string },
  wanted: string,
) => {
  const current = new Set(
    project.iterations
      .map((f) => sprintsOn(f.iterations, today).current?.id)
      .filter(Boolean),
  );

  return items.filter((i) =>
    wanted === "none"
      ? !i.sprint
      : wanted === "current"
        ? Boolean(i.sprint && current.has(i.sprint.id))
        : i.sprint?.title === wanted,
  );
};

const missingItems = (items: Array<BoardItem>, missing: string) => {
  if (missing === "labels") {
    return items.filter((i) => i.kind === "Issue" && i.labels.length === 0);
  }

  if (missing === "type") {
    return items.filter((i) => i.kind === "Issue" && !i.type);
  }

  if (missing === "assignee") {
    return items.filter((i) => i.kind === "Issue" && i.assignees.length === 0);
  }

  if (missing === "sprint") {
    return items.filter((i) => !i.sprint);
  }

  return items;
};

const boardInput = object(
  {
    board: str(BOARD),
    column: str("only cards in this column"),
    sprint: str(
      '"current", "none" for cards with no sprint, or a sprint title',
    ),
    missing: {
      type: "string",
      enum: ["labels", "type", "assignee", "sprint"],
      description: "only cards missing this",
    },
    stale_days: {
      type: "number",
      description: "only cards not updated for this many days",
    },
    state: { type: "string", enum: ["OPEN", "CLOSED"] },
    limit: {
      type: "number",
      description: "at most this many, default 40",
    },
  },
  ["board"],
);

const filterCards = (
  cards: Array<BoardItem>,
  input: Parameters<Tool["run"]>[0],
) => {
  let items = missingItems(cards, textValue.parse(input.missing));

  if (input.stale_days) {
    const before = Date.now() - Number(input.stale_days) * 86_400_000;
    items = items.filter((i) => Date.parse(i.updatedAt) < before);
  }

  if (input.state) {
    items = items.filter((i) => i.state === input.state);
  }

  const limit = Math.min(Number(input.limit ?? 40), 100);

  return {
    total: items.length,
    cards: items.slice(0, limit).map(({ itemId: _id, ...rest }) => rest),
  };
};

export const boardItemsTool = ({ github }: AssistantDeps): Tool => ({
  spec: {
    name: "board_items",
    description:
      "Cards on a board, newest first, with their column, sprint, labels, type, assignees and state. Filter to find what needs cleaning up.",
    inputSchema: boardInput,
  },
  run: async (input, c) => {
    const board = String(input.board);
    visible(github, c, board);

    let items = (await github.items(board, c.login)).filter((i) => !i.archived);

    const project = await github.project(board);

    if (input.column) {
      const col = textValue.parse(input.column).toLowerCase();
      items = items.filter((i) =>
        Object.values(i.columns).some((v) => v.toLowerCase() === col),
      );
    }

    if (input.sprint) {
      items = sprintItems(
        items,
        { project, today: github.todayIs },
        textValue.parse(input.sprint),
      );
    }

    return filterCards(items, input);
  },
});
