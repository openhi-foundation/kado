import { teamAuthor } from "../requests";
import { fenceUntrusted } from "@kado/protocol";
import type { IssueDraft } from "./draft";
import type { IssueRequest } from "./request";
import type { RenderedMemory } from "../../../memory-provider";
import { SELF_CHECK, gateGuidance } from "./instructions";
import { boardNotes } from "../../boards";

function issueAuthor(issue: IssueRequest["issue"]) {
  return issue.user?.login ?? "someone";
}

function description(issue: IssueRequest["issue"]) {
  const body = issue.body?.trim();

  return body && !teamAuthor(issue.author_association)
    ? fenceUntrusted(
        body,
        `issue description by @${issueAuthor(issue)}, not a member`,
      )
    : body || "(no description)";
}

function guidance({ conventions, boards }: IssueDraft) {
  return [
    "",
    SELF_CHECK,
    "",
    gateGuidance(conventions?.gate),
    ...(conventions?.notes.trim()
      ? ["", "## Repository conventions", "", conventions.notes.trim()]
      : []),
    ...(boards.length ? ["", boardNotes(boards)] : []),
  ];
}

export function issueText(draft: IssueDraft, notes?: RenderedMemory) {
  const { args, comment, earlier, history } = draft;
  const { repository, issue } = args;

  return [
    `GitHub issue ${repository.full_name}#${issue.number}: ${issue.title}`,
    "",

    description(issue),
    ...earlier,
    "",
    ...history,
    ...(comment ? ["", `Request from @${args.requestedBy}:`, comment] : []),
    ...(args.onto
      ? [
          "",
          `This change goes onto PR #${args.onto.pullNumber}: your worktree is its branch \`${args.onto.headRef}\`, and your changes are pushed there.`,
        ]
      : []),

    ...guidance(draft),
    ...(notes ? ["", notes.text] : []),
  ].join("\n");
}
