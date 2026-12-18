import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str, BOARD } from "../checkin-actions/input";
import { proposalTool } from "./propose";

const issueInput = object(
  {
    repository: str("owner/repo"),
    title: str("issue title"),
    body: str("issue body, Markdown"),
    labels: { type: "array", items: { type: "string" } },
    type: str("an issue type the organization has"),
    board: str("the board to add it to: its name, or owner/number"),
    column: str("column to put it in"),
    sprint: { type: "string", enum: ["current", "next", "none"] },
  },
  ["repository", "title"],
);

export const settingsProposals = ({
  proposals,
}: AssistantDeps): Array<Tool> => {
  const propose = proposalTool(proposals);

  return [
    propose(
      "board_settings",
      'Propose following a board, or changing how Kado follows it. settings: { field: the column field (usually "Status"); columns: { queued?, working?, review?, stuck?, testing? } each an existing column name, testing being where Kado moves a card when its PR merges, for boards that test merged work before it\'s done; ready?: columns a card must be in before Kado starts; rules?: how cards are worked here in plain words (who or what may start from where), applied by a small model within the limits Kado always keeps; issues: { sprintField, sprint: "current"|"leave", labels: "required"|"optional", type: "required"|"optional" }; notes: what the agent should know for every issue on the board }. Only an owner of the board\'s organization can confirm.',
      object({ board: str(BOARD), settings: { type: "object" } }, [
        "board",
        "settings",
      ]),
    ),
    propose(
      "repository_settings",
      'Propose how Kado works in a repository. settings: { base?: branch PRs target; branch: template with {type},{slug},{id} (include {id}); types?: map of PR title type to branch type, "*" as fallback; checks?: "none" or { draft: [check names that run on draft PRs], ready: [checks that only run after ready] } using real check names; notes: what the agent should know, including how to test here; related?: [{ repository: "owner/repo", note: how they relate, such as which files a sync overwrites }] checked out beside it, kept as they are when left out }. It replaces the other current settings, so start from what repository_facts returns. Also when someone corrects a fact about the repository. Someone with admin or maintain confirms.',
      object({ repository: str("owner/repo"), settings: { type: "object" } }, [
        "repository",
        "settings",
      ]),
    ),
    propose(
      "channel_default",
      "Propose making a repository this channel's default, for requests that don't name one.",
      object({ repository: str("owner/repo") }, ["repository"]),
    ),
    propose(
      "issue",
      "Propose opening an issue that follows the board's rules: use only labels and issue types the repository and organization have, and the board's columns and sprint conventions.",
      issueInput,
    ),
  ];
};

export const cardProposals = ({ proposals }: AssistantDeps): Array<Tool> => {
  const propose = proposalTool(proposals);

  return [
    propose(
      "card_changes",
      "Propose cleaning up cards on a board: move columns, set or clear sprints, add labels, close issues, archive cards. List every card.",
      object(
        {
          board: str(BOARD),
          changes: {
            type: "array",
            items: object(
              {
                issue: str("owner/repo#12"),
                column: str("column to move to"),
                sprint: { type: "string", enum: ["current", "next", "none"] },
                add_labels: { type: "array", items: { type: "string" } },
                close: { type: "boolean" },
                archive: { type: "boolean" },
              },
              ["issue"],
            ),
          },
        },
        ["board", "changes"],
      ),
    ),
    propose(
      "checkin_here",
      "Propose checking in on a followed board in this channel during its organization's working hours (or stopping, with enabled false). Only an owner of the board's organization can confirm.",
      object(
        {
          board: str(BOARD),
          enabled: { type: "boolean", description: "false to stop" },
        },
        ["board"],
      ),
    ),
  ];
};
