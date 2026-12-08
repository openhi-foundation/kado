import {
  isTerminal,
  designPending,
  planAsk,
  planPending,
  secretValues,
  type BoardState,
} from "@kado/protocol";
import type { ArtifactStore } from "../artifacts";
import { BUDGET_HOLD } from "../budget";
import {
  SENIOR_TAKEOVER,
  type AssignmentRecord,
  type AttemptRecord,
  type Coordinator,
  type OutboxRecord,
} from "../coordinator";
import type { DeliveryTarget } from "../delivery";
import { authorOfLink, isKado } from "./members";
import { notesOf, recordNotes, spoken } from "../memory";
import { unlessUnsupported, type OrgMemoryProvider } from "../memory-provider";
import {
  publishScreenshots,
  type PostedScreenshot,
  type ScreenshotHost,
} from "../screenshots";
import type { SecretStore } from "../secrets";
import type { GitHubApp } from "./app";
import type { GitHubBoards } from "./boards";
import { decisionOf, GitHubCheckFixes } from "./fixes";
import { GitHubFollowUps } from "./followups";
import {
  addHelpLabel,
  guardStopComment,
  guardStopOf,
  guardStopStatus,
  isDecoyStop,
  removeHelpLabel,
} from "./guardstop";
import type { GitHubLead } from "./lead";
import { previewSection, withPreview } from "./preview";
import {
  GitHubPublisher,
  provenance,
  ranBy,
  publishContextOf,
  type PublishContext,
  type PullRequest,
} from "./publisher";
import {
  needsLogin,
  qaCommentBody,
  qaReportOf,
  qaSlackText,
  redactReport,
} from "./qa";
import {
  askedAndWaiting,
  listed,
  saveForAnswer,
  stoppedByGuard,
  waitRefsOf,
} from "./questions";
import { postReview, reviewOf } from "./reviews";
import { cardFor, evaluate, phaseLine, type Phase } from "./validation";
import { DependencyWaits } from "./waits";
import type { HeldActions } from "../guard/held";
import { hitRule } from "../guard/log";
import {
  githubNotice,
  heldReason,
  OutboundHeld,
  outboundAllowScope,
  withOutboundAllowed,
  withOutboundAllowedFor,
} from "../guard/outbound";
import { linkRefs } from "../slack/api";

/** What people see of the agent's summary: its notes go to operators instead. */
const shown = (attempt: AttemptRecord | undefined) =>
  notesOf(attempt?.result?.summary ?? "").summary;

const MARKER = "<!-- kado:status -->";

/** The status, saying where the workspace's other PRs are. */
export const withWorkspacePulls = (
  status: string,
  others: ReadonlyArray<{ ref: string; url: string }>,
): string => {
  if (!others.length) return status;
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

/** GitHub bold and links to Slack's, and its issue references as links. */
const mrkdwn = (text: string, repository?: string) =>
  linkRefs(
    text
      .replace(/\*\*(.+?)\*\*/g, "*$1*")
      .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "<$2|$1>"),
    repository,
  );

/** Where a QA report goes in Slack: the text, its screenshots as files. */
export interface QaSlack {
  postReport(
    thread: { team: string; channel: string; threadTs: string },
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

/** A GitHub task's context: an issue task always has its number. */
type Context = PublishContext & { readonly issueNumber: number };

const contextOf = (record: OutboxRecord): Context =>
  publishContextOf(record.source) as Context;

/**
 * Where a card goes for this delivery, if anywhere. A finished attempt with
 * a PR goes where its validation phase says; nothing passed yet means the
 * card stays with the work.
 */
export const boardStateOf = (
  state: string,
  pullRequest?: Phase,
): BoardState | undefined => {
  switch (state) {
    case "queued":
      return "queued";
    case "running":
      return "working";
    case "succeeded":
      return pullRequest ? cardFor(pullRequest) : "stuck";
    case "failed":
      return "stuck";
    default:
      return undefined;
  }
};

/**
 * Replies on GitHub for tasks that came from GitHub: one status comment on
 * the issue, edited in place, and a draft PR for attempts that changed files.
 * Every step is safe to repeat for the same outbox record.
 */
export class GitHubDeliveryTarget implements DeliveryTarget {
  public readonly kind = "github";

  private readonly fixes: GitHubCheckFixes;
  private readonly followUps: GitHubFollowUps;
  private readonly publisher: GitHubPublisher;
  private readonly waits: DependencyWaits;
  private qa: QaDelivery = {};
  private held?: Pick<HeldActions, "hold">;
  private lead?: GitHubLead;

  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly artifacts: ArtifactStore,
    private readonly boards?: GitHubBoards,
    private readonly memory?: OrgMemoryProvider,
    /** Tell a Slack thread watching the issue; absent without Slack. */
    private readonly notify?: (
      thread: { team: string; channel: string; threadTs: string },
      text: string,
    ) => Promise<unknown>,
  ) {
    this.fixes = new GitHubCheckFixes(
      app,
      coordinator,
      undefined,
      undefined,
      memory,
    );
    this.followUps = new GitHubFollowUps(app, coordinator);
    this.publisher = new GitHubPublisher(app, coordinator, artifacts);
    this.waits = new DependencyWaits(app, coordinator);
  }

  /** How QA reports are posted: screenshots, redaction and Slack. */
  public withQa(qa: QaDelivery): this {
    this.qa = qa;
    this.publisher.withSecrets(qa.secrets);
    return this;
  }

  /** The Lead answers questions and stops, and sees to work that gave up. */
  public withLead(lead: GitHubLead | undefined): this {
    this.lead = lead;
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
      if (!(error instanceof OutboundHeld)) throw error;
      await this.heldPublish(record, error);
    }
  }

