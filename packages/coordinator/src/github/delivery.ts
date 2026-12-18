import type { DeliveryTarget } from "../delivery";
import type { OutboxRecord } from "../coordinator";
import type { HeldActions } from "../guard/held";
import {
  OutboundHeld,
  outboundAllowScope,
  withOutboundAllowedFor,
} from "../guard/outbound";
import type { PostedScreenshot, ScreenshotHost } from "../screenshots";
import type { SecretStore } from "../secrets";
import type { GitHubLead } from "./lead";
import { GitHubCheckFixes } from "./fixes";
import { GitHubFollowUps } from "./followups";
import { GitHubPublisher, publishContextOf } from "./publisher";
import { DependencyWaits } from "./waits";
import { heldPublish } from "./dispatch/held";
import { dispatch } from "./dispatch/route";
import { commentScreenshots } from "./dispatch/screenshots";
import type {
  DeliveryArgs,
  DeliveryServices,
  DeliveryThread,
  ScreenshotArgs,
} from "./dispatch/run";

export { boardStateOf } from "./dispatch/board";

export { withWorkspacePulls } from "./dispatch/status";

/** Where a QA report goes in Slack: the text, its screenshots as files. */
export interface QaSlack {
  postReport(
    thread: DeliveryThread,
    text: string,
    files: ReadonlyArray<PostedScreenshot>,
    /** Offer to add a login for this repository's organization. */
    addLogin?: { owner: string; repo: string },
  ): Promise<void>;
}

/** What delivering a QA report needs beyond GitHub. */
export interface QaDelivery {
  /** Where screenshots are published; without one they go to Slack only. */
  readonly screenshots?: ScreenshotHost;
  /** The organization's logins, so their values never get posted. */
  readonly secrets?: SecretStore;
  readonly slack?: QaSlack;
}

/**
 * Replies on GitHub for tasks that came from GitHub: one status comment on
 * the issue, edited in place, and a draft PR for attempts that changed files.
 * Every step is safe to repeat for the same outbox record.
 */
export class GitHubDeliveryTarget implements DeliveryTarget {
  public readonly kind = "github";

  private readonly services: DeliveryServices;
  private held?: Pick<HeldActions, "hold">;

  public constructor(
    ...[app, coordinator, artifacts, boards, memory, notify]: DeliveryArgs
  ) {
    this.services = {
      app,
      coordinator,
      artifacts,
      boards,
      memory,
      notify,
      qa: {},
      fixes: new GitHubCheckFixes(
        app,
        coordinator,
        undefined,
        undefined,
        memory,
      ),
      followUps: new GitHubFollowUps(app, coordinator),
      publisher: new GitHubPublisher(app, coordinator, artifacts),
      waits: new DependencyWaits(app, coordinator),
      commentScreenshots: (...args) => this.commentScreenshots(...args),
    };
  }

  private commentScreenshots(...args: ScreenshotArgs) {
    return commentScreenshots(this.services, args);
  }

  private deliverNow(record: OutboxRecord) {
    return dispatch(this.services, record);
  }

  /** How QA reports are posted: screenshots, redaction and Slack. */
  public withQa(qa: QaDelivery): this {
    this.services.qa = qa;
    this.services.publisher.withSecrets(qa.secrets);

    return this;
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

      await heldPublish(
        {
          services: this.services,
          context: publishContextOf(record.source),
          record,
        },
        error,
        this.held,
      );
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
      this.services.publisher.withBrowserSecrets(
        publishContextOf(record.source).owner,
        assignment,
        () => this.deliverNow(record),
      );

    const allowed = assignment?.outboundAllowed;

    if (allowed?.length && !outboundAllowScope()) {
      return withOutboundAllowedFor(allowed, run);
    }

    return run();
  }
}
