import type { AttemptRecord } from "../../coordinator";
import { resultLine } from "../../github/dispatch/status";
import type { PullRequest } from "../../github/publisher";
import type { SlackRun } from "./run";

const quote = (text: string | undefined) =>
  text?.trim() ? "> " + text.trim().split("\n").join("\n> ") : "";

/** A short line saying who did the work, in place of GitHub's details block. */
const byline = (attempt: AttemptRecord | undefined) => {
  const p = attempt?.provenance;

  if (!p) {
    return "";
  }

  return `_${p.agent}${p.agentVersion ? ` ${p.agentVersion}` : ""} on ${p.workerId}_`;
};

export function deliverySummary(
  attempt: AttemptRecord | undefined,
  text: string,
) {
  return [quote(text), byline(attempt)].filter(Boolean).join("\n");
}

/**
 * The Slack status line, saying where the workspace's other PRs are. When
 * only they changed, it says so instead of "no changes were needed".
 */
export const withWorkspaceLinks = (
  line: string,
  others: ReadonlyArray<{ ref: string; url: string }>,
  onlyOthers: boolean,
): string => {
  if (!others.length) {
    return line;
  }

  const list = others.map((o) => `<${o.url}|${o.ref}>`).join(", ");

  return onlyOthers
    ? `Opened draft PRs in the other repositories: ${list}.`
    : `${line} Also: ${list}.`;
};

function runningLine({ record, assignment }: SlackRun, where: string) {
  const agent = assignment.agentProfile;

  return `Working on this in ${where} on ${record.detail?.machineName ?? "a machine"}${agent ? ` with ${agent}` : ""}.`;
}

export function workLine(run: SlackRun, pullRequest?: PullRequest): string {
  const { context, record } = run;

  const where = `${context.owner}/${context.repo}`;

  switch (record.state) {
    case "queued":
      return `Queued for ${where}. Waiting for a machine to pick this up.`;
    case "running":
      return runningLine(run, where);
    default:
      return resultLine(run, pullRequest);
  }
}