  /**
   * A file in the run's change looked like it carries a secret, so nothing
   * was published. The status says so and asks a member to allow or deny
   * it; allowed, the delivery runs again past the scan.
   */
  private async heldPublish(record: OutboxRecord, error: OutboundHeld) {
    const context = contextOf(record);
    const reason = `${error.where} ${heldReason(error.hits).replace(/^it /, "")}`;
    // Answered where it's asked: the run's issue, or its PR when it has no
    // issue to post a status on.
    const number = context.issueNumber || context.pullNumber;
    const held = await this.held?.hold(
      {
        assignmentId: record.assignmentId,
        rule: hitRule(error.hits),
        reason,
        what: "change",
        ...(number
          ? {
              where: {
                kind: "github" as const,
                installationId: context.installationId,
                repository: `${context.owner}/${context.repo}`,
                number,
              },
            }
          : {}),
        send: {
          kind: "redeliver",
          outbox: record,
          fingerprint: error.fingerprint,
        },
      },
      // The status comment below carries the notice on an issue.
      { ask: !context.issueNumber },
    );
    await withOutboundAllowed(() =>
      this.upsertStatus(
        context,
        record.taskId,
        [
          MARKER,
          held
            ? githubNotice(held.id, "change", reason, this.app.accountLogin)
            : `I held this change before publishing it: ${reason} Nothing was published.`,
        ].join("\n"),
      ),
    );
  }

  /**
   * A person allowed what the outbound scan held in this run's publish:
   * those parts go through, and everything else is still scanned.
   */
  private async deliverAllowed(record: OutboxRecord): Promise<void> {
    const assignment = await this.coordinator.getAssignment(
      record.assignmentId,
    );
    const run = () =>
      this.publisher.withBrowserSecrets(
        contextOf(record).owner,
        assignment,
        () => this.deliverNow(record),
      );
    const allowed = assignment?.outboundAllowed;
    if (allowed?.length && !outboundAllowScope()) {
      return withOutboundAllowedFor(allowed, run);
    }
    return run();
  }

