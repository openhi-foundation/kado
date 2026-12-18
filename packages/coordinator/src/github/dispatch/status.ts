import { machineNameOf } from "./run";
import { SENIOR_TAKEOVER } from "../../coordinator";
import { ranBy, provenance } from "../publisher";
import type { PullRequest } from "../publisher";
import { evaluate, phaseLine } from "../validation";
import { MARKER, quotedSummary, shown } from "./comments";
import type { DeliveryRun } from "./run";

/** The status, saying where the workspace's other PRs are. */
export const withWorkspacePulls = (
  status: string,
  others: ReadonlyArray<{ ref: string; url: string }>,
): string => {
  if (!others.length) {
    return status;
  }

  const list = others.map((o) => `[${o.ref}](${o.url})`).join(", ");

  return status.includes("Done, no changes were needed.")
    ? status.replace(
        "Done, no changes were needed.",
        `Opened draft PRs in the other repositories: ${list}.`,
      )
    : status.replace(
        /^(<!-- kado:status -->\n.*)$/m,
        `$1\nAlso changed: ${list}.`,
      );
};

function runningLines({ assignment, attempt, record }: DeliveryRun) {
  const lines: string[] = [];
  const by = attempt ? ranBy(attempt) : undefined;
  lines.push(
    `Working on this on ${machineNameOf(record)}${by ? ` (${by})` : ""}${assignment.agentProfile ? ` with ${assignment.agentProfile}` : ""}.`,
  );

  if (assignment.takeover) {
    lines.push("", `A Sr Engineer took this over: ${assignment.takeover}.`);
  }

  return lines;
}

function successLine(
  context: DeliveryRun["context"],
  pullRequest?: PullRequest,
) {
  return !pullRequest
    ? `Done, no changes were needed.`
    : pullRequest.pushed
      ? `Pushed ${pullRequest.pushed.slice(0, 7)} to PR #${pullRequest.number}.`
      : phaseLine(
          pullRequest.number,
          undefined,
          evaluate(context.checks, new Map()),
          // `publish` just read this PR from GitHub, so its draft
          // flag is GitHub's answer, not an assumption.
          { isDraft: pullRequest.draft ?? true },
        );
}

function queuedLine({ record }: DeliveryRun) {
  return record.reason === SENIOR_TAKEOVER
    ? `A Sr Engineer is taking this over: ${record.detail?.takeover ?? "the Jr Engineer's run didn't work"}. Queued for a machine.`
    : "Queued. Waiting for a machine to pick this up.";
}

function failedLine(record: DeliveryRun["record"], pullRequest?: PullRequest) {
  return pullRequest
    ? `Draft PR #${pullRequest.number} has the changes, but ${record.reason ?? "it failed"}.`
    : `Could not finish: ${record.reason ?? "the attempt failed"}.`;
}

function statusLines(run: DeliveryRun, pullRequest?: PullRequest) {
  switch (run.record.state) {
    case "queued":
      return [queuedLine(run)];
    case "running":
      return runningLines(run);
    default:
      return [resultLine(run, pullRequest)];
  }
}

export function resultLine(
  { record, context }: Pick<DeliveryRun, "record" | "context">,
  pullRequest?: PullRequest,
) {
  switch (record.state) {
    case "succeeded":
      return successLine(context, pullRequest);
    case "failed":
      return failedLine(record, pullRequest);
    default:
      return otherStatus(record.state);
  }
}

function otherStatus(state: string) {
  if (state === "reconciliation_required") {
    return "The machine working on this went offline. Work resumes when it returns, or it can be reassigned.";
  }

  return state === "canceled" ? "Canceled." : `Status: ${state}.`;
}

export function statusBody(
  run: DeliveryRun,
  pullRequest: PullRequest | undefined,
  unmovable: ReadonlyArray<string>,
) {
  const { attempt, record, services, context } = run;
  const lines = [MARKER, ...statusLines(run, pullRequest)];
  const finished = ["succeeded", "failed"].includes(record.state);

  if (finished) {
    lines.push(...workDetails(run));
  }

  if (unmovable.length > 0) {
    lines.push(
      "",
      `I can't move this card on ${unmovable.join(" or ")} because this issue is in ${context.owner}; move it by hand, or connect ${services.app.accountLogin} to let me.`,
    );
  }

  if (attempt && finished) {
    lines.push("", provenance(attempt));
  }

  return lines.join("\n");
}

function workDetails({ assignment, attempt }: DeliveryRun) {
  const lines = quotedSummary(shown(attempt).trim());

  if (assignment.takeover) {
    lines.push(
      "",
      `A Sr Engineer took this over from a Jr Engineer: ${assignment.takeover}.`,
    );
  }

  return lines;
}
