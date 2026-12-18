import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  OutboxRecord,
} from "../coordinator";
import type { DeliveryTarget } from "../delivery";
import type { OrgMemoryProvider } from "../memory-provider";
import type { SlackReplies } from "./replies";
import type { GitHubLead } from "../github/lead";
import { publishContextOf } from "../github/publisher";
import type { HeldActions } from "../guard/held";
import {
  OutboundHeld,
  outboundAllowScope,
  withOutboundAllowedFor,
} from "../guard/outbound";
import { heldPublish } from "./dispatch/held";
import { loadRun } from "./dispatch/run";
import type { SlackServices, SlackRun } from "./dispatch/run";
import { answerConversation, propose } from "./dispatch/conversation";
import {
  checkinDetails,
  checkinText,
  quietCheckin,
  postCheckin,
} from "./dispatch/checkin";
import { deliverWork } from "./dispatch/work";

export { withWorkspaceLinks } from "./dispatch/status";

/**
 * Replies in Slack for tasks asked for there: one status message in the
 * request's thread, edited in place, and the PR through the GitHub App.
 * Every step is safe to repeat for the same outbox record.
 */
export class SlackDeliveryTarget implements DeliveryTarget {
  public readonly kind = "slack";
  private held?: Pick<HeldActions, "hold">;
  private readonly services: SlackServices;

  public constructor(
    coordinator: Coordinator,
    replies: SlackReplies,
    ...[github, memory]: [
      github?: SlackServices["github"],
      memory?: OrgMemoryProvider,
    ]
  ) {
    this.services = { coordinator, replies, github, memory };
  }

  /** The Lead answers questions and stops, and sees to work that gave up. */
  public withLead(lead: GitHubLead | undefined): this {
    this.services.lead = lead;

    return this;
  }

  /** Where a publish the outbound scan stopped waits for a person. */
  public withHeld(held: Pick<HeldActions, "hold"> | undefined): this {
    this.held = held;

    return this;
  }

  public async deliver(record: OutboxRecord): Promise<void> {
    try {
      await this.deliverAllowed(record);
    } catch (error) {
      if (!(error instanceof OutboundHeld)) {
        throw error;
      }

      await heldPublish(this.services, record, { error, held: this.held });
    }
  }

  /**
   * A person allowed what the outbound scan held in this run's publish:
   * those parts go through, and everything else is still scanned.
   */
  private async deliverAllowed(record: OutboxRecord): Promise<void> {
    const assignment = await this.services.coordinator.getAssignment(
      record.assignmentId,
    );

    const run = () =>
      this.services.github
        ? this.services.github.publisher.withBrowserSecrets(
            publishContextOf(record.source).owner,
            assignment,
            () => this.deliverNow(record),
          )
        : this.deliverNow(record);

    const allowed = assignment?.outboundAllowed;

    if (allowed?.length && !outboundAllowScope()) {
      return withOutboundAllowedFor(allowed, run);
    }

    return run();
  }

  private async deliverNow(record: OutboxRecord) {
    const run = await loadRun(this.services, record);

    if (!run) {
      return;
    }

    if (run.assignment.kind !== "converse") {
      await deliverWork(run);

      return;
    }

    if (run.terminal) {
      await propose(run);
      await this.answer(run);
    }
  }

  /**
   * A conversation turn finished: post the agent's answer where the person
   * asked, keep it in the conversation, and stop showing Kado thinking.
   */
  private async answer(run: SlackRun) {
    const { record, assignment, attempt } = run;

    // Delivered once, however often the record comes round.
    if (
      !(await this.services.coordinator.claimEvent(
        "answer",
        assignment.assignmentId,
      ))
    ) {
      return;
    }

    if (assignment.source.context?.checkin) {
      await this.answerCheckin(record, assignment, attempt);

      return;
    }

    await answerConversation(run);
  }

  /**
   * A check-in finished: its summary goes at the top of its thread, and
   * replies there carry on as a conversation. Nothing to report, or a
   * check-in that failed, posts nothing; the next one tries again.
   */
  private async answerCheckin(
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    const details = checkinDetails(assignment);
    const text = checkinText(record, attempt);

    if (!text) {
      await quietCheckin(this.services, details, record);

      return;
    }

    await postCheckin(this.services, details, text);
  }
}
