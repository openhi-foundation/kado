import {
  designPending,
  isTerminal,
  planAsk,
  planPending,
} from "@kado/protocol";
import { conversationOf, trim } from "../assistant/assistant";
import { fitCheckin } from "../checkins/changes";
import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  OutboxRecord,
} from "../coordinator";
import type { DeliveryTarget } from "../delivery";
import { authorOfLink, isKado } from "../github/members";
import { notesOf, recordNotes, spoken } from "../memory";
import { unlessUnsupported, type OrgMemoryProvider } from "../memory-provider";
import { boardRepository, linkedAfterRun, mrkdwn, repositoryOf } from "./api";
import { threadOf, type SlackReplies } from "./replies";
import { NOTHING_TO_REPORT } from "../assistant/prompt";
import type { GitHubApp } from "../github/app";
import { decisionOf, type GitHubCheckFixes } from "../github/fixes";
import type { GitHubFollowUps } from "../github/followups";
import {
  addHelpLabel,
  guardStopComment,
  guardStopOf,
  guardStopStatus,
  isDecoyStop,
  removeHelpLabel,
} from "../github/guardstop";
import type { GitHubLead } from "../github/lead";
import {
  publishContextOf,
  type GitHubPublisher,
  type PullRequest,
} from "../github/publisher";
import {
  askedAndWaiting,
  saveForAnswer,
  stoppedByGuard,
} from "../github/questions";
import { evaluate, phaseLine } from "../github/validation";
import type { HeldActions } from "../guard/held";
import { hitRule } from "../guard/log";
import {
  heldReason,
  OutboundHeld,
  outboundAllowScope,
  withOutboundAllowed,
  withOutboundAllowedFor,
} from "../guard/outbound";

const quote = (text: string | undefined) =>
  text?.trim() ? "> " + text.trim().split("\n").join("\n> ") : "";

/** A short line saying who did the work, in place of GitHub's details block. */
const byline = (attempt: AttemptRecord | undefined) => {
  const p = attempt?.provenance;
  if (!p) return "";
  return `_${p.agent}${p.agentVersion ? ` ${p.agentVersion}` : ""} on ${p.workerId}_`;
};

/**
 * Replies in Slack for tasks asked for there: one status message in the
 * request's thread, edited in place, and the PR through the GitHub App.
 * Every step is safe to repeat for the same outbox record.
 */
/**
 * The Slack status line, saying where the workspace's other PRs are. When
 * only they changed, it says so instead of "no changes were needed".
 */
export const withWorkspaceLinks = (
  line: string,
  others: ReadonlyArray<{ ref: string; url: string }>,
  onlyOthers: boolean,
): string => {
  if (!others.length) return line;
  const list = others.map((o) => `<${o.url}|${o.ref}>`).join(", ");
  return onlyOthers
    ? `Opened draft PRs in the other repositories: ${list}.`
    : `${line} Also: ${list}.`;
};

export class SlackDeliveryTarget implements DeliveryTarget {
  public readonly kind = "slack";
  private held?: Pick<HeldActions, "hold">;
  private lead?: GitHubLead;

