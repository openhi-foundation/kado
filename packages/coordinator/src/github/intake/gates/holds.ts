import type { Intake } from "../context";
import { writeComment, HOLD_MARKER } from "./hold-message";
import type { CreateTaskInput } from "../../../coordinator";
import type { Issue } from "../webhook";
import { asked, startLabel } from "../labels";

/** Drop a held request once the issue is neither assigned to Kado nor labelled for it. */
export async function dropHold(
  ctx: Intake,
  contentId: string,
  trigger: "assigned",
) {
  const hold = await ctx.boards?.hold(contentId);

  if (!hold || hold.trigger !== trigger) {
    return;
  }

  if (!(await ctx.projects.removeHold(contentId))) {
    return;
  }

  await writeComment(ctx, {
    task: hold.task,
    body: [
      HOLD_MARKER,
      "I'm no longer assigned or labelled, so I won't start this.",
    ].join("\n"),
    commentId: hold.commentId,
  });
}

export async function stillAsked(
  ctx: Intake,
  task: CreateTaskInput,
): Promise<boolean> {
  const c = task.source.context ?? {};

  const issue = await ctx.app.request<Issue>(
    Number(c.installationId),
    "GET",
    `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}`,
    undefined,
    String(c.repo),
  );

  return asked(ctx, issue, await startLabel(ctx, String(c.owner)));
}
