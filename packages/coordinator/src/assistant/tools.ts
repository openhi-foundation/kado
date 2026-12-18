import type { AssistantDeps } from "./tool-groups/access";
import { actionTools } from "./action-tools";
import type { Tool } from "./assistant";
import { z } from "zod";
import { checkinTools } from "./checkin-tools";
import { listBoards, boardFields } from "./tool-groups/boards";
import { boardItemsTool } from "./tool-groups/items";
import { repositoryTools, repositoryReads } from "./tool-groups/repositories";
import {
  settingsProposals,
  cardProposals,
} from "./tool-groups/board-proposals";
import {
  orgSettings,
  roleProposals,
  orgProposals,
} from "./tool-groups/org-proposals";
import { listRoles } from "./tool-groups/roles";
import { rememberTool, forgetTool, askKadoTeam } from "./tool-groups/channel";
import { slackMentions, linkPerson } from "./tool-groups/people";
import { connectorTools } from "./tool-groups/connectors";

const boardNameInput = z.string();

// People call boards by name: turn it into the board before any tool runs.
const withResolvedBoard = (
  tool: Tool,
  github: AssistantDeps["github"],
): Tool => ({
  ...tool,
  run: async (input, c) => {
    const board = boardNameInput.safeParse(input.board);

    return tool.run(
      board.success
        ? {
            ...input,
            board: await github.resolveBoard(board.data, c.owners),
          }
        : input,
      c,
    );
  },
});

/**
 * The assistant's tools. Reads see only the workspace's organizations and
 * repositories the person can read; writes are only ever proposals a person
 * confirms.
 */
export const assistantTools = (deps: AssistantDeps): Array<Tool> => {
  const tools = [
    listBoards(deps),
    boardFields(deps),
    boardItemsTool(deps),
    ...repositoryTools(deps),
    ...repositoryReads(deps),
    ...settingsProposals(deps),
    ...cardProposals(deps),
    ...orgSettings(deps),
    listRoles(deps),
    ...roleProposals(deps),
    ...orgProposals(deps),
    rememberTool(deps),
    forgetTool(deps),
    askKadoTeam(deps),
    slackMentions(deps),
    linkPerson(deps),
    ...checkinTools({
      github: deps.github,
      coordinator: deps.coordinator,
      memory: deps.memory,
      direct: deps.direct,
    }),
    ...actionTools({
      github: deps.github,
      coordinator: deps.coordinator,
      proposals: deps.proposals,
      followUps: deps.followUps,
      startIssue: deps.startIssue,
      threadImages: deps.threadImages,
      waits: deps.waits,
      shelve: deps.shelve,
      qa: deps.qa,
      secrets: deps.secrets,
    }),
    ...connectorTools(deps),
  ];

  return tools.map((tool) => withResolvedBoard(tool, deps.github));
};
