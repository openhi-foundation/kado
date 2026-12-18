import type { AssignmentRecord, Coordinator } from "../../coordinator";
import type { Lead } from "../../lead";
import type { EventLogger } from "../../substrate/utils/log";
import { errorMessage } from "../../substrate/utils/strings";
import type { GitHubApp } from "../app";
import type { PublishContext } from "../publisher";

export type Where = Pick<PublishContext, "installationId" | "owner" | "repo">;

export interface LeadActions {
  readonly app: GitHubApp;
  readonly coordinator: Coordinator;
  readonly lead: Lead;
  readonly log: EventLogger;
  readonly read: (
    where: Where,
    number: number | undefined,
  ) => Promise<{ card: string; thread: string }>;
}

/** What the Lead says, in the comments it posts. */
export const SIGNATURE = "**Lead**";

export async function comment(
  ctx: LeadActions,
  target: { where: Where; number: number },
  body: string,
) {
  const { where, number } = target;

  await ctx.app.request(
    where.installationId,
    "POST",
    `/repos/${where.owner}/${where.repo}/issues/${number}/comments`,
    { body },
    where.repo,
  );
}

/** The task is an urgent check-in item. */
export async function urgent(
  ctx: LeadActions,
  assignment: AssignmentRecord,
  notice: { kind: "gave_up" | "guard_stop"; reason: string },
) {
  const { kind, reason } = notice;
  await ctx.coordinator
    .noteUrgent(assignment.taskId, {
      kind,
      assignmentId: assignment.assignmentId,
      reason: reason.replaceAll(/\s+/g, " ").trim().slice(0, 300),
      at: new Date().toISOString(),
    })
    .catch((error: unknown) =>
      ctx.log({
        msg: "kado.lead_urgent_failed",
        error: errorMessage(error),
      }),
    );
}