  public constructor(
    private readonly coordinator: Coordinator,
    private readonly replies: SlackReplies,
    private readonly github?: {
      readonly app: GitHubApp;
      readonly publisher: GitHubPublisher;
      readonly fixes: GitHubCheckFixes;
      readonly followUps?: GitHubFollowUps;
    },
    private readonly memory?: OrgMemoryProvider,
  ) {}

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
   * was published: the thread is asked to allow or deny it.
   */
  private async heldPublish(record: OutboxRecord, error: OutboundHeld) {
    const task = await this.coordinator.getTask(record.taskId);
    const thread = task ? threadOf(task) : undefined;
    const reason = `${error.where} ${heldReason(error.hits).replace(/^it /, "")}`;
    const c = task?.source.context ?? {};
    await this.held?.hold({
      assignmentId: record.assignmentId,
      rule: hitRule(error.hits),
      reason,
      what: "change",
      ...(c.team && c.channel
        ? {
            where: {
              kind: "slack" as const,
              team: String(c.team),
              channel: String(c.channel),
              threadTs: String(c.threadTs ?? "dm"),
            },
          }
        : {}),
      send: {
        kind: "redeliver",
        outbox: record,
        fingerprint: error.fingerprint,
      },
    });
    if (task && thread) {
      await withOutboundAllowed(() =>
        this.replies.status(
          task,
          `Held before publishing: ${reason} Nothing was published.`,
          "",
        ),
      );
    }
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
      this.github
        ? this.github.publisher.withBrowserSecrets(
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

  private async deliverNow(record: OutboxRecord): Promise<void> {
    const context = publishContextOf(record.source);
    if (
      this.github &&
      !this.github.app.servesRepository(context.owner, context.repo)
    ) {
      return;
    }
    const assignment = await this.coordinator.getAssignment(
      record.assignmentId,
    );
    if (!assignment) return;
    // A person allowed what the outbound scan held in this run's publish.
    // A late "queued" or "running" must not undo a finished status.
    if (isTerminal(assignment.state) && !isTerminal(record.state)) return;
    const attempt = assignment.currentAttemptId
      ? await this.coordinator.getAttempt(
          assignment.assignmentId,
          assignment.currentAttemptId,
        )
      : undefined;
    const terminal = ["succeeded", "failed", "canceled"].includes(record.state);
    if (assignment.kind === "converse") {
      if (terminal) {
        if (attempt) await this.propose(context, assignment, attempt);
        await this.answer(record, assignment, attempt);
      }
      return;
    }
    if (record.state === "running") {
      const task = await this.coordinator.getTask(record.taskId);
      if (task?.guardStopRule) await this.clearHelp(context);
    }
    if (record.state === "succeeded") {
      const task = await this.coordinator.getTask(record.taskId);
      if (task?.urgent) {
        await this.coordinator.noteUrgent(record.taskId, undefined);
      }
    }
    // The Lead goes first: what it can answer from what's known never
    // reaches a person.
    let leadNote: string | undefined;
    if (
      this.lead &&
      this.github &&
      attempt !== undefined &&
      (record.state === "waiting_for_input" || askedAndWaiting(attempt))
    ) {
      const github = this.github;
      const led = await this.lead.onDelivery(
        context,
        record,
        assignment,
        attempt,
        () =>
          saveForAnswer(
            this.coordinator,
            github.publisher,
            context,
            assignment,
            attempt,
          ),
      );
      if (led.handled) {
        const task = await this.coordinator.getTask(record.taskId);
        const thread = task ? threadOf(task) : undefined;
        if (thread) {
          await this.replies
            .post(
              thread,
              "The Lead answered this from what's known, and the work carries on.",
            )
            .catch(() => undefined);
        }
        return;
      }
      leadNote = led.note;
    } else if (this.lead && record.state === "failed") {
      await this.lead.onFailed(context, assignment, attempt);
    }
    if (terminal && stoppedByGuard(attempt)) {
      await this.deliverGuardStop(record, attempt!, context, leadNote);
    } else if (record.state === "succeeded") {
      const task = await this.coordinator.getTask(record.taskId);
      if (task?.guardStopRule) {
        await this.clearHelp(context);
        await this.coordinator.noteGuardStop(record.taskId, undefined);
      }
    }
    if (record.state === "waiting_for_input" || askedAndWaiting(attempt)) {
      // The answer starts a new run that never reads this one's steering.
      await this.github?.publisher.settleSteering(
        context,
        assignment,
        attempt,
        undefined,
      );
      await this.deliverQuestion(
        record,
        assignment,
        attempt,
        context,
        leadNote,
      );
      return;
    }

    let line: string | undefined;
    let rest: string | undefined;
    let unapplied: string | undefined;
    if (context.followUp) {
      // A run answering feedback on the PR: it replies on GitHub; the
      // thread hears the outcome.
      if (!terminal || !this.github?.followUps) return;
      await this.github.publisher.settleSteering(context, assignment, attempt, {
        repository: `${context.owner}/${context.repo}`,
        number: Number(context.pullNumber),
      });
      line = await this.github.followUps.finish(assignment, attempt, () =>
        this.github!.publisher.pushOnto(context, attempt!),
      );
      if (!line) return;
    } else if (context.pullNumber) {
      // A run fixing the PR's failed checks.
      if (!terminal) {
        if (record.state !== "running") return;
        line = `Working on PR #${context.pullNumber}'s failed checks on ${record.detail?.machineName ?? "a machine"}.`;
      } else if (this.github) {
        await this.github.publisher.settleSteering(
          context,
          assignment,
          attempt,
          {
            repository: `${context.owner}/${context.repo}`,
            number: Number(context.pullNumber),
          },
        );
        line = await this.github.fixes.finish(
          assignment,
          attempt,
          () => this.github!.publisher.pushOnto(context, attempt!),
          (why) => this.github!.publisher.retitle(context, attempt, why),
        );
        if (!line) return;
        rest = [quote(decisionOf(this.shown(attempt)).summary), byline(attempt)]
          .filter(Boolean)
          .join("\n");
      }
    } else {
      let pullRequest: PullRequest | undefined;
      if (
        terminal &&
        record.state !== "canceled" &&
        attempt?.changesRef &&
        this.github
      ) {
        pullRequest = await this.github.publisher.publish(
          context,
          assignment,
          attempt,
        );
      }
      // The workspace's other repositories, each a PR of its own.
      let others: Array<{ ref: string; url: string }> = [];
      if (
        terminal &&
        record.state !== "canceled" &&
        attempt?.workspaceChanges?.length &&
        this.github
      ) {
        others = await this.github.publisher.publishWorkspace(
          context,
          assignment,
          attempt,
        );
        await this.coordinator.addWorkspacePullRequests(
          assignment.taskId,
          others.map((o) => o.url),
        );
        await this.github.publisher.linkSiblings([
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
      if (terminal && this.github) {
        const first = others[0]?.ref.match(/^(.+)#(\d+)$/);
        unapplied = await this.github.publisher.settleSteering(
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
      line = this.line(record, assignment.agentProfile, pullRequest, context);
      if (line) {
        line = withWorkspaceLinks(
          line,
          others,
          !pullRequest && record.state === "succeeded",
        );
      }
      if (["succeeded", "failed"].includes(record.state)) {
        rest = [quote(this.shown(attempt)), byline(attempt)]
          .filter(Boolean)
          .join("\n");
      }
    }
    if (terminal && attempt) await this.propose(context, assignment, attempt);
    if (unapplied) rest = [rest, unapplied].filter(Boolean).join("\n\n");
    if (!line) return;
    // Fresh, so a PR published just now is linked.
    const task = await this.coordinator.getTask(record.taskId);
    if (task) {
      await this.replies.status(task, line, rest, {
        cancellable: ["queued", "running", "waiting_for_input"].includes(
          record.state,
        ),
      });
    }
  }

  /**
   * A conversation turn finished: post the agent's answer where the person
   * asked, keep it in the conversation, and stop showing Kado thinking.
   */
  private async answer(
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    const c = assignment.source.context ?? {};
    const team = String(c.team);
    const channel = String(c.channel);
    const threadTs = String(c.threadTs);
    // Delivered once, however often the record comes round.
    if (
      !(await this.coordinator.claimEvent("answer", assignment.assignmentId))
    ) {
      return;
    }
    if (c.checkin) {
      await this.answerCheckin(record, assignment, attempt);
      return;
    }
    const text =
      record.state === "succeeded"
        ? this.shown(attempt).trim() || "Done."
        : record.state === "canceled"
          ? "Canceled."
          : `I couldn't answer that: ${record.reason ?? "the run failed"}. Try again, or say \`help\` to reach the Kado team.`;
    // The working placeholder becomes the answer.
    await this.replies.settle(
      team,
      channel,
      threadTs,
      c.placeholderTs ? String(c.placeholderTs) : undefined,
      await linkedAfterRun(this.coordinator, team, text),
    );
    const conversation = conversationOf({ team, channel, threadTs });
    const chat = await this.coordinator.getChat(conversation);
    await this.coordinator.putChat(
      conversation,
      trim([
        ...(chat?.messages ?? []),
        { role: "assistant", content: [{ text }] },
      ]),
      String(c.slackUser),
    );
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
    const c = assignment.source.context ?? {};
    const team = String(c.team);
    const channel = String(c.channel);
    const board = String(c.checkinName ?? c.checkin);
    const text = record.state === "succeeded" ? this.shown(attempt).trim() : "";
    const quiet =
      !text ||
      text.replace(/[*_`.\s]/g, "").toLowerCase() ===
        NOTHING_TO_REPORT.replace(/[.\s]/g, "").toLowerCase();
    if (quiet) {
      // A check-in that ran has said what it had to; keep what it found.
      if (record.state === "succeeded") {
        await this.coordinator.commitCheckinReports(assignment.assignmentId);
      }
      // Its thread, if it opened one for a proposal, says what it found.
      const opened = (await this.coordinator.getTask(assignment.taskId))
        ?.checkinTs;
      if (opened && record.state === "succeeded") {
        await this.replies.checkinSummary(
          assignment.taskId,
          team,
          channel,
          board,
          `Checked in on ${board}.`,
        );
      }
      return;
    }
    // A few lines at the top; the detail goes in a reply under it.
    const { post, thread } = fitCheckin(text);
    const repository = await boardRepository(
      this.coordinator,
      String(c.checkin),
    );
    const threadTs = await this.replies.checkinSummary(
      assignment.taskId,
      team,
      channel,
      board,
      await linkedAfterRun(this.coordinator, team, post, repository),
    );
    if (thread) {
      await this.replies.say(
        team,
        channel,
        threadTs,
        await linkedAfterRun(this.coordinator, team, thread, repository),
      );
    }
    // Posted: what it found is now what the board last reported.
    await this.coordinator.putCheckinThread(team, channel, threadTs);
    await this.coordinator.commitCheckinReports(assignment.assignmentId);
    await this.coordinator.putChat(
      conversationOf({ team, channel, threadTs }),
      [
        {
          role: "user",
          content: [{ text: `(Kado's scheduled check-in on ${board})` }],
        },
        { role: "assistant", content: [{ text }] },
      ],
      String(c.slackUser),
    );
  }

  /**
   * The agent asked a question: ask in the thread while its machine waits,
   * and keep the work once it stops. A reply in the thread is the answer.
   */
  private async deliverQuestion(
    record: OutboxRecord,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    context: ReturnType<typeof publishContextOf>,
    /** What the Lead made of it, when it couldn't answer. */
    leadNote?: string,
  ) {
    const task = await this.coordinator.getTask(record.taskId);
    const thread = task ? threadOf(task) : undefined;
    if (!task || !thread) return;
    if (record.state === "waiting_for_input") {
      const question = record.detail?.question ?? "a question";
      if (await this.coordinator.claimEvent("question", record.outboxId)) {
        const user = task.source.context?.slackUser;
        await this.replies.post(
          thread,
          planPending(assignment)
            ? `${user ? `<@${String(user)}> ` : ""}${mrkdwn(planAsk(question), repositoryOf(task))}\n\n${designPending(assignment) ? "Reply in this thread with the option you pick (Option A, B or C) and I'll build it, or say what to change and I'll revise the options." : 'Reply "approved" in this thread to have me build it, or reply with what to change and I\'ll revise the plan.'}`
            : `${user ? `<@${String(user)}> ` : ""}${mrkdwn(question, repositoryOf(task))}${leadNote ? `\n\n${mrkdwn(leadNote, repositoryOf(task))}` : ""}\n\nReply in this thread and I'll carry on.`,
        );
      }
      await this.replies.status(
        task,
        planPending(assignment)
          ? designPending(assignment)
            ? "Waiting for a pick: reply with the option you choose, or with changes to the options."
            : 'Waiting for plan approval: reply "approved", or with changes to the plan.'
          : `Waiting for an answer: ${question}`,
        undefined,
        { cancellable: true },
      );
      return;
    }
    if (!this.github || !attempt) return;
    const question = await saveForAnswer(
      this.coordinator,
      this.github.publisher,
      context,
      assignment,
      attempt,
    );
    await this.replies.status(
      task,
      stoppedByGuard(attempt)
        ? guardStopStatus(guardStopOf(attempt)!)
        : planPending(assignment)
          ? designPending(assignment)
            ? "Waiting for a pick. I've saved my work: reply in this thread with the option you choose, or with changes to the options."
            : 'Waiting for plan approval. I\'ve saved my work: reply "approved" in this thread, or with changes to the plan.'
          : `Waiting for an answer: ${question} I've saved my work and will carry on when someone replies in this thread.`,
      "",
    );
  }

  /** The issue or PR the run is about, if it has one to label. */
  private labelled(context: ReturnType<typeof publishContextOf>) {
    return context.pullNumber ?? context.issueNumber;
  }

  private async clearHelp(context: ReturnType<typeof publishContextOf>) {
    const number = this.labelled(context);
    if (this.github && number) {
      await removeHelpLabel(this.github.app, context, number);
    }
  }

  /**
   * The guard stopped the run: say in the thread what was refused and what
   * a person can do, and label the issue or PR it works on, if any. A
   * resumed run stopped by the same rule says it was stopped again.
   */
  private async deliverGuardStop(
    record: OutboxRecord,
    attempt: AttemptRecord,
    context: ReturnType<typeof publishContextOf>,
    /** What the Lead made of it, when it couldn't answer. */
    leadNote?: string,
  ) {
    const task = await this.coordinator.getTask(record.taskId);
    const thread = task ? threadOf(task) : undefined;
    if (!task || !thread) return;
    if (
      !(await this.coordinator.claimEvent("guard-stop", record.assignmentId))
    ) {
      return;
    }
    const stop = guardStopOf(attempt)!;
    const user = task.source.context?.slackUser;
    try {
      await this.replies.post(
        thread,
        mrkdwn(
          [
            guardStopComment(
              stop,
              !isDecoyStop(stop) &&
                task.guardStopRule === stop.rule &&
                task.guardStopAssignmentId !== record.assignmentId,
              user ? `<@${String(user)}>` : "",
            ),
            ...(leadNote && !isDecoyStop(stop) ? ["", leadNote] : []),
          ].join("\n"),
          repositoryOf(task),
        ),
      );
    } catch (error) {
      await this.coordinator.releaseEvent("guard-stop", record.assignmentId);
      throw error;
    }
    // A decoy stop is recorded too, so the label it adds comes off later.
    await this.coordinator.noteGuardStop(record.taskId, {
      rule: stop.rule,
      assignmentId: record.assignmentId,
    });
    const number = this.labelled(context);
    if (this.github && number) {
      await addHelpLabel(this.github.app, context, number);
    }
  }

  /** What people see of the agent's summary: its notes go to operators. */
  private shown(attempt: AttemptRecord | undefined) {
    return spoken(attempt?.result?.summary ?? "");
  }

  /**
   * The agent's `Note:` lines become proposals an operator accepts or
   * rejects, as for GitHub tasks. Keyed by attempt and line.
   */
  private async propose(
    context: { owner: string; repo: string },
    assignment: { assignmentId: string; role?: { name: string } },
    attempt: AttemptRecord,
  ) {
    if (!this.memory) return;
    const { notes } = notesOf(attempt.result?.summary ?? "");
    const app = this.github?.app;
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
          app ? authorOfLink(app, context.owner) : undefined,
          app ? (login) => isKado(app, login) : undefined,
        ),
      undefined,
    );
  }

  private line(
    record: OutboxRecord,
    agent: string | undefined,
    pullRequest: PullRequest | undefined,
    context: ReturnType<typeof publishContextOf>,
  ): string {
    const where = `${context.owner}/${context.repo}`;
    switch (record.state) {
      case "queued":
        return `Queued for ${where}. Waiting for a machine to pick this up.`;
      case "running":
        return `Working on this in ${where} on ${record.detail?.machineName ?? "a machine"}${agent ? ` with ${agent}` : ""}.`;
      case "reconciliation_required":
        return "The machine working on this went offline. Work resumes when it returns, or it can be reassigned.";
      case "succeeded":
        return pullRequest?.pushed
          ? `Pushed ${pullRequest.pushed.slice(0, 7)} to PR #${pullRequest.number}.`
          : pullRequest
            ? phaseLine(
                pullRequest.number,
                undefined,
                evaluate(context.checks, new Map()),
              )
            : "Done, no changes were needed.";
      case "failed":
        return pullRequest
          ? `Draft PR #${pullRequest.number} has the changes, but ${record.reason ?? "it failed"}.`
          : `Could not finish: ${record.reason ?? "the attempt failed"}.`;
      case "canceled":
        return "Canceled.";
      default:
        return `Status: ${record.state}.`;
    }
  }
}
