import type { HoldReason, CreateTaskInput } from "../../../coordinator";
import type { Intake } from "../context";
import { errorMessage } from "../../../substrate/utils/strings";

export const HOLD_MARKER = "<!-- kado:hold -->";

/**
 * When to look at a hold again. Unverified holds back off from a minute to
 * fifteen; holds on a card's column are rechecked every ten minutes in case
 * a card event was missed.
 */
export const nextCheck = (
  reason: HoldReason,
  checks: number,
  now: string,
): string => {
  const ms =
    reason === "unverified"
      ? Math.min(60_000 * 2 ** checks, 15 * 60_000)
      : // Room opens when other work finishes, which no card event says.
        // A card that isn't on its board yet usually lands within seconds.
        reason === "full" || reason === "settling"
        ? 60_000
        : 10 * 60_000;

  return new Date(Date.parse(now) + ms).toISOString();
};

/** The organization or user that owns the issue a task came from. */
export const ownerOfTask = (task: CreateTaskInput): string | undefined => {
  const owner = task.source.context?.owner;

  return owner === undefined ? undefined : String(owner);
};

/** Post a comment on the task's issue, or edit the one already there. */
export async function writeComment(
  ctx: Intake,
  {
    task,
    body,
    commentId,
  }: { task: CreateTaskInput; body: string; commentId?: string },
): Promise<string | undefined> {
  const c = task.source.context ?? {};
  const base = `/repos/${String(c.owner)}/${String(c.repo)}/issues`;

  try {
    if (commentId) {
      await ctx.app.request(
        Number(c.installationId),
        "PATCH",
        `${base}/comments/${commentId}`,
        { body },
        String(c.repo),
      );

      return commentId;
    }

    const created = await ctx.app.request<{ id: number }>(
      Number(c.installationId),
      "POST",
      `${base}/${Number(c.issueNumber)}/comments`,
      { body },
      String(c.repo),
    );

    return String(created.id);
  } catch (error) {
    ctx.log({
      msg: "kado.hold_comment_failed",
      error: errorMessage(error),
    });

    return commentId;
  }
}
