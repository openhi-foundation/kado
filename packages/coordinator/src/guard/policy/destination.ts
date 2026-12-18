import type { AssignmentRecord } from "../../substrate/types/assignment";
import type { HeldWhere } from "../../substrate/types/guard";

const githubWhere = (
  c: NonNullable<AssignmentRecord["source"]["context"]>,
  number: number,
): HeldWhere | undefined => {
  if (c.installationId && c.owner && c.repo && !Number.isNaN(number)) {
    return {
      kind: "github",
      installationId: Number(c.installationId),
      repository: `${String(c.owner)}/${String(c.repo)}`,
      number,
    };
  }

  return undefined;
};

/** Where a run's question goes: its issue or PR, or its Slack thread. */
export const whereOf = (
  assignment: Pick<AssignmentRecord, "source">,
): HeldWhere | undefined => {
  const c = assignment.source.context ?? {};

  const github =
    assignment.source.kind === "github" || c.installationId
      ? githubWhere(c, issueNumber(c))
      : undefined;

  return github ?? slackWhere(c);
};

const slackWhere = (
  c: NonNullable<AssignmentRecord["source"]["context"]>,
): HeldWhere | undefined => {
  if (c.team && c.channel) {
    return {
      kind: "slack",
      team: String(c.team),
      channel: String(c.channel),
      threadTs: String(c.threadTs ?? "dm"),
    };
  }

  return undefined;
};

const issueNumber = (c: NonNullable<AssignmentRecord["source"]["context"]>) =>
  Number(c.issueNumber ?? c.pullNumber);
