import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str, BOARD } from "../checkin-actions/input";
import { visible } from "./access";
import { sprintsOn } from "../github";

export const listBoards = ({ github }: AssistantDeps): Tool => ({
  spec: {
    name: "list_boards",
    description:
      "The open project boards of one of the workspace's GitHub organizations, and whether Kado follows each.",
    inputSchema: object({ org: str("GitHub organization") }, ["org"]),
  },
  run: async ({ org }, c) => {
    visible(github, c, String(org));

    return github.listBoards(String(org));
  },
});

export const boardFields = ({ github, coordinator }: AssistantDeps): Tool => ({
  spec: {
    name: "board_fields",
    description:
      "A board's fields: single-select fields with their options (columns), iteration (sprint) fields with their sprints, and other fields. Also Kado's current settings for it, if it follows the board.",
    inputSchema: object({ board: str(BOARD) }, ["board"]),
  },
  run: async ({ board }, c) => {
    visible(github, c, String(board));
    const project = await github.project(String(board));

    const record = (await coordinator.listBoards()).find(
      (b) => b.board.toLowerCase() === String(board).toLowerCase(),
    );

    return {
      title: project.title,
      url: project.url,
      columns: project.selects.map((s) => ({
        field: s.name,
        options: s.options.map((o) => o.name),
      })),
      sprints: project.iterations.map((i) => ({
        field: i.name,
        ...sprintsOn(i.iterations, github.todayIs),
        upcoming: i.iterations.map(
          (x) => `${x.title} (${x.startDate}, ${x.duration} days)`,
        ),
      })),
      otherFields: project.others,
      kadoSettings: record?.settings,
    };
  },
});
