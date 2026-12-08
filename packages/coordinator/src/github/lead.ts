import { planPending, questionOf } from "@kado/protocol";
import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  OutboxRecord,
  PullRequestRecord,
} from "../coordinator";
import { takeoverInstructions } from "../coordinator";
import {
  Lead,
  type LeadGaveUpResult,
  type LeadPullResult,
  type LeadStopResult,
} from "../lead";
import type { GitHubApp } from "./app";
import { guardStopOf, safeText } from "./guardstop";
import type { PublishContext } from "./publisher";
import { stoppedByGuard } from "./questions";

/** What the Lead says, in the comments it posts. */
const SIGNATURE = "**Lead**";

/** Deliveries the Lead's restarts use, so they count and never repeat. */
const RESTART_PREFIX = "lead:";

interface Where {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
}

interface Issue {
  readonly title?: string;
  readonly body?: string | null;
}

interface Remark {
  readonly body?: string | null;
  readonly user?: { login?: string; type?: string } | null;
  readonly state?: string;
  readonly path?: string;
  readonly created_at?: string;
  readonly submitted_at?: string;
}

/** A remark as the Lead reads it: who said it, person or bot, and what. */
const remarkLine = (remark: Remark, kind: string): string | undefined => {
  const body = remark.body?.trim();
  if (!body && !remark.state) return undefined;
  const who = `${remark.user?.login ?? "someone"}${remark.user?.type === "Bot" ? " (automated reviewer)" : " (person)"}`;
  return `[${kind}] ${who}${remark.state ? ` ${remark.state.toLowerCase()}` : ""}${remark.path ? ` on ${remark.path}` : ""}: ${(body ?? "").slice(0, 1500)}`;
};

