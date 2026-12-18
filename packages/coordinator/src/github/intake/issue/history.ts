import type { Intake } from "../context";
import type { IssueRequest } from "./request";
import {
  fetchConversation,
  fetchBranchLog,
  conversationSection,
} from "../../conversation";

/**
 * What happened the last time Kado worked on an issue: its PR, so new
 * work picks up from there.
 */
async function historyBase(
  ctx: Intake,
  { installationId, repository, onto }: IssueRequest,
): Promise<string> {
  // The PR's own base, which may not be the default branch.
  const base = onto
    ? ((
        await ctx.app
          .request<{ base?: { ref?: string } }>(
            installationId,
            "GET",
            `/repos/${repository.full_name}/pulls/${onto.pullNumber}`,
            undefined,
            repository.name,
          )
          .catch(() => undefined)
      )?.base?.ref ?? repository.default_branch)
    : repository.default_branch;

  return base;
}

export async function history(ctx: Intake, args: IssueRequest) {
  const { installationId, repository, issue, onto } = args;
  const issueNumber = issue.number;
  const base = await historyBase(ctx, args);

  const [issueSide, pullSide, commits] = await Promise.all([
    fetchConversation(
      ctx.app,
      installationId,
      repository.full_name,
      issueNumber,
    ),
    onto && onto.pullNumber !== issueNumber
      ? fetchConversation(
          ctx.app,
          installationId,
          repository.full_name,
          onto.pullNumber,
        )
      : [],
    onto
      ? fetchBranchLog(
          ctx.app,
          installationId,
          repository.full_name,
          base,
          onto.headRef,
        )
      : [],
  ]);

  return conversationSection({
    entries: [...issueSide, ...pullSide].toSorted((a, b) =>
      a.at.localeCompare(b.at),
    ),
    commits,
    base,
  });
}

export async function earlier(
  ctx: Intake,
  conversation: string,
): Promise<Array<string>> {
  const task = await ctx.store.taskForConversation(conversation);

  if (!task) {
    return [];
  }

  return [
    "",
    "## Earlier on this issue",
    "",
    task.pullRequestUrl
      ? `Kado already worked on this and opened ${task.pullRequestUrl}. Check its state before starting over; build on it if it's still open.`
      : "Kado already worked on this, without a PR.",
    "",
    "The whole conversation since is below.",
  ];
}