  private async deliverNow(record: OutboxRecord): Promise<void> {
    const context = contextOf(record);
    // Never write to an account this installation does not serve.
    if (!this.app.servesRepository(context.owner, context.repo)) return;
    const assignment = await this.coordinator.getAssignment(
      record.assignmentId,
    );
    if (!assignment) return;
    // Records can arrive out of order (separate stream shards, redrives). A
    // late "queued" or "running" must not undo a finished comment or card.
    if (isTerminal(assignment.state) && !isTerminal(record.state)) return;
    // Held for the organization's monthly cap: the status says so, once,
    // and only while it's still waiting to start.
    if (record.reason === BUDGET_HOLD) {
      if (assignment.state === "queued" && record.detail?.hold) {
        await this.upsertStatus(
          context,
          record.taskId,
          [MARKER, record.detail.hold].join("\n"),
        );
      }
      return;
    }

    let pullRequest: PullRequest | undefined;
    let attempt: AttemptRecord | undefined;
    if (assignment.currentAttemptId) {
      attempt = await this.coordinator.getAttempt(
        assignment.assignmentId,
        assignment.currentAttemptId,
      );
    }
    const terminal = ["succeeded", "failed", "canceled"].includes(record.state);
    // A review posts its review on the PR, and nothing else.
    if (assignment.source.context?.review) {
      if (terminal) {
        await this.deliverReview(context, record, assignment, attempt);
      }
      return;
    }
    // A QA run posts its report, and nothing else: never the card, never
    // the issue's state. People decide whether it passed.
    if (assignment.kind === "qa") {
      if (terminal) {
        await this.deliverQa(context, record, assignment, attempt);
      }
      return;
    }
    // A conversation turn on GitHub replies with a comment, and nothing else.
    if (assignment.kind === "converse") {
      if (terminal) {
        if (attempt) await this.propose(context, assignment, attempt);
        await this.deliverReply(context, record, assignment, attempt);
      }
      return;
    }
    if (terminal && attempt) await this.propose(context, assignment, attempt);
    if (record.state === "running") {
      const task = await this.coordinator.getTask(record.taskId);
      if (task?.guardStopRule) await this.clearHelp(context);
    }
    if (record.state === "succeeded") await this.clearUrgent(record.taskId);
    // The Lead goes first: a question or stop it can answer from what's
    // known never reaches a person.
    let leadNote: string | undefined;
    if (record.state === "waiting_for_input" || askedAndWaiting(attempt)) {
      const led = await this.leadStop(context, record, assignment, attempt);
      if (led.handled) return;
      leadNote = led.note;
    } else if (record.state === "failed") {
      await this.leadGaveUp(context, assignment, attempt);
    }
    if (terminal && stoppedByGuard(attempt)) {
      await this.deliverGuardStop(
        context,
        record,
        assignment,
        attempt!,
        leadNote,
      );
    } else if (record.state === "succeeded") {
      const task = await this.coordinator.getTask(record.taskId);
      if (task?.guardStopRule) {
        await this.clearHelp(context);
        await this.coordinator.noteGuardStop(record.taskId, undefined);
      }
    }
    if (record.state === "waiting_for_input" || askedAndWaiting(attempt)) {
      // The answer starts a new run that never reads this one's steering.
      await this.publisher.settleSteering(
        context,
        assignment,
        attempt,
        undefined,
      );
      await this.deliverQuestion(
        context,
        record,
        assignment,
        attempt,
        undefined,
        leadNote,
      );
      return;
    }
    // An issue's run that can't go on until other work lands waits for it.
    const named =
      record.state === "succeeded" &&
      attempt &&
      !context.followUp &&
      !context.pullNumber
        ? waitRefsOf(
            attempt.result?.summary ?? "",
            `${context.owner}/${context.repo}`,
          )
        : [];
    // A run can't wait for its own issue to land: when it names it, the
    // card said to wait for someone's word here, so that's what it waits for.
    const own = context.issueNumber
      ? `${context.owner}/${context.repo}#${context.issueNumber}`.toLowerCase()
      : undefined;
    const waitOn = named.filter((ref) => ref !== own);
    if (waitOn.length) {
      await this.deliverWait(context, record, assignment, attempt!, waitOn);
      return;
    }
    if (named.length) {
      await this.deliverQuestion(
        context,
        record,
        assignment,
        attempt,
        "this card says to wait for a go-ahead here before I start.",
      );
      return;
    }
    if (context.followUp) {
      // A run answering feedback replies on the PR itself.
      if (terminal) {
        await this.settleOnPull(context, assignment, attempt);
        const mergeBase = assignment.source.context?.mergeBase;
        await this.followUps.finish(assignment, attempt, () =>
          this.publisher.pushMerging(
            context,
            attempt!,
            mergeBase ? String(mergeBase) : undefined,
          ),
        );
        await this.redescribe(context, record, attempt);
      }
      return;
    }
    if (context.pullNumber) {
      if (terminal) await this.settleOnPull(context, assignment, attempt);
      await this.deliverFix(context, record, assignment, attempt, terminal);
      if (terminal && record.state === "succeeded") {
        await this.commentScreenshots(
          context,
          assignment,
          attempt,
          Number(context.pullNumber),
        );
      }
      return;
    }
    // A canceled run's partial changes don't become a PR.
    if (terminal && record.state !== "canceled" && attempt?.changesRef) {
      pullRequest = await this.publisher.publish(context, assignment, attempt);
      if (pullRequest && record.state === "succeeded") {
        await this.commentScreenshots(
          context,
          assignment,
          attempt,
          pullRequest.number,
        );
      }
    }
    // The workspace's other repositories: a PR in each one that changed,
    // all pointing at each other.
    let others: Array<{ ref: string; url: string }> = [];
    if (
      terminal &&
      record.state !== "canceled" &&
      attempt?.workspaceChanges?.length
    ) {
      others = await this.publisher.publishWorkspace(
        context,
        assignment,
        attempt,
      );
      await this.coordinator.addWorkspacePullRequests(
        assignment.taskId,
        others.map((o) => o.url),
      );
      await this.publisher.linkSiblings([
        ...(pullRequest
          ? [
              {
                ref: `${context.owner}/${context.repo}#${pullRequest.number}`,
                url: pullRequest.html_url,
                installationId: context.installationId,
              },
            ]
          : []),
        ...others,
      ]);
    }

    // Messages the agent never got: feedback on one PR, or said not applied.
    if (terminal) {
      const first = others[0]?.ref.match(/^(.+)#(\d+)$/);
      await this.publisher.settleSteering(
        context,
        assignment,
        attempt,
        pullRequest
          ? {
              repository: `${context.owner}/${context.repo}`,
              number: pullRequest.number,
            }
          : first
            ? { repository: first[1], number: Number(first[2]) }
            : undefined,
      );
    }

    const unmovable = context.issueNodeId
      ? ((await this.boards?.unmovable(context.issueNodeId, context.owner)) ??
        [])
      : [];
    const status = withWorkspacePulls(
      this.statusBody(record, assignment, attempt, pullRequest, unmovable),
      others,
    );
    await this.upsertStatus(context, record.taskId, status);
    if (terminal) {
      await this.replyToAnswer(context, assignment, attempt, status);
    }
    if (terminal) await this.tellWatchers(context, record, status);

    // Only other repositories' PRs: the work is up for review there.
    // A change pushed onto someone's PR: Kado's part is done, and that PR
    // is theirs to see through, so the card waits in review.
    const boardState =
      (pullRequest?.pushed || (!pullRequest && others.length)) &&
      record.state === "succeeded"
        ? "review"
        : boardStateOf(
            record.state,
            pullRequest ? this.initialPhase(context) : undefined,
          );
    if (boardState && context.issueNodeId) {
      await this.boards?.move(context.issueNodeId, boardState, {
        owner: context.owner,
      });
      // Running again, or finished: it isn't waiting on a person now.
      await this.unblock(context);
    }
  }

  /** Steering the agent never got, for a run on a PR that's already there. */
  private async settleOnPull(
    context: Context,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    await this.publisher.settleSteering(context, assignment, attempt, {
      repository: `${context.owner}/${context.repo}`,
      number: Number(context.pullNumber),
    });
  }

  /**
   * The screenshots a build run took with the browser, as one comment on its
   * PR, once. A run the coordinator didn't give the browser has none: the
   * coordinator keeps only a browser run's uploads.
   */
  private async commentScreenshots(
    context: Context,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    pullNumber: number,
  ) {
    if (!attempt?.screenshots?.length || !this.qa.screenshots) return;
    if (
      !(await this.coordinator.claimEvent("shots", assignment.assignmentId))
    ) {
      return;
    }
    const shots = (
      await publishScreenshots({
        artifacts: this.artifacts,
        host: this.qa.screenshots,
        assignmentId: assignment.assignmentId,
        screenshots: attempt.screenshots,
      })
    ).filter((s) => s.url);
    if (!shots.length) return;
    const body = [
      "**Screenshots from the browser**",
      "",
      ...shots.flatMap((s) => [
        `![${(s.caption ?? s.name).replace(/[[\]]/g, "")}](${s.url})`,
        "",
      ]),
    ].join("\n");
    await this.app
      .request(
        context.installationId,
        "POST",
        `/repos/${context.owner}/${context.repo}/issues/${pullNumber}/comments`,
        { body },
        context.repo,
      )
      .catch(() => undefined);
  }

  /** Where the run's conversation is: the PR for a follow-up, else the issue. */
  private conversationOf(context: Context): number | undefined {
    return context.pullNumber && (context.followUp || !context.issueNumber)
      ? context.pullNumber
      : context.issueNumber;
  }

  /** A new run started: the help label from its last stop comes off. */
  private async clearHelp(context: Context) {
    const where = this.conversationOf(context);
    if (where) await removeHelpLabel(this.app, context, where);
  }

  /**
   * The guard stopped the run: say so on the conversation it came from,
   * what was refused and what a person can do, and label it for help. A
   * resumed run stopped by the same rule says it was stopped again.
   */
  private async deliverGuardStop(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
    /** What the Lead made of it, when it couldn't answer. */
    leadNote?: string,
  ) {
    const where = this.conversationOf(context);
    if (!where) return;
    if (
      !(await this.coordinator.claimEvent(
        "guard-stop",
        assignment.assignmentId,
      ))
    ) {
      return;
    }
    const stop = guardStopOf(attempt)!;
    const task = await this.coordinator.getTask(record.taskId);
    const asker = assignment.source.context?.requestedBy;
    try {
      await this.app.request(
        context.installationId,
        "POST",
        `/repos/${context.owner}/${context.repo}/issues/${where}/comments`,
        {
          body: [
            guardStopComment(
              stop,
              !isDecoyStop(stop) &&
                task?.guardStopRule === stop.rule &&
                task.guardStopAssignmentId !== assignment.assignmentId,
              asker ? `@${String(asker)}` : "",
            ),
            ...(leadNote && !isDecoyStop(stop) ? ["", leadNote] : []),
          ].join("\n"),
        },
        context.repo,
      );
    } catch (error) {
      // A GitHub error mustn't lose the notice: a redelivery tries again.
      await this.coordinator.releaseEvent(
        "guard-stop",
        assignment.assignmentId,
      );
      throw error;
    }
    // A decoy stop is recorded too, so the label it adds comes off later.
    await this.coordinator.noteGuardStop(record.taskId, {
      rule: stop.rule,
      assignmentId: assignment.assignmentId,
    });
    await addHelpLabel(this.app, context, where);
  }

  /**
   * The agent asked a question. While its machine waits, ask the person who
   * started the work on the issue; once it stops waiting, keep the work for
   * whoever answers. A reply on the issue is the answer.
   */
  private async deliverQuestion(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    /** What it's waiting for, when the run didn't ask a question. */
    asked?: string,
    /** What the Lead made of it, when it couldn't answer. */
    leadNote?: string,
  ) {
    const asker = assignment.source.context?.requestedBy;
    // A follow-up asks on its PR, where the conversation is, and so does a
    // run on a workspace repository's PR, which has no issue there.
    const where =
      context.pullNumber && (context.followUp || !context.issueNumber)
        ? context.pullNumber
        : context.issueNumber;
    if (record.state === "waiting_for_input") {
      const question = record.detail?.question ?? "a question";
      // The machine is waiting now: the next reply on the PR is the answer.
      if (where === context.pullNumber && context.pullNumber) {
        await this.followUps.waitFor(context, assignment.assignmentId);
      }
      if (await this.coordinator.claimEvent("question", record.outboxId)) {
        await this.app.request(
          context.installationId,
          "POST",
          `/repos/${context.owner}/${context.repo}/issues/${where}/comments`,
          {
            body: planPending(assignment)
              ? `${asker ? `@${String(asker)} ` : ""}${planAsk(question)}\n\n${designPending(assignment) ? "Reply with the option you pick (Option A, B or C) and I'll build it, or say what to change and I'll revise the options." : 'Reply "approved" to have me build it, or reply with what to change and I\'ll revise the plan.'}`
              : `${asker ? `@${String(asker)} ` : ""}${question}${leadNote ? `\n\n${leadNote}` : ""}\n\nReply here and I'll carry on.`,
          },
          context.repo,
        );
      }
      await this.upsertStatus(
        context,
        record.taskId,
        [
          MARKER,
          planPending(assignment)
            ? designPending(assignment)
              ? "Waiting for a pick: reply with the option you choose, or with changes to the options."
              : 'Waiting for plan approval: reply "approved", or with changes to the plan.'
            : `Waiting for an answer: ${question}`,
        ].join("\n"),
      );
      await this.block(context);
      return;
    }
    const question = await saveForAnswer(
      this.coordinator,
      this.publisher,
      context,
      assignment,
      attempt!,
      undefined,
      asked,
    );
    const stop = stoppedByGuard(attempt) ? guardStopOf(attempt) : undefined;
    // A decoy stop keeps nothing a reply could resume.
    if (
      where === context.pullNumber &&
      context.pullNumber &&
      !(stop && isDecoyStop(stop))
    ) {
      await this.followUps.waitFor(context, assignment.assignmentId);
    }
    await this.upsertStatus(
      context,
      record.taskId,
      [
        MARKER,
        stoppedByGuard(attempt)
          ? guardStopStatus(guardStopOf(attempt)!)
          : planPending(assignment)
            ? designPending(assignment)
              ? "Waiting for a pick. I've saved my work: reply with the option you choose, or with changes to the options."
              : 'Waiting for plan approval. I\'ve saved my work: reply "approved", or with changes to the plan.'
            : `Waiting for an answer: ${question} I've saved my work and will carry on when someone replies here.`,
      ].join("\n"),
    );
    await this.block(context);
  }

  /**
   * The Lead's turn on a question or a stop: answered, nobody is asked
   * (`handled`); otherwise `note` says what it made of it.
   */
  private async leadStop(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ): Promise<{ handled: boolean; note?: string }> {
    if (!this.lead) return { handled: false };
    const task = await this.coordinator.getTask(record.taskId);
    if (task?.workflow && !task.workflow.policy.leadHandlesStops) {
      return { handled: false };
    }
    return this.lead.onDelivery(context, record, assignment, attempt, () =>
      saveForAnswer(
        this.coordinator,
        this.publisher,
        context,
        assignment,
        attempt!,
      ),
    );
  }

  /** A run gave up: urgent for the check-in, and the Lead looks for the cause. */
  private async leadGaveUp(
    context: Context,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (!this.lead) return;
    const task = await this.coordinator.getTask(assignment.taskId);
    if (task?.workflow && !task.workflow.policy.leadHandlesStops) return;
    await this.lead.onFailed(context, assignment, attempt);
  }

  /** The work moved on: it's no longer an urgent check-in item. */
  private async clearUrgent(taskId: string) {
    const task = await this.coordinator.getTask(taskId);
    if (task?.urgent) await this.coordinator.noteUrgent(taskId, undefined);
  }

  /**
   * An issue's work waits on a person: on a board with a blocked column,
   * the card goes there with the blocked label, so it stops holding a place
   * in the working column and people see it needs them. A PR's follow-up
   * leaves the card where it is.
   */
  private async block(context: Context) {
    if (!this.blockable(context)) return;
    const label = await this.boards?.blockedLabel(context.issueNodeId!);
    if (!label) return;
    await this.boards?.move(context.issueNodeId!, "blocked", {
      owner: context.owner,
    });
    await this.app
      .request(
        context.installationId,
        "POST",
        `/repos/${context.owner}/${context.repo}/issues/${context.issueNumber}/labels`,
        { labels: [label] },
        context.repo,
      )
      .catch((error: unknown) =>
        console.log(
          JSON.stringify({
            msg: "kado.blocked_label_failed",
            issue: `${context.owner}/${context.repo}#${context.issueNumber}`,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
  }

  /** The work moved on: the card loses the blocked label, if it has it. */
  private async unblock(context: Context) {
    if (!this.blockable(context)) return;
    const label = await this.boards?.blockedLabel(context.issueNodeId!);
    if (!label) return;
    await this.app
      .request(
        context.installationId,
        "DELETE",
        `/repos/${context.owner}/${context.repo}/issues/${context.issueNumber}/labels/${encodeURIComponent(label)}`,
        undefined,
        context.repo,
      )
      // Not there: nothing to take off.
      .catch(() => undefined);
  }

  private blockable(context: Context) {
    return Boolean(
      context.issueNodeId &&
      context.issueNumber &&
      !context.followUp &&
      !context.pullNumber,
    );
  }

  /**
   * The run is waiting on other issues or PRs to land. Its work is kept as
   * for a question, and Kado watches them: once they've all landed it
   * carries on by itself, and a reply here before then answers as usual.
   * The card goes back to the board's ready column to wait there.
   */
  private async deliverWait(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
    on: ReadonlyArray<string>,
  ) {
    // Already carried on (it landed, or someone answered): a redelivery
    // mustn't put the wait back.
    const task = await this.coordinator.getTask(record.taskId);
    if (task && task.assignmentIds.at(-1) !== assignment.assignmentId) return;
    await saveForAnswer(
      this.coordinator,
      this.publisher,
      context,
      assignment,
      attempt,
      on,
    );
    for (const ref of on) await this.coordinator.putWaitOn(ref, record.taskId);
    const unseen = [];
    for (const ref of on) {
      if ((await this.waits.stateOf(ref)) === "unknown") unseen.push(ref);
    }
    const summary = shown(attempt).trim();
    const status = [
      MARKER,
      `Waiting on ${listed(on)}. I'll carry on when ${on.length === 1 ? "it lands" : "they've all landed"}; reply here if you'd rather I start sooner.`,
      ...(unseen.length
        ? [
            "",
            `I can't see ${listed(unseen)}, so I won't notice when ${unseen.length === 1 ? "it lands" : "they land"}. Tell me here when ${unseen.length === 1 ? "it does" : "they do"}.`,
          ]
        : []),
      ...(summary ? ["", "> " + summary.split("\n").join("\n> ")] : []),
      "",
      provenance(attempt),
    ].join("\n");
    await this.upsertStatus(context, record.taskId, status);
    await this.replyToAnswer(context, assignment, attempt, status);
    await this.tellWatchers(context, record, status);
    if (context.issueNodeId) {
      await this.boards?.move(context.issueNodeId, "ready", {
        owner: context.owner,
      });
      await this.unblock(context);
    }
    // Everything may have landed already.
    await this.waits.settle(record.taskId, on);
  }

  /**
   * A run fixing an open PR's failed checks: the card stays where it is, and
   * the status comment follows the run, then says what came of it.
   */
  /**
   * A run on a PR that wrote a corrected description puts it on the PR. Its
   * reply is already posted, so a failure here doesn't redeliver it.
   */
  private async redescribe(
    context: Context,
    record: OutboxRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (record.state !== "succeeded" || !attempt) return;
    await this.publisher.redescribe(context, attempt).catch(() => false);
  }

  private async deliverFix(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    terminal: boolean,
  ) {
    if (!terminal) {
      if (record.state === "running") {
        await this.upsertStatus(
          context,
          record.taskId,
          [
            MARKER,
            `Working on PR #${context.pullNumber}'s failed checks on ${record.detail?.machineName ?? "a machine"}.`,
          ].join("\n"),
        );
      }
      return;
    }
    const line = await this.fixes.finish(
      assignment,
      attempt,
      () => this.publisher.pushOnto(context, attempt!),
      (why) => this.publisher.retitle(context, attempt, why),
    );
    await this.redescribe(context, record, attempt);
    if (!line) return;
    const summary = decisionOf(shown(attempt)).summary.trim();
    await this.upsertStatus(
      context,
      record.taskId,
      [
        MARKER,
        line,
        ...(summary ? ["", "> " + summary.split("\n").join("\n> ")] : []),
        ...(attempt ? ["", provenance(attempt)] : []),
      ].join("\n"),
    );
  }

  /** A new PR's phase: none of its checks have reported yet. */
  private initialPhase(context: Context): Phase {
    return evaluate(context.checks, new Map()).phase;
  }

  private statusBody(
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    pullRequest: PullRequest | undefined,
    unmovable: ReadonlyArray<string> = [],
  ): string {
    const summary = shown(attempt).trim();
    const lines = [MARKER];
    switch (record.state) {
      case "queued":
        lines.push(
          record.reason === SENIOR_TAKEOVER
            ? `A Sr Engineer is taking this over: ${record.detail?.takeover ?? "the Jr Engineer's run didn't work"}. Queued for a machine.`
            : "Queued. Waiting for a machine to pick this up.",
        );
        break;
      case "running": {
        const by = attempt ? ranBy(attempt) : undefined;
        lines.push(
          `Working on this on ${record.detail?.machineName ?? "a machine"}${by ? ` (${by})` : ""}${assignment.agentProfile ? ` with ${assignment.agentProfile}` : ""}.`,
        );
        if (assignment.takeover) {
          lines.push(
            "",
            `A Sr Engineer took this over: ${assignment.takeover}.`,
          );
        }
        break;
      }
      case "reconciliation_required":
        lines.push(
          "The machine working on this went offline. Work resumes when it returns, or it can be reassigned.",
        );
        break;
      case "succeeded":
        lines.push(
          !pullRequest
            ? `Done, no changes were needed.`
            : pullRequest.pushed
              ? `Pushed ${pullRequest.pushed.slice(0, 7)} to PR #${pullRequest.number}.`
              : phaseLine(
                  pullRequest.number,
                  undefined,
                  evaluate(contextOf(record).checks, new Map()),
                ),
        );
        break;
      case "failed":
        lines.push(
          pullRequest
            ? `Draft PR #${pullRequest.number} has the changes, but ${record.reason ?? "it failed"}.`
            : `Could not finish: ${record.reason ?? "the attempt failed"}.`,
        );
        break;
      case "canceled":
        lines.push("Canceled.");
        break;
      default:
        lines.push(`Status: ${record.state}.`);
    }
    if (summary && ["succeeded", "failed"].includes(record.state)) {
      lines.push("", "> " + summary.split("\n").join("\n> "));
    }
    if (assignment.takeover && ["succeeded", "failed"].includes(record.state)) {
      lines.push(
        "",
        `A Sr Engineer took this over from a Jr Engineer: ${assignment.takeover}.`,
      );
    }
    if (unmovable.length > 0) {
      lines.push(
        "",
        `I can't move this card on ${unmovable.join(" or ")} because this issue is in ${contextOf(record).owner}; move it by hand, or connect ${this.app.accountLogin} to let me.`,
      );
    }
    if (attempt && ["succeeded", "failed"].includes(record.state)) {
      lines.push("", provenance(attempt));
    }
    return lines.join("\n");
  }

  /**
   * The agent's `Note:` lines become proposals an operator accepts or
   * rejects. Keyed by attempt and line, so a redelivery proposes each once.
   */
  private async propose(
    context: Context,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
  ) {
    if (!this.memory) return;
    const { notes } = notesOf(attempt.result?.summary ?? "");
    // An organization whose memory is read-only keeps no proposals.
    await unlessUnsupported(
      () =>
        recordNotes(
          this.memory!,
          context.owner,
          context.repo,
          notes,
          `${assignment.assignmentId}/${attempt.attemptId}`,
          assignment.role?.name,
          this.app ? authorOfLink(this.app, context.owner) : undefined,
          this.app ? (login) => isKado(this.app!, login) : undefined,
        ),
      undefined,
    );
  }

  /**
   * A run that carried on from someone's answer replies to them in the
   * thread: the status comment sits above their reply, where nobody sees
   * it change. Once per run.
   */
  /**
   * Answer whoever answered the run: what it said back to them, or thanks,
   * with where the work stands. The status comment carries the rest.
   */
  private async replyToAnswer(
    context: Context,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    status: string,
  ) {
    const by = assignment.answeredBy ?? assignment.source.context?.answeredBy;
    if (!by || assignment.state === "canceled") return;
    if (
      !(await this.coordinator.claimEvent(
        "answer-reply",
        assignment.assignmentId,
      ))
    ) {
      return;
    }
    const where = status.replace(MARKER, "").trim().split("\n")[0];
    const { reply } = notesOf(attempt?.result?.summary ?? "");
    await this.app.request(
      context.installationId,
      "POST",
      `/repos/${context.owner}/${context.repo}/issues/${context.issueNumber}/comments`,
      {
        body: `@${String(by)} ${reply ?? "thanks, I carried on with your answer."}\n\n${where}`,
      },
      context.repo,
    );
  }

  /** A finished review: posted once as a comment review, and said where. */
  private async deliverReview(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (
      !(await this.coordinator.claimEvent("review", assignment.assignmentId))
    ) {
      return;
    }
    const c = assignment.source.context ?? {};
    const number = Number(c.pullNumber);
    const repoPath = `/repos/${context.owner}/${context.repo}`;
    let said: string;
    if (record.state === "succeeded" && attempt?.result?.summary) {
      const review = reviewOf(attempt.result.summary);
      const call = (method: string, path: string, body?: unknown) =>
        this.app.request(
          context.installationId,
          method,
          `${repoPath}${path}`,
          body,
          context.repo,
        );
      if (c.juniorGate) {
        await this.juniorVerdict(context, number, review);
      }
      try {
        const url = await postReview(call, number, String(c.headSha), review);
        said = `Reviewed ${context.owner}/${context.repo}#${number}${url ? `: <${url}|the review>` : ""}.`;
      } catch (error) {
        // GitHub wouldn't take it as a review (the PR moved on, or a
        // permission): the review still lands, as a comment.
        const inline = review.comments
          .map((r) => `- \`${r.path}\` line ${r.line}: ${r.body}`)
          .join("\n");
        await call("POST", `/issues/${number}/comments`, {
          body: [review.summary, ...(inline ? ["", inline] : [])].join("\n"),
        });
        said = `Reviewed ${context.owner}/${context.repo}#${number}, posted as a comment because GitHub refused the review (${error instanceof Error ? error.message : String(error)}).`;
      }
    } else {
      said = `My review of ${context.owner}/${context.repo}#${number} didn't finish${record.state === "canceled" ? " (canceled)" : `: ${assignment.reason ?? "the run failed"}`}.`;
      // A Jr Engineer's PR whose gate review didn't finish goes on to people,
      // who review it anyway; it isn't held forever.
      if (c.juniorGate) {
        await this.juniorVerdict(context, number, undefined);
      }
      if (record.state !== "canceled" && !c.juniorGate) {
        await this.app
          .request(
            context.installationId,
            "POST",
            `${repoPath}/issues/${number}/comments`,
            {
              body: `${c.requestedBy ? `@${String(c.requestedBy)} ` : ""}I couldn't finish reviewing this: ${assignment.reason ?? "the run failed"}.`,
            },
            context.repo,
          )
          .catch(() => undefined);
      }
    }
    if (this.notify && c.team && c.channel && c.threadTs) {
      await this.notify(
        {
          team: String(c.team),
          channel: String(c.channel),
          threadTs: String(c.threadTs),
        },
        said,
      ).catch(() => undefined);
    }
  }

  /**
   * The Reviewer's review of a Jr Engineer's PR is in. Nothing blocking:
   * the Jr Engineer did well and people are asked next. Blocking: it
   * failed, and a Sr Engineer takes the PR over on its branch. No verdict
   * (the review didn't finish): people are asked anyway.
   */
  private async juniorVerdict(
    context: Context,
    number: number,
    review: ReturnType<typeof reviewOf> | undefined,
  ) {
    const repository = `${context.owner}/${context.repo}`;
    const pr = await this.coordinator.getPullRequest(repository, number);
    const junior = pr?.junior;
    if (!pr || !junior || junior.takenOver) return;
    if (junior.review?.state && junior.review.state !== "running") return;
    const now = new Date().toISOString();
    const blocking = Boolean(review?.blocking);
    const reviewState: "passed" | "blocking" = blocking ? "blocking" : "passed";
    await this.coordinator.updatePullRequest(repository, number, {
      junior: {
        ...junior,
        ...(junior.review
          ? { review: { ...junior.review, state: reviewState } }
          : {}),
        ...(blocking
          ? {
              takenOver: {
                at: now,
                reason: "the Reviewer found blocking problems",
              },
            }
          : {}),
      },
      // Looked at again on the next pass, which asks people or not.
      applied: null,
    });
    if (!review) return;
    // Only a local model's work counts toward the repository's record.
    if (junior.local) {
      await this.coordinator
        .recordLocalOutcome(repository, {
          ok: !blocking,
          reason: blocking
            ? "the Reviewer found blocking problems"
            : "the Reviewer passed it",
          ref: `${repository}#${number}`,
        })
        .catch(() => undefined);
    }
    if (blocking) {
      await this.followUps.seniorTakeover(
        repository,
        number,
        "the Reviewer found problems that must be fixed",
        [
          "The Reviewer's review:",
          "",
          review.summary,
          ...review.comments.map(
            (c) => `- \`${c.path}\` line ${c.line}: ${c.body}`,
          ),
        ].join("\n"),
      );
    }
  }

  /**
   * A finished QA run: its report as one comment on the issue or PR, with
   * screenshots inline, the same in Slack with the screenshots as files,
   * and what it learned as testing notes. Secret values never get posted.
   */
  private async deliverQa(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (assignment.source.context?.preview) {
      await this.deliverPreview(context, record, assignment, attempt);
      return;
    }
    if (!(await this.coordinator.claimEvent("qa", assignment.assignmentId))) {
      return;
    }
    const c = assignment.source.context ?? {};
    const number = Number(c.issueNumber);
    const ref = `${context.owner}/${context.repo}#${number}`;
    const link =
      assignment.source.link ??
      `https://github.com/${context.owner}/${context.repo}/issues/${number}`;
    const asker = c.requestedBy ? String(c.requestedBy) : undefined;
    const threads = [
      ...(c.team && c.channel && c.threadTs
        ? [
            {
              team: String(c.team),
              channel: String(c.channel),
              threadTs: String(c.threadTs),
            },
          ]
        : []),
      ...(c.qaNodeId
        ? await this.coordinator.issueWatchers(String(c.qaNodeId))
        : []),
    ].filter(
      (t, i, all) =>
        all.findIndex(
          (o) => o.channel === t.channel && o.threadTs === t.threadTs,
        ) === i,
    );
    const comment = (body: string) =>
      this.app.request(
        context.installationId,
        "POST",
        `/repos/${context.owner}/${context.repo}/issues/${number}/comments`,
        { body },
        context.repo,
      );

    if (record.state !== "succeeded" || !attempt?.result?.summary) {
      if (record.state === "canceled") return;
      const said = `${asker ? `@${asker} ` : ""}I couldn't finish testing this: ${assignment.reason ?? "the run failed"}.`;
      await comment(said).catch(() => undefined);
      for (const thread of threads) {
        await this.notify?.(
          thread,
          `QA of <${link}|${ref}> didn't finish: ${assignment.reason ?? "the run failed"}.`,
        ).catch(() => undefined);
      }
      return;
    }

    const hidden = this.qa.secrets
      ? secretValues(await this.qa.secrets.values(context.owner))
      : [];
    const report = redactReport(qaReportOf(attempt.result.summary), hidden);
    const shots = attempt.screenshots?.length
      ? await publishScreenshots({
          artifacts: this.artifacts,
          ...(this.qa.screenshots ? { host: this.qa.screenshots } : {}),
          assignmentId: assignment.assignmentId,
          screenshots: attempt.screenshots,
        })
      : [];
    try {
      await comment(
        qaCommentBody({
          report,
          screenshots: shots,
          ...(asker ? { requestedBy: asker } : {}),
        }),
      );
    } catch (error) {
      // Not posted: the next delivery tries again.
      await this.coordinator.releaseEvent("qa", assignment.assignmentId);
      throw error;
    }
    const text = qaSlackText({ report, link, ref });
    for (const thread of threads) {
      if (this.qa.slack) {
        await this.qa.slack
          .postReport(
            thread,
            text,
            shots,
            needsLogin(report)
              ? { owner: context.owner, repo: context.repo }
              : undefined,
          )
          .catch(() => undefined);
      } else {
        await this.notify?.(thread, text).catch(() => undefined);
      }
    }
    // What it found out about testing here, for the next QA run.
    for (const [index, learned] of report.learned.entries()) {
      if (!this.memory) break;
      // A read-only memory provider keeps no testing notes.
      await unlessUnsupported(
        () =>
          this.memory!.addTesting(
            context.owner,
            { ...learned, repository: learned.repository ?? context.repo },
            `${assignment.assignmentId}:${index}`,
          ),
        undefined,
      );
    }
  }

  /**
   * A finished preview run: its link and screenshots go in the status
   * comment of the task that opened the PR. A run that failed leaves the
   * comment as it is; the PR is no worse for having no preview.
   */
  private async deliverPreview(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (record.state !== "succeeded" || !attempt?.result?.summary) return;
    const c = assignment.source.context ?? {};
    const parent = c.previewTaskId
      ? await this.coordinator.getTask(String(c.previewTaskId))
      : undefined;
    const pc = parent?.source.context;
    if (!parent?.statusCommentId || !pc?.owner || !pc.repo) return;
    if (
      !(await this.coordinator.claimEvent("preview", assignment.assignmentId))
    ) {
      return;
    }
    const hidden = this.qa.secrets
      ? secretValues(await this.qa.secrets.values(context.owner))
      : [];
    const report = redactReport(qaReportOf(attempt.result.summary), hidden);
    // Screenshots need a host to be shown; without one there is nothing to post.
    const shots =
      this.qa.screenshots && attempt.screenshots?.length
        ? await publishScreenshots({
            artifacts: this.artifacts,
            host: this.qa.screenshots,
            assignmentId: assignment.assignmentId,
            screenshots: attempt.screenshots,
          })
        : [];
    if (!shots.length && !c.previewUrl) return;
    const repository = `${String(pc.owner)}/${String(pc.repo)}`;
    const path = `/repos/${repository}/issues/comments/${parent.statusCommentId}`;
    const installationId = pc.installationId
      ? Number(pc.installationId)
      : context.installationId;
    try {
      const current = await this.app.request<{ body?: string }>(
        installationId,
        "GET",
        path,
        undefined,
        String(pc.repo),
      );
      await this.app.request(
        installationId,
        "PATCH",
        path,
        {
          body: withPreview(
            current.body ?? MARKER,
            previewSection({
              report,
              screenshots: shots,
              ...(c.previewUrl ? { url: String(c.previewUrl) } : {}),
            }),
          ),
        },
        String(pc.repo),
      );
    } catch (error) {
      await this.coordinator.releaseEvent("preview", assignment.assignmentId);
      throw error;
    }
  }

  /** A GitHub conversation turn's answer, posted once as a comment. */
  private async deliverReply(
    context: Context,
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (record.state === "canceled") return;
    if (
      !(await this.coordinator.claimEvent("reply", assignment.assignmentId))
    ) {
      return;
    }
    const asker = assignment.source.context?.requestedBy;
    const text =
      record.state === "succeeded" && attempt?.result?.summary
        ? spoken(attempt.result.summary)
        : `${asker ? `@${String(asker)} ` : ""}Sorry, I couldn't get to that: ${assignment.reason ?? "the run failed"}. Mention me to try again.`;
    if (!text) return;
    await this.app.request(
      context.installationId,
      "POST",
      `/repos/${context.owner}/${context.repo}/issues/${context.issueNumber}/comments`,
      { body: text },
      context.repo,
    );
  }

  /** Slack threads that asked about this issue hear how the run ended. */
  private async tellWatchers(
    context: Context,
    record: OutboxRecord,
    status: string,
  ) {
    if (!this.notify || !context.issueNodeId) return;
    if (!(await this.coordinator.claimEvent("watch", record.outboxId))) return;
    const line = status.replace(MARKER, "").trim().split("\n")[0];
    const link = `<https://github.com/${context.owner}/${context.repo}/issues/${context.issueNumber}|${context.owner}/${context.repo}#${context.issueNumber}>`;
    for (const thread of await this.coordinator.issueWatchers(
      context.issueNodeId,
    )) {
      await this.notify(
        thread,
        `${link}: ${mrkdwn(line, `${context.owner}/${context.repo}`)}`,
      ).catch(() => undefined);
    }
  }

  private async upsertStatus(context: Context, taskId: string, body: string) {
    // A run on a workspace repository's PR has no issue there to post on.
    if (!context.issueNumber) return;
    const task = await this.coordinator.getTask(taskId);
    const base = `/repos/${context.owner}/${context.repo}/issues`;
    if (task?.statusCommentId) {
      await this.app.request(
        context.installationId,
        "PATCH",
        `${base}/comments/${task.statusCommentId}`,
        { body },
        context.repo,
      );
      return;
    }
    const created = await this.app.request<{ id: number }>(
      context.installationId,
      "POST",
      `${base}/${context.issueNumber}/comments`,
      { body },
      context.repo,
    );
    const recorded = await this.coordinator.setTaskReply(
      taskId,
      "statusCommentId",
      String(created.id),
    );
    if (!recorded) {
      // Another delivery created the status comment first; keep that one.
      await this.app
        .request(
          context.installationId,
          "DELETE",
          `${base}/comments/${created.id}`,
          undefined,
          context.repo,
        )
        .catch(() => undefined);
      await this.upsertStatus(context, taskId, body);
    }
  }
}
