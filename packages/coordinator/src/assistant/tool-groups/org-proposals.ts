import type { Tool } from "../assistant";
import type { AssistantDeps } from "./access";
import { object, str, BOARD } from "../checkin-actions/input";
import { proposalTool } from "./propose";

export const orgSettings = ({ proposals }: AssistantDeps): Array<Tool> => {
  const propose = proposalTool(proposals);

  return [
    propose(
      "org_settings",
      'Propose an organization\'s working hours, which decide when check-ins happen and nudges go out. settings: any of { timeZone: IANA zone like "America/Los_Angeles", days: ["mon",…], start: "09:00", end: "17:00", checkinEveryHours: number }. Only an owner of the organization can confirm.',
      object(
        {
          org: str("the Kado org's id, or any of its GitHub organizations"),
          settings: { type: "object" },
        },
        ["org", "settings"],
      ),
    ),
  ];
};

export const roleProposals = ({ proposals }: AssistantDeps): Array<Tool> => {
  const propose = proposalTool(proposals);

  return [
    propose(
      "role_settings",
      "Propose setting one of an organization's roles, or removing one (remove: true). text is the role as markdown: frontmatter between --- lines with description (one line the router reads to pick it, required), size (tiny, small, medium, large or huge, required), and optionally title, prefer: free, cost: free|paid, agents: [local, claude, codex], needs: [browser, figma] or none for no machine, image (a container image with its tooling); then the body, the instructions added to the agent's prompt for every task in the role. A role named after a built-in (pm, jr-engineer, sr-engineer, reviewer, qa) replaces it. Only an owner of the organization can confirm.",
      object(
        {
          org: str("the GitHub organization"),
          name: str(
            "the role's name: lowercase letters, digits and dashes, like designer",
          ),
          text: str("the role's markdown, frontmatter and body"),
          remove: {
            type: "boolean",
            description: "true to remove the organization's role",
          },
        },
        ["org", "name"],
      ),
    ),
    propose(
      "figma_write",
      "Propose letting the Designer write to an organization's Figma: the files (keys from figma.com/design/<key>) and projects (ids) it may write in, and mode add (new pages and frames only, the default) or edit (may also update frames Kado made itself, never ones people made; off unless asked). remove: true stops writes. Needs the organization's Figma connection first (`kado org figma`). Only an owner of the organization can confirm.",
      object(
        {
          org: str("the Kado org's id, or any of its GitHub organizations"),
          files: { type: "array", items: { type: "string" } },
          projects: { type: "array", items: { type: "string" } },
          mode: str("add or edit"),
          remove: { type: "boolean" },
        },
        ["org"],
      ),
    ),
  ];
};

export const orgProposals = ({ proposals }: AssistantDeps): Array<Tool> => {
  const propose = proposalTool(proposals);

  return [
    propose(
      "org_models",
      "Propose an organization's models and their settings, as YAML with models: a list of { name, size: tiny|small|medium|large|huge, cost: free|paid, agent: local|claude|codex|opencode, provider?, model?: the model id, baseUrl?: a local server's OpenAI-compatible URL } and settings: { labelPrefix: \"role:\", startLabel: \"kado\" (a label that hands an issue to Kado), approach: goal-driven|none (the development approach cards use; goal-driven unless it says), defaults: { small: <model name>, medium: … }, freeHeadStartMinutes, roleImages: { <role>: <image> } }. It replaces what's set, so include everything to keep; empty text clears it for Kado's built-ins. Only an owner of the organization can confirm.",
      object(
        {
          org: str("the GitHub organization"),
          text: str("the whole YAML"),
        },
        ["org", "text"],
      ),
    ),
    propose(
      "move_account",
      "Propose following an account's repositories to another account they moved to, such as a person's repositories into their new organization. Kado checks on GitHub which repositories moved, carries their settings, PRs and unfinished work over, links the new account to this workspace, and once nothing is left on the old one, moves its machines, working hours and notes and unlinks it. Kado must be installed on the new account first. Confirmed by someone who owns both.",
      object(
        {
          from: str("the account the repositories were on"),
          to: str("the organization or account they moved to"),
        },
        ["from", "to"],
      ),
    ),
    propose(
      "sprint_rollover",
      "Propose moving every open card in the running sprint to the next sprint.",
      object({ board: str(BOARD) }, ["board"]),
    ),
  ];
};
