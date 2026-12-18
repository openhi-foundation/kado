import type { Intake } from "./context";
import type { IssueDelivery, Repository } from "./webhook";
import type { IssueRequest } from "./issue/request";
import { GitHubError } from "../app";
import { errorMessage, sameIgnoreCase } from "../../substrate/utils/strings";

/** Make the start label in a repository the first time it's needed. */
export async function ensureStartLabel(
  ctx: Intake,
  { installationId, repository }: IssueDelivery,
  label: string,
) {
  const key = `${repository.full_name}#${label}`.toLowerCase();

  if (ctx.labelled.has(key)) {
    return;
  }

  ctx.labelled.add(key);

  try {
    await ctx.app.request(
      installationId,
      "POST",
      `/repos/${repository.full_name}/labels`,
      {
        name: label,
        color: "5319e7",
        description: "Hand this issue to Kado",
      },
      repository.name,
    );
  } catch (error) {
    labelFailure(
      ctx,
      { key, repository },
      {
        rejected: error instanceof GitHubError && error.status === 422,
        message: errorMessage(error),
      },
    );
  }
}

function labelFailure(
  ctx: Intake,
  { key, repository }: { key: string; repository: Repository },
  { rejected, message }: { rejected: boolean; message: string },
) {
  // Already there is the usual answer (422 already_exists); anything
  // else is logged and the work goes on. A rejected name isn't tried
  // again until a restart; other failures are.

  if (rejected && /already_exists/.test(message)) {
    return;
  }

  if (!rejected) {
    ctx.labelled.delete(key);
  }

  ctx.log({
    msg: "kado.start_label_failed",
    repository: repository.full_name,
    error: message,
  });
}

/** The label that hands an issue to Kado in an organization. */
export async function startLabel(ctx: Intake, owner: string): Promise<string> {
  // A failed read throws, so a caller retries rather than guess "kado".
  return (await ctx.coordinator?.startLabel(owner)) ?? "kado";
}

/** Whether the issue is handed to Kado: assigned to it, or carrying the label. */
export function asked(
  ctx: Intake,
  issue: IssueRequest["issue"],
  label: string,
): boolean {
  return (
    (issue.assignees ?? []).some((a) =>
      sameIgnoreCase(a.login, ctx.app.accountLogin),
    ) || (issue.labels ?? []).some((l) => sameIgnoreCase(l.name, label))
  );
}
