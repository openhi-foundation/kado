import type { Intake } from "../context";
import type { ResolvedCard } from "./installations";
import { taskOpenWaits, parseBlockedBy } from "../../../checkins/pm";
import type { CardMeta } from "./effects";
import { GitHubError } from "../../app";

export async function cardOpenWaits(
  ctx: Intake,
  { card, installationId }: ResolvedCard,
) {
  const task = await ctx.coordinator?.taskForConversation(`github:${card.id}`);

  const blockers = await openBlockersFor(ctx, {
    installationId,
    owner: card.repository.owner.login,
    repo: card.repository.name,
    number: card.number,
  });

  return [...blockers, ...taskOpenWaits(task)];
}

async function openBlockersFor(
  ctx: Intake,
  { installationId, owner, repo, number }: CardMeta & { number: number },
) {
  try {
    const raw = await ctx.app.request<unknown>(
      installationId,
      "GET",
      `/repos/${owner}/${repo}/issues/${number}/dependencies/blocked_by?per_page=100`,
      undefined,
      repo,
    );

    return parseBlockedBy(raw, `${owner}/${repo}`).open;
  } catch (error) {
    if (
      error instanceof GitHubError &&
      (error.status === 404 || error.status === 410)
    ) {
      return [];
    }

    throw error;
  }
}
