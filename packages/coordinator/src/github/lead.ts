import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  PullRequestRecord,
} from "../coordinator";
import type { Lead, LeadPullResult } from "../lead";
import { writeEvent } from "../substrate/utils/log";
import { errorMessage } from "../substrate/utils/strings";
import type { GitHubApp } from "./app";
import type { LeadActions, Where } from "./lead-actions/activity";
import { SIGNATURE } from "./lead-actions/activity";
import { claimGaveUp, claimLeadStop } from "./lead-actions/claims";
import type { DeliveryArgs } from "./lead-actions/delivery";
import { handleDelivery, restartableIssue } from "./lead-actions/delivery";
import { reviewDiff } from "./lead-actions/diff";
import type { LeadFile } from "./lead-actions/read";
import { pullDetails, readIssue } from "./lead-actions/read";
import type { GaveUpArgs } from "./lead-actions/restart";
import type { StopArgs } from "./lead-actions/stop";
import type { PublishContext } from "./publisher";
import { stoppedByGuard } from "./questions";

/** The most of one file's diff the Lead is shown. */
export const FILE_DIFF_CAP = 4000;

/** The most of a PR's diff the Lead is shown, well inside its prompt limit. */
export const TOTAL_DIFF_CAP = 50_000;

/**
 * A PR's files as one bounded diff: lockfiles and snapshots by name only,
 * each file's diff cut to a cap, and files past the total named without a
 * diff, so a large PR stays inside the model's and the timeout's limits.
 */
export const diffOf = (
  files: ReadonlyArray<LeadFile>,
  unfetched = false,
): string => {
  const { parts, omitted } = reviewDiff(files, FILE_DIFF_CAP, TOTAL_DIFF_CAP);

  if (omitted) {
    parts.unshift(
      `[${files.length} files; the diffs of ${omitted} are not shown. Say so in your note.]`,
    );
  }

  if (unfetched) {
    parts.unshift(
      "[The PR has more files than were fetched; the rest are not shown. Say so in your note.]",
    );
  }

  return parts.join("\n\n");
};

/**
 * The Lead on GitHub: reads the card, thread and PR it is asked about,
 * hands them to the Lead, and acts on what it decides: delivers its answer,
 * restarts work, sends findings back, and posts its note.
 */
export class GitHubLead {
  private readonly actions: LeadActions;
  public readonly lead: Lead;

  public constructor(
    app: GitHubApp,
    coordinator: Coordinator,
    ...[lead, log = writeEvent]: [lead: Lead, log?: LeadActions["log"]]
  ) {
    this.lead = lead;
    this.actions = {
      app,
      coordinator,
      lead,
      log,
      read: (where, number) => this.read(where, number),
    };
  }

  /** The card's text and the last of the thread, for an issue or PR. */
  public read(where: Where, number: number | undefined) {
    return readIssue(this.actions, where, number);
  }

  /**
   * A worker asked a question, or the guard stopped it. The Lead answers
   * from what's known and records the answer; the run carries on from it.
   * `save` keeps a stopped run's work so the answer can resume it.
   * `handled` means an earlier delivery already answered.
   */
  public onStop(args: StopArgs) {
    return claimLeadStop(this.actions, args);
  }

  /**
   * A delivery of a question or a stop, for any surface: the Lead's turn,
   * from what the outbox record and attempt say. Answered, the run carries
   * on and nobody is asked (`handled`). Otherwise `note` is what it made of
   * it, for the person who is asked. Never stands between a question and a
   * person: a failure here asks the person as before.
   */
  public onDelivery(...args: DeliveryArgs) {
    return handleDelivery(this.actions, args, (stop) => this.onStop(stop));
  }

  /** A run failed: if it gave up, it's urgent and the Lead looks for the cause. */
  public async onFailed(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (stoppedByGuard(attempt)) {
      return;
    }

    try {
      await this.onGaveUp({
        where: context,
        number: context.pullNumber ?? context.issueNumber,
        assignment,
        attempt,
        restartable: restartableIssue(assignment, context),
      });
    } catch (error) {
      this.actions.log({
        msg: "kado.lead_gave_up_failed",
        assignmentId: assignment.assignmentId,
        error: errorMessage(error),
      });
    }
  }

  /**
   * A worker gave up: it's an urgent check-in item. The Lead looks for the
   * cause and restarts the work with another approach, hands it to a Sr
   * Engineer, or leaves it to a person.
   */
  public onGaveUp(args: GaveUpArgs) {
    return claimGaveUp(this.actions, args);
  }

  /** Everything the Lead reads of a PR, then its verdict. */
  public async readPull(args: {
    readonly where: Where;
    readonly record: PullRequestRecord;
    readonly sha: string;
    readonly checks: string;
    readonly ci: boolean;
    readonly conflicts: boolean;
  }): Promise<LeadPullResult> {
    const { where, record } = args;

    const { pull, fetched, card, threads } = await pullDetails(
      this.actions,
      where,
      record,
    );

    const input = {
      owner: where.owner,
      repository: record.repository,
      number: record.number,
      sha: args.sha,
      title: pull.title ?? "",
      description: pull.body ?? "",
      diff: diffOf(fetched.all, fetched.more),
      threads,
      checks: args.checks,
      facts: { ci: args.ci, conflicts: args.conflicts },
    };

    return this.lead.review(card ? { ...input, card } : input);
  }

  /** The Lead's note on a PR, for the person who signs off. */
  public async note(
    where: Where,
    record: Pick<PullRequestRecord, "repository" | "number">,
    ...[sha, text]: [sha: string, text: string]
  ) {
    await this.actions.app.request(
      where.installationId,
      "POST",
      `/repos/${record.repository}/issues/${record.number}/comments`,
      { body: `${SIGNATURE} (${sha.slice(0, 7)}): ${text}` },
      where.repo,
    );
  }
}
