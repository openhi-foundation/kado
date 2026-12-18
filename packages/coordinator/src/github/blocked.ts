import type { Coordinator } from "../coordinator";
import type { GitHubApp } from "./app";
import type { GitHubBoards } from "./boards";
import type { PublishContext } from "./publisher";

/**
 * A card's work waits on a person: it goes to the board's blocked column,
 * the time is noted for the check-in, and the repository's blocked label is
 * added, only when the repository already has it (never created). False when
 * the board has no blocked column, so nothing moved.
 */
export const blockCard = async (
  deps: {
    readonly app: GitHubApp;
    readonly boards?: GitHubBoards;
    readonly coordinator: Coordinator;
  },
  context: PublishContext & { readonly issueNodeId: string },
  taskId: string,
  now: () => Date = () => new Date(),
): Promise<boolean> => {
  const { app, boards, coordinator } = deps;
  const label = await boards?.blockedLabel(context.issueNodeId);
  if (!label) return false;
  await boards?.move(context.issueNodeId, "blocked", { owner: context.owner });
  const task = await coordinator.getTask(taskId);
  if (task && !task.blockedAt) {
    await coordinator.noteBlocked(taskId, now().toISOString());
  }
  const repo = `/repos/${context.owner}/${context.repo}`;
  try {
    // Only a label the repository already has: never create one.
    const exists = await app
      .request(
        context.installationId,
        "GET",
        `${repo}/labels/${encodeURIComponent(label)}`,
        undefined,
        context.repo,
      )
      .then(
        () => true,
        () => false,
      );
    if (!exists) return true;
    await app.request(
      context.installationId,
      "POST",
      `${repo}/issues/${context.issueNumber}/labels`,
      { labels: [label] },
      context.repo,
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        msg: "kado.blocked_label_failed",
        issue: `${context.owner}/${context.repo}#${context.issueNumber}`,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return true;
};