/** Files whose diffs say nothing a reviewer reads: lockfiles and snapshots. */
const NOISE =
  /(^|\/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|Pipfile\.lock)$|\.lock$|\.snap$|(^|\/)__snapshots__\/|\.min\.(js|css)$|\.map$/;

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
  files: ReadonlyArray<{ filename: string; patch?: string }>,
  unfetched = false,
): string => {
  const parts: Array<string> = [];
  let used = 0;
  let omitted = 0;
  for (const f of files) {
    let part: string;
    if (NOISE.test(f.filename)) {
      part = `--- ${f.filename}\n(generated or lock file; diff not shown)`;
    } else {
      const patch = f.patch ?? "(no text diff)";
      part = `--- ${f.filename}\n${
        patch.length > FILE_DIFF_CAP
          ? `${patch.slice(0, FILE_DIFF_CAP)}\n[cut: ${patch.length - FILE_DIFF_CAP} more characters]`
          : patch
      }`;
    }
    if (used + part.length > TOTAL_DIFF_CAP) {
      omitted++;
      parts.push(`--- ${f.filename}\n(diff not shown: the PR is too large)`);
      continue;
    }
    used += part.length;
    parts.push(part);
  }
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
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    public readonly lead: Lead,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /** The card's text and the last of the thread, for an issue or PR. */
  public async read(
    where: Where,
    number: number | undefined,
  ): Promise<{ card: string; thread: string }> {
    if (!number) return { card: "", thread: "" };
    const base = `/repos/${where.owner}/${where.repo}/issues/${number}`;
    try {
      const issue = await this.app.request<Issue>(
        where.installationId,
        "GET",
        base,
        undefined,
        where.repo,
      );
      const comments = await this.app.request<Array<Remark>>(
        where.installationId,
        "GET",
        `${base}/comments?per_page=30`,
        undefined,
        where.repo,
      );
      return {
        card: `${issue.title ?? ""}\n\n${issue.body ?? ""}`.trim(),
        thread: (Array.isArray(comments) ? comments : [])
          .map((c) => remarkLine(c, "comment"))
          .filter(Boolean)
          .join("\n\n"),
      };
    } catch (error) {
      this.log({
        msg: "kado.lead_read_failed",
        issue: `${where.owner}/${where.repo}#${number}`,
        error: error instanceof Error ? error.message : String(error),
      });
      return { card: "", thread: "" };
    }
  }

  private async comment(where: Where, number: number, body: string) {
    await this.app.request(
      where.installationId,
      "POST",
      `/repos/${where.owner}/${where.repo}/issues/${number}/comments`,
      { body },
      where.repo,
    );
  }

  /**
   * A worker asked a question, or the guard stopped it. The Lead answers
   * from what's known and records the answer; the run carries on from it.
   * `save` keeps a stopped run's work so the answer can resume it.
   * `handled` means an earlier delivery already answered.
   */
  public async onStop(args: {
    readonly where: Where;
    /** The issue or PR the work is on. */
    readonly number: number | undefined;
    readonly assignment: AssignmentRecord;
    readonly kind: "question" | "guard_stop";
    readonly question: string;
    readonly rule?: string;
    readonly repeat?: boolean;
    /** The run's machine is still waiting for the answer. */
    readonly live: boolean;
    readonly save: () => Promise<unknown>;
  }): Promise<LeadStopResult | { readonly outcome: "handled" }> {
    const { where, assignment } = args;
    const id = assignment.assignmentId;
    // A planted-instruction alarm isn't the Lead's to answer, only to flag.
    if (args.rule === "decoy") {
      await this.urgent(
        assignment,
        "guard_stop",
        "Stopped by a security rule.",
      );
      return { outcome: "skipped", why: "decoy" };
    }
    if (!(await this.coordinator.claimEvent("lead-stop", id))) {
      return { outcome: "handled" };
    }
    let answered = false;
    try {
      const { card, thread } = await this.read(where, args.number);
      const result = await this.lead.decide({
        owner: where.owner,
        repository: `${where.owner}/${where.repo}`,
        taskId: assignment.taskId,
        assignmentId: id,
        kind: args.kind,
        question: args.question,
        ...(args.rule ? { rule: args.rule } : {}),
        ...(args.repeat ? { repeat: args.repeat } : {}),
        card,
        thread,
        ...(args.number
          ? {
              link: `https://github.com/${where.owner}/${where.repo}/issues/${args.number}`,
            }
          : {}),
      });
      if (result.outcome !== "answered") {
        // Not the Lead's to answer: the person is asked, and a stop the
        // Lead couldn't resolve is urgent for the check-in.
        if (args.kind === "guard_stop") {
          await this.urgent(assignment, "guard_stop", args.question);
          await this.lead.countStall(
            {
              owner: where.owner,
              repository: `${where.owner}/${where.repo}`,
              taskId: assignment.taskId,
            },
            `guard_stop:${args.rule ?? "unknown"}`,
            args.question,
          );
        }
        // The sweep must not ask the Lead about it again.
        if (result.outcome === "escalate") {
          await this.coordinator.claimEvent("lead-escalated", id);
        }
        return result;
      }
      // Kept, so the answer has work to continue.
      if (!args.live) await args.save();
      const how = await this.coordinator.answer(
        assignment.taskId,
        `The Lead answered: ${result.answer}`,
      );
      if (!how) {
        return { outcome: "skipped", why: "error" };
      }
      answered = true;
      // So a repeat of the same stop under the next run is seen as one.
      if (args.kind === "guard_stop" && args.rule) {
        await this.coordinator
          .noteGuardStop(assignment.taskId, {
            rule: args.rule,
            assignmentId: id,
          })
          .catch((error: unknown) =>
            this.log({
              msg: "kado.lead_guard_note_failed",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
      await this.coordinator.noteUrgent(assignment.taskId, undefined);
      if (args.number) {
        await this.comment(
          where,
          args.number,
          [
            `${SIGNATURE}: ${result.answer}`,
            "",
            `Recorded as a decision: ${result.decision}`,
          ].join("\n"),
        ).catch((error: unknown) =>
          this.log({
            msg: "kado.lead_comment_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      this.log({
        msg: "kado.lead_answered",
        kind: args.kind,
        taskId: assignment.taskId,
        how,
      });
      return result;
    } finally {
      // Only an answer is final; anything else may be tried again.
      if (!answered) await this.coordinator.releaseEvent("lead-stop", id);
    }
  }

  /**
   * A delivery of a question or a stop, for any surface: the Lead's turn,
   * from what the outbox record and attempt say. Answered, the run carries
   * on and nobody is asked (`handled`). Otherwise `note` is what it made of
   * it, for the person who is asked. Never stands between a question and a
   * person: a failure here asks the person as before.
   */
  public async onDelivery(
    context: PublishContext,
    record: Pick<OutboxRecord, "state" | "detail" | "taskId">,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    save: () => Promise<unknown>,
  ): Promise<{ handled: boolean; note?: string }> {
    // A plan's approval is a person's to give.
    if (planPending(assignment)) return { handled: false };
    const guard = stoppedByGuard(attempt) ? guardStopOf(attempt) : undefined;
    const live = record.state === "waiting_for_input";
    const task = guard
      ? await this.coordinator.getTask(record.taskId)
      : undefined;
    const question = guard
      ? `Kado's guard refused ${guard.tool}${guard.target ? ` (${guard.target})` : ""} under its ${guard.rule} rule: ${safeText(guard.reason)}`
      : live
        ? (record.detail?.question ?? "a question")
        : (questionOf(attempt?.result?.summary ?? "") ?? "a question");
    try {
      const result = await this.onStop({
        where: context,
        number:
          context.pullNumber && (context.followUp || !context.issueNumber)
            ? context.pullNumber
            : context.issueNumber,
        assignment,
        kind: guard ? "guard_stop" : "question",
        question,
        ...(guard ? { rule: guard.rule } : {}),
        repeat:
          !!guard &&
          task?.guardStopRule === guard.rule &&
          task.guardStopAssignmentId !== assignment.assignmentId,
        live,
        save,
      });
      if (result.outcome === "answered" || result.outcome === "handled") {
        return { handled: true };
      }
      if (result.outcome === "escalate") {
        return {
          handled: false,
          note: [
            `I looked first, and this needs you: ${result.reason}`,
            ...(result.options.length
              ? ["", ...result.options.map((o) => `- ${o}`)]
              : []),
            ...(result.recommendation
              ? ["", `I'd pick: ${result.recommendation}`]
              : []),
          ].join("\n"),
        };
      }
      return { handled: false };
    } catch (error) {
      this.log({
        msg: "kado.lead_stop_failed",
        assignmentId: assignment.assignmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { handled: false };
    }
  }

  /** A run failed: if it gave up, it's urgent and the Lead looks for the cause. */
  public async onFailed(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
  ) {
    if (stoppedByGuard(attempt)) return;
    try {
      await this.onGaveUp({
        where: context,
        number: context.pullNumber ?? context.issueNumber,
        assignment,
        attempt,
        restartable:
          (assignment.kind ?? "code") === "code" &&
          !context.followUp &&
          !context.pullNumber &&
          Boolean(context.issueNumber),
      });
    } catch (error) {
      this.log({
        msg: "kado.lead_gave_up_failed",
        assignmentId: assignment.assignmentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The task is an urgent check-in item. */
  private async urgent(
    assignment: AssignmentRecord,
    kind: "gave_up" | "guard_stop",
    reason: string,
  ) {
    await this.coordinator
      .noteUrgent(assignment.taskId, {
        kind,
        assignmentId: assignment.assignmentId,
        reason: reason.replace(/\s+/g, " ").trim().slice(0, 300),
        at: new Date().toISOString(),
      })
      .catch((error: unknown) =>
        this.log({
          msg: "kado.lead_urgent_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  }

  /**
   * A worker gave up: it's an urgent check-in item. The Lead looks for the
   * cause and restarts the work with another approach, hands it to a Sr
   * Engineer, or leaves it to a person.
   */
  public async onGaveUp(args: {
    readonly where: Where;
    readonly number: number | undefined;
    readonly assignment: AssignmentRecord;
    readonly attempt: AttemptRecord | undefined;
    /** A plain code run on an issue: the only kind restarted from the card. */
    readonly restartable: boolean;
  }): Promise<LeadGaveUpResult | { readonly action: "handled" }> {
    const { where, assignment } = args;
    const summary =
      args.attempt?.result?.summary ?? "It stopped without saying why.";
    await this.urgent(assignment, "gave_up", summary);
    if (
      !(await this.coordinator.claimEvent(
        "lead-gave-up",
        assignment.assignmentId,
      ))
    ) {
      return { action: "handled" };
    }
    let done = false;
    try {
      const task = await this.coordinator.getTask(assignment.taskId);
      const earlier: Array<AssignmentRecord> = [];
      for (const id of task?.assignmentIds ?? []) {
        const a = await this.coordinator.getAssignment(id);
        if (a) earlier.push(a);
      }
      const restarts = earlier.filter((a) =>
        a.source.deliveryId?.startsWith(RESTART_PREFIX),
      ).length;
      const { card, thread } = await this.read(where, args.number);
      const result = await this.lead.gaveUp({
        owner: where.owner,
        repository: `${where.owner}/${where.repo}`,
        taskId: assignment.taskId,
        assignmentId: assignment.assignmentId,
        summary,
        card,
        thread,
        restarts,
        senior: earlier.some((a) =>
          a.source.deliveryId?.startsWith(`${RESTART_PREFIX}senior:`),
        ),
      });
      if (
        (result.action === "retry" || result.action === "senior") &&
        args.restartable &&
        earlier.length
      ) {
        const first = earlier[0];
        const why = `The last attempt gave up:\n${summary}\n\nThe Lead says to try differently: ${result.hint}`;
        const instructions =
          result.action === "senior"
            ? takeoverInstructions(first.instructions, why)
            : `${first.instructions}\n\n## The last attempt gave up\n\n${why}`;
        await this.coordinator.addAssignment(assignment.taskId, {
          source: {
            ...first.source,
            deliveryId: `${RESTART_PREFIX}${result.action === "senior" ? "senior:" : ""}${assignment.assignmentId}`,
          },
          title: first.title,
          instructions,
          baseRef: first.baseRef,
          ...(result.action === "senior"
            ? { seniorOnly: true, takeover: result.hint }
            : {}),
        });
        if (args.number) {
          await this.comment(
            where,
            args.number,
            `${SIGNATURE}: the last run gave up (${result.cause.replace(/-/g, " ")}), so I started it again${result.action === "senior" ? " with a Sr Engineer" : ""}: ${result.hint}`,
          ).catch(() => undefined);
        }
        done = true;
      } else if (result.action === "skipped") {
        done = false;
      } else {
        done = true;
      }
      return result;
    } finally {
      if (!done) {
        await this.coordinator.releaseEvent(
          "lead-gave-up",
          assignment.assignmentId,
        );
      }
    }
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
    const base = `/repos/${record.repository}/pulls/${record.number}`;
    const get = <T>(path: string) =>
      this.app.request<T>(
        where.installationId,
        "GET",
        path,
        undefined,
        where.repo,
      );
    const filesOf = async () => {
      const all: Array<{ filename: string; patch?: string }> = [];
      let more = false;
      for (let page = 1; page <= 3; page++) {
        const got = await get<Array<{ filename: string; patch?: string }>>(
          `${base}/files?per_page=100&page=${page}`,
        );
        const list = Array.isArray(got) ? got : [];
        all.push(...list);
        if (list.length < 100) break;
        if (page === 3) more = true;
      }
      return { all, more };
    };
    const [pull, fetched, reviews, inline, comments] = await Promise.all([
      get<{ title?: string; body?: string | null }>(base),
      filesOf(),
      get<Array<Remark>>(`${base}/reviews?per_page=50`),
      get<Array<Remark>>(`${base}/comments?per_page=100`),
      get<Array<Remark>>(
        `/repos/${record.repository}/issues/${record.number}/comments?per_page=50`,
      ),
    ]);
    const task = await this.coordinator.getTask(record.taskId);
    const first = task?.assignmentIds[0]
      ? await this.coordinator.getAssignment(task.assignmentIds[0])
      : undefined;
    const issue = first?.source.context?.issueNumber;
    const card = issue
      ? (
          await this.read(
            {
              installationId: where.installationId,
              owner: String(first?.source.context?.owner ?? where.owner),
              repo: String(first?.source.context?.repo ?? where.repo),
            },
            Number(issue),
          )
        ).card
      : "";
    const remarks = [
      ...reviews.map((r) => ({
        at: r.submitted_at ?? "",
        line: remarkLine(r, "review"),
      })),
      ...inline.map((r) => ({
        at: r.created_at ?? "",
        line: remarkLine(r, "line comment"),
      })),
      ...comments.map((r) => ({
        at: r.created_at ?? "",
        line: remarkLine(r, "comment"),
      })),
    ]
      .filter((r) => r.line)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((r) => r.line);
    return this.lead.review({
      owner: where.owner,
      repository: record.repository,
      number: record.number,
      sha: args.sha,
      title: pull.title ?? "",
      description: pull.body ?? "",
      ...(card ? { card } : {}),
      diff: diffOf(fetched.all, fetched.more),
      threads: remarks.join("\n\n"),
      checks: args.checks,
      facts: { ci: args.ci, conflicts: args.conflicts },
    });
  }

  /** The Lead's note on a PR, for the person who signs off. */
  public async note(
    where: Where,
    record: Pick<PullRequestRecord, "repository" | "number">,
    sha: string,
    text: string,
  ) {
    await this.app.request(
      where.installationId,
      "POST",
      `/repos/${record.repository}/issues/${record.number}/comments`,
      { body: `${SIGNATURE} (${sha.slice(0, 7)}): ${text}` },
      where.repo,
    );
  }
}
