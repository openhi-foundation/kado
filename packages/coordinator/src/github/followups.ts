import { isTerminal, planPending } from "@kado/protocol";
import { z } from "zod";
import { syncWithBase } from "./base-sync";
import { fixRunning } from "./fixes";
import { issueImages } from "./images";
import type {
  AssignmentRecord,
  AttemptRecord,
  Coordinator,
  Feedback,
  FollowUpRecord,
  PullRequestRecord,
} from "../coordinator";
import { newId } from "../ids";
import { spoken } from "../memory";
import { isPermissionError, type GitHubApp } from "./app";
import {
  conversationSection,
  fetchBranchLog,
  fetchConversation,
  type ConversationEntry,
} from "./conversation";
import { roleFromLabels } from "./labels";
import { isKado, memberCheck } from "./members";
import { contextForPull, onlyThisRepository, prDescription } from "./runs";

const FollowUpPullSchema = z.looseObject({
  head: z.looseObject({
    ref: z.string().min(1),
    sha: z.string().min(1),
  }),
  body: z.string().nullish(),
  base: z.looseObject({ ref: z.string().min(1) }),
  state: z.string().min(1),
  labels: z.array(z.looseObject({ name: z.string() })).optional(),
});

const ReadyGatePullSchema = z.looseObject({
  draft: z.boolean().optional(),
  node_id: z.string().min(1).optional(),
  state: z.string().min(1),
  head: z.looseObject({
    sha: z.string().min(1),
    ref: z.string().optional(),
  }),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().optional(),
});

const ReadyGateReviewSchema = z.looseObject({
  user: z.looseObject({ login: z.string().min(1) }).nullish(),
  state: z.string().min(1),
  author_association: z.string().optional(),
  commit_id: z.string().optional(),
});

const CollaboratorPermissionSchema = z.looseObject({
  permission: z.string().optional(),
});

const CheckRunEntrySchema = z.looseObject({
  status: z.string().min(1),
  conclusion: z.string().nullish(),
});

const CheckRunsPageSchema = z.looseObject({
  check_runs: z.array(CheckRunEntrySchema),
});

const CombinedStatusSchema = z.looseObject({
  state: z.string().optional(),
  total_count: z.number().optional(),
});

const ReviewThreadsSchema = z.looseObject({
  repository: z
    .looseObject({
      pullRequest: z
        .looseObject({
          reviewThreads: z.looseObject({
            nodes: z.array(
              z.looseObject({
                id: z.string().min(1),
                isResolved: z.boolean(),
                comments: z.looseObject({
                  nodes: z.array(z.looseObject({ databaseId: z.number() })),
                }),
              }),
            ),
          }),
        })
        .nullish(),
    })
    .nullish(),
});

type ReadyGateReview = z.infer<typeof ReadyGateReviewSchema>;

/** How long Kado waits after feedback so a whole review lands as one run. */
export const FOLLOW_UP_DELAY_MS = 2 * 60_000;
/**
 * Follow-up runs per PR, since a person last mentioned Kado there, before
 * Kado hands it back to the people on it.
 */
export const MAX_FOLLOW_UPS = 5;
/** Marks a PR ready for review when the cap would hand it back in draft. */
const READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;
/**
 * Rounds in a row that only merge the base branch in may skip the cap, before
 * they count like any other: a merge that keeps failing, or a base that keeps
 * moving, can't run forever.
 */
export const MAX_BASE_SYNCS = 3;
/**
 * A round whose whole feedback is the base-branch conflict item only merges
 * the base in, so it doesn't count toward the cap. This relies on the
 * conflict item's instructions: the run is told to merge and nothing else,
 * and a push that isn't a real merge is reported as a failed merge, not kept.
 * The queued kind is the signal; the run's diff isn't inspected.
 */
const baseSyncOnly = (
  feedback: ReadonlyArray<Feedback>,
  syncRuns: number | undefined,
) =>
  feedback.length > 0 &&
  feedback.every((f) => f.kind === "conflict") &&
  (syncRuns ?? 0) < MAX_BASE_SYNCS;
/** Associations that can hold write access; the approver's permission is still confirmed. */
const WRITERS = ["OWNER", "MEMBER", "COLLABORATOR"];
/**
 * What a claim that never started gives back, as recorded on the claim itself
 * (not re-derived): a sync slot if it skipped the cap, a followup count if not.
 */
const giveBack = (f: FollowUpRecord) => ({
  skippedCap: undefined,
  ...(f.skippedCap
    ? { syncRuns: Math.max(0, (f.syncRuns ?? 0) - 1) }
    : { runs: Math.max(0, f.runs - 1) }),
});
/**
 * How long a finished run may still hold its PR before the backstop lets
 * it go: long enough for its delivery and that delivery's retries.
 */
export const STALE_RUN_MS = 15 * 60_000;
/** Marks a PR claimed by a run that is still being started. */
const CLAIM_PREFIX = "claim_";
/** The longest piece of feedback quoted to the agent. */
const FEEDBACK_CHARS = 4_000;

/** "@kado stop" on a PR: leave it to the people on it. */
export const STOP =
  /^\s*(?:please\s+)?(?:(?:stop|pause)(?:\s+(?:working(?:\s+on\s+(?:this|it))?|following\s+up|here|on\s+(?:this|it)|this|it))?|hands\s+off|leave\s+(?:it|this)(?:\s+(?:alone|to\s+(?:me|us|the\s+team)))?)(?:\s+please)?\s*(?:$|[.,!;:-])/i;

const mentions = (body: string, login: string) =>
  new RegExp(
    `(^|[^\\w-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
    "i",
  ).test(body);

const withoutMention = (body: string, login: string) =>
  body
    .replace(
      new RegExp(`@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"),
      "",
    )
    .trim();

/** What a follow-up run is asked to do, after the task's own instructions. */
export const followUpInstructions = (args: {
  readonly original: string;
  /** The PR's repository, the only one this run changes. */
  readonly repository: string;
  readonly number: number;
  readonly sha: string;
  readonly feedback: ReadonlyArray<Feedback>;
  /** The PR's description as it is now. */
  readonly description?: string | null;
  /** Everything said on the issue and the PR so far, oldest first. */
  readonly conversation?: ReadonlyArray<ConversationEntry>;
  /** The PR's commits past its base, newest first, and that base. */
  readonly commits?: ReadonlyArray<string>;
  readonly base?: string;
}): string =>
  [
    args.original,
    "",
    ...conversationSection({
      entries: args.conversation ?? [],
      commits: args.commits,
      base: args.base,
      points: new Map(args.feedback.map((f, i) => [f.id, i + 1])),
    }),
    "## Feedback on your PR",
    "",
    `You already opened PR #${args.number} for this, and it needs more work. Its head, ${args.sha.slice(0, 7)}, is checked out here: build on it, don't start over.`,
    "",
    ...args.feedback.flatMap((f, i) =>
      f.kind === "conflict"
        ? [
            `### Point ${i + 1}: merge conflict with \`${f.path}\``,
            "",
            f.body,
            "",
          ]
        : f.kind === "lead"
          ? [
              `### Point ${i + 1}: what the Lead found reading your PR`,
              "",
              f.body,
              "",
              "Fix each one, or say in your reply why it isn't a problem. Don't push back on a problem without checking the code.",
              "",
            ]
          : [
              `### Point ${i + 1}: @${f.author}${f.bot ? " (automated reviewer)" : ""}${f.kind === "review" && f.state ? ` (review: ${f.state.toLowerCase().replace(/_/g, " ")})` : ""}${f.path ? ` on \`${f.path}\`${f.line ? ` line ${f.line}` : ""}` : ""}`,
              "",
              f.body.length > FEEDBACK_CHARS
                ? `${f.body.slice(0, FEEDBACK_CHARS)}\n\n[Truncated: showing first ${FEEDBACK_CHARS} of ${f.body.length} characters. Read the full comment on PR #${args.number} before concluding this point is complete.]`
                : f.body,
              "",
            ],
    ),
    "Read each point against the whole conversation above, not alone: a point can depend on what was said or agreed earlier, and an earlier decision isn't undone by an issue text that is out of date. Review comments from a person that are still open count too, even if they aren't a point here: don't undo them. When an open review from a person and an automated reviewer's point disagree, the person's review outranks the automated one. Act on the PR owner's review (the person who asked for the work) before anyone else's, whoever posted last.",
    "",
    ...(args.feedback.some((f) => f.bot)
      ? [
          "Points from automated reviewers (bots such as Bugbot) can be wrong or noisy. Check each against the code: fix the real problems, and for the rest say briefly why not. They aren't people, so don't thank or @mention them.",
          "",
        ]
      : []),
    onlyThisRepository(args.repository),
    "",
    prDescription(args.description),
    "",
    "Work through every point:",
    "- Where they asked for a change, make it.",
    "- Where they asked a question, or you think the change would be wrong, change nothing for that point and answer it in your final message, with your reasons.",
    "",
    "Your final message is posted on the PR as your reply. Write it for the reviewers: what you changed for each point, and your answers, mentioning each person with @. Keep it short.",
    "Then end with one line per point, which Kado posts in that point's review thread and uses to resolve it: `Point <n>: fixed - <what you changed>` or `Point <n>: unchanged - <why>`.",
  ].join("\n");

const POINT_LINE =
  /^\s*[-*]?\s*\**Point\s+(\d+)(?::\**|\**:)\s*(fixed|unchanged)\b\s*(?:[-–—:]\s*)?(.*?)\s*$/i;

/**
 * The run's answer to each numbered point outside fenced code blocks, and its
 * message without those lines.
 */
export const pointsOf = (
  text: string,
): {
  points: Map<number, { fixed: boolean; text: string }>;
  summary: string;
} => {
  const points = new Map<number, { fixed: boolean; text: string }>();
  const kept: Array<string> = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    const match = POINT_LINE.exec(line);
    if (!match) {
      kept.push(line);
      continue;
    }
    points.set(Number(match[1]), {
      fixed: match[2].toLowerCase() === "fixed",
      text: match[3],
    });
  }
  return {
    points,
    summary: points.size
      ? kept
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim()
      : text,
  };
};

/**
 * Kado's answer to feedback on its own PRs: reviews, review comments and
 * PR comments from members start a run on the PR's branch, a couple of
 * minutes after the last one so a whole review is one run. The run's
 * changes are pushed onto the PR and its message is the reply.
 */
export class GitHubFollowUps {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly now: () => number = Date.now,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /**
   * Feedback on a PR Kado may have opened. Returns whether Kado keeps
   * it (it's Kado's PR and a member said it).
   */
  public async onFeedback(
    repository: string,
    number: number,
    installationId: number,
    feedback: Feedback,
  ): Promise<boolean> {
    if (isKado(this.app, feedback.author)) return false;
    // An approval asks for nothing: no follow-up.
    if (feedback.state?.toUpperCase() === "APPROVED") return false;
    const record = await this.coordinator.getPullRequest(repository, number);
    if (!record || record.done) return false;
    const owner = repository.split("/")[0];
    // People must be members; automated reviewers only review. A check
    // GitHub didn't answer throws, so the event is tried again.
    if (
      !feedback.bot &&
      !(await memberCheck(this.app)(owner, feedback.author))
    ) {
      return false;
    }
    if (feedback.bot && feedback.kind === "comment") return false;
    // A person's feedback is a human touch on the PR, counted once.
    if (!feedback.bot) {
      try {
        await this.coordinator.countTouch(repository, number, feedback.id);
      } catch (error) {
        if (isPermissionError(error) || error instanceof z.ZodError) {
          throw error;
        }
        // Counting is for the report: it never stops the feedback's handling.
        this.log({
          msg: "kado.touch_count_failed",
          repository,
          number,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    let followUp: FollowUpRecord = record.followUp ?? {
      pending: [],
      runs: 0,
    };
    let clearWaiting = false;
    const addressed = mentions(feedback.body, this.app.accountLogin);
    // The last run stopped to ask: a reply on the PR is the answer.
    // Only a person answers; a bot's finding is feedback for later.
    // Plan approval on GitHub requires an explicit @mention.
    if (
      followUp.waiting &&
      !feedback.bot &&
      !STOP.test(withoutMention(feedback.body, this.app.accountLogin))
    ) {
      const task = await this.coordinator.getTask(record.taskId);
      const active = task
        ? await this.coordinator.activeAssignment(task)
        : undefined;
      const waitingAssignment =
        active?.state === "waiting_for_input"
          ? active
          : task?.waiting
            ? await this.coordinator.getAssignment(task.waiting.assignmentId)
            : undefined;
      if (
        ((waitingAssignment && planPending(waitingAssignment)) ||
          Boolean(task?.waiting?.on?.length)) &&
        !addressed
      ) {
        return false;
      }
      if (!addressed && /^\s*@[\w-]+/.test(feedback.body)) {
        return false;
      }
      const how = await this.coordinator.answer(
        record.taskId,
        withoutMention(feedback.body, this.app.accountLogin),
        feedback.author,
      );
      if (how) {
        this.log({
          msg: "kado.follow_up_answered",
          repository,
          number,
          author: feedback.author,
          how,
        });
        // Answered: nothing on this PR waits any more (a resumed follow-up
        // already moved its record on).
        await this.change(repository, number, (f) =>
          f.waiting ? { ...f, waiting: false } : undefined,
        );
        return true;
      }
      // Nothing waits after all: take it as feedback.
      followUp = { ...followUp, waiting: false };
      clearWaiting = true;
    }
    const text = withoutMention(feedback.body, this.app.accountLogin);
    if (addressed && STOP.test(text)) {
      await this.change(repository, number, (f) => ({
        ...f,
        ...(clearWaiting ? { waiting: false } : {}),
        pending: [],
        paused: true,
        overLimit: false,
      }));
      await this.comment(
        installationId,
        repository,
        number,
        "OK, I'll leave this PR to you. Mention me here when you want me back on it.",
      );
      return true;
    }
    // Paused: only being asked back resumes it. Feedback that arrives while
    // the cap holds it is kept for then; a person's "stay out" drops it.
    if (followUp.paused && !addressed) {
      if (!followUp.overLimit) return true;
      await this.change(repository, number, (f) =>
        [...f.pending, ...(f.inFlight ?? [])].some((x) => x.id === feedback.id)
          ? undefined
          : { ...f, pending: [...f.pending, feedback] },
      );
      return true;
    }
    if (
      [...followUp.pending, ...(followUp.inFlight ?? [])].some(
        (f) => f.id === feedback.id,
      )
    ) {
      return true;
    }
    await this.change(repository, number, (f) =>
      [...f.pending, ...(f.inFlight ?? [])].some((x) => x.id === feedback.id)
        ? undefined
        : {
            ...f,
            ...(clearWaiting ? { waiting: false } : {}),
            paused: false,
            overLimit: false,
            // A person asking Kado by name is never a runaway loop: the cap
            // counts runs since the last time someone did.
            ...(addressed && !feedback.bot ? { runs: 0, syncRuns: 0 } : {}),
            pending: [...f.pending, feedback],
            dueAt: new Date(this.now() + FOLLOW_UP_DELAY_MS).toISOString(),
          },
    );
    this.log({
      msg: "kado.follow_up_queued",
      repository,
      number,
      author: feedback.author,
      kind: feedback.kind,
    });
    // Seen, the way a person shows it, while the feedback settles.
    await this.seen(installationId, repository, feedback.id);
    return true;
  }

  /** React with eyes to a comment Kado will act on; reviews take none. */
  private async seen(installationId: number, repository: string, id: string) {
    const [kind, n] = id.split(":");
    const path =
      kind === "comment"
        ? `/repos/${repository}/issues/comments/${n}/reactions`
        : kind === "review_comment"
          ? `/repos/${repository}/pulls/comments/${n}/reactions`
          : undefined;
    if (!path) return;
    await this.app
      .request(
        installationId,
        "POST",
        path,
        { content: "eyes" },
        repository.split("/")[1],
      )
      .catch((error: unknown) => {
        if (isPermissionError(error) || error instanceof z.ZodError) {
          throw error;
        }
        return undefined;
      });
  }

  /**
   * Kado's PR conflicts with its base branch: queue a run that merges the
   * base in and resolves it, once per base commit, unless people asked Kado
   * to stay out.
   */
  public async onConflict(
    repository: string,
    number: number,
    _installationId: number,
    baseRef: string,
    baseSha: string,
  ): Promise<boolean> {
    const record = await this.coordinator.getPullRequest(repository, number);
    if (!record || record.done) return false;
    const id = `conflict:${baseSha}`;
    let queued = false;
    await this.change(repository, number, (f) => {
      queued =
        !f.paused &&
        !f.conflictsTried?.includes(baseSha) &&
        ![...f.pending, ...(f.inFlight ?? [])].some((x) => x.id === id);
      if (!queued) return undefined;
      return {
        ...f,
        pending: [
          ...f.pending,
          {
            id,
            kind: "conflict",
            author: this.app.accountLogin,
            path: baseRef,
            body: `This PR conflicts with \`${baseRef}\`, now at ${baseSha}. Merge it in: \`git merge ${baseSha}\` (run \`git fetch origin ${baseRef}\` first if that commit isn't here). Resolve every conflict keeping what both sides meant, commit the merge, and run the checks.`,
            at: new Date(this.now()).toISOString(),
          },
        ],
        conflictsTried: [...(f.conflictsTried ?? []), baseSha].slice(-10),
        dueAt: new Date(this.now()).toISOString(),
      };
    });
    if (!queued) return false;
    this.log({
      msg: "kado.conflict_queued",
      repository,
      number,
      base: baseRef,
      sha: baseSha,
    });
    return true;
  }

  /**
   * The Lead read the PR and found problems: they go to the worker as
   * feedback, once per head commit, and answer at once. A PR people asked
   * Kado to stay out of gets nothing.
   */
  public async onLeadFindings(
    repository: string,
    number: number,
    sha: string,
    findings: ReadonlyArray<string>,
  ): Promise<"queued" | "paused" | "duplicate"> {
    const record = await this.coordinator.getPullRequest(repository, number);
    if (!record || record.done) return "paused";
    const id = `lead:${sha}`;
    let outcome = "paused" as "queued" | "paused" | "duplicate";
    await this.change(repository, number, (f) => {
      if (f.paused) {
        outcome = "paused";
        return undefined;
      }
      if ([...f.pending, ...(f.inFlight ?? [])].some((x) => x.id === id)) {
        outcome = "duplicate";
        return undefined;
      }
      outcome = "queued";
      return {
        ...f,
        pending: [
          ...f.pending,
          {
            id,
            kind: "lead",
            author: this.app.accountLogin,
            body: findings.map((x, i) => `${i + 1}. ${x}`).join("\n"),
            at: new Date(this.now()).toISOString(),
          },
        ],
        dueAt: new Date(this.now()).toISOString(),
      };
    });
    if (outcome === "queued") {
      this.log({ msg: "kado.lead_findings_queued", repository, number, sha });
    }
    return outcome;
  }

  /**
   * A Sr Engineer takes over a Jr Engineer's PR: the reason and what the
   * Reviewer found become feedback, answered at once by a run only a Sr
   * Engineer takes, on the PR's own branch. Once per PR.
   */
  public async seniorTakeover(
    repository: string,
    number: number,
    reason: string,
    details?: string,
  ): Promise<boolean> {
    const id = `takeover:${repository}#${number}`;
    let queued = false;
    await this.change(repository, number, (f) => {
      queued = ![...f.pending, ...(f.inFlight ?? [])].some((x) => x.id === id);
      if (!queued) return undefined;
      return {
        ...f,
        paused: false,
        pending: [
          ...f.pending,
          {
            id,
            kind: "review",
            author: this.app.accountLogin,
            body: [
              `A Jr Engineer opened this PR, and ${reason}. You're the Sr Engineer taking it over on this branch: fix what's wrong, keep what's right, and run the checks.`,
              ...(details?.trim() ? ["", details.trim()] : []),
            ].join("\n"),
            at: new Date(this.now()).toISOString(),
          },
        ],
        dueAt: new Date(this.now()).toISOString(),
      };
    });
    if (queued) {
      this.log({
        msg: "kado.senior_takeover_queued",
        repository,
        number,
        reason,
      });
    }
    return queued;
  }

  /**
   * Start runs for PRs whose feedback has settled. Run by the scheduled
   * backstop. Returns how many started.
   */
  public async startDue(): Promise<number> {
    let started = 0;
    const now = new Date(this.now()).toISOString();
    for (const record of await this.coordinator.listPullRequests()) {
      const f = record.followUp;
      if (!f || f.paused || f.pending.length === 0) continue;
      if (f.assignmentId && !(await this.released(record, f.assignmentId))) {
        continue;
      }
      if ((f.dueAt ?? "") > now) continue;
      // A run fixing failed checks goes first; feedback waits for it.
      if (fixRunning(record.fix)) continue;
      if (await this.start(record)) started++;
    }
    return started;
  }

  /**
   * A follow-up whose run ended long ago but still holds the PR: its finish
   * was lost (a write raced it, or delivery gave up). Let the PR go so the
   * feedback queued behind it runs, instead of waiting forever.
   */
  private async released(
    record: PullRequestRecord,
    assignmentId: string,
  ): Promise<boolean> {
    if (assignmentId.startsWith(CLAIM_PREFIX)) {
      // A claim whose run never got recorded: its starter died. Wait out
      // the time a start takes, then hand the feedback back to the queue.
      const f = record.followUp!;
      if (this.now() - Date.parse(f.dueAt ?? "") < STALE_RUN_MS) return false;
      await this.change(record.repository, record.number, (c) =>
        c.assignmentId === assignmentId
          ? {
              ...c,
              pending: [...(c.inFlight ?? []), ...c.pending],
              inFlight: undefined,
              assignmentId: undefined,
              ...giveBack(c),
            }
          : undefined,
      );
      return true;
    }
    // A run that stopped to ask (a question, or the guard refused it) still
    // holds the PR: its saved work and the feedback it was given carry on
    // when someone answers. Letting go would start feedback queued since
    // (an automated reviewer's, say) on its own, without either. The task
    // says which run waits; the PR's own flag can be left from an earlier one.
    const task = await this.coordinator.getTask(record.taskId);
    if (task?.waiting?.assignmentId === assignmentId) {
      // Unless an answer already resumed it and stopped partway: finish
      // that, which moves the PR onto the resumed run. Either way the PR
      // stays held this pass.
      await this.coordinator.settlePartialResume(record.taskId);
      return false;
    }
    const run = await this.coordinator.getAssignment(assignmentId);
    if (run && !isTerminal(run.state)) return false;
    if (run && this.now() - Date.parse(run.updatedAt) < STALE_RUN_MS) {
      return false;
    }
    await this.change(record.repository, record.number, (f) =>
      f.assignmentId === assignmentId
        ? {
            ...f,
            inFlight: undefined,
            assignmentId: undefined,
            handled: assignmentId,
          }
        : undefined,
    );
    this.log({
      msg: "kado.follow_up_released",
      repository: record.repository,
      number: record.number,
      assignmentId,
      state: run?.state ?? "missing",
    });
    return true;
  }

  private async start(record: PullRequestRecord): Promise<boolean> {
    const followUp = record.followUp!;
    const installationId =
      record.installationId ??
      (await this.app.installationFor(record.repository.split("/")[0]));
    const repo = record.repository.split("/")[1];
    if (
      followUp.runs >= MAX_FOLLOW_UPS &&
      !baseSyncOnly(followUp.pending, followUp.syncRuns)
    ) {
      // The feedback stays queued: it runs when a person mentions Kado.
      if (await this.readyIfApproved(installationId, record)) {
        await this.change(record.repository, record.number, (f) => ({
          ...f,
          paused: true,
          overLimit: true,
        }));
        return false;
      }
      await this.change(record.repository, record.number, (f) => ({
        ...f,
        paused: true,
        overLimit: true,
      }));
      await this.comment(
        installationId,
        record.repository,
        record.number,
        `${mentionsOf(followUp.pending)}I've followed up on this PR ${followUp.runs} times, without anyone mentioning me, so I'll hand it back to you here. Your feedback is kept: mention me and I'll pick it up.`,
      );
      return false;
    }
    const task = await this.coordinator.getTask(record.taskId);
    const first = task
      ? await this.coordinator.getAssignment(task.assignmentIds[0])
      : undefined;
    if (!task || !first) return false;
    const pr = FollowUpPullSchema.parse(
      await this.app.request<unknown>(
        installationId,
        "GET",
        `/repos/${record.repository}/pulls/${record.number}`,
        undefined,
        repo,
      ),
    );
    if (pr.state !== "open") return false;
    // A role label on the PR picks the role its follow-ups run in.
    const [owner] = record.repository.split("/");
    const labelled = roleFromLabels(
      (pr.labels ?? []).map((l) => l.name),
      await this.coordinator.labelPrefix(owner),
    );
    const role = labelled
      ? await this.coordinator.roleFor(owner, labelled)
      : undefined;
    // Work from the base as it is now. A clean merge happens on GitHub and
    // the run starts on the new head next time; a conflict joins the
    // feedback, so this run resolves it too.
    const sync = await syncWithBase(
      this.app,
      installationId,
      record.repository,
      {
        number: record.number,
        baseRef: pr.base.ref,
        headSha: pr.head.sha,
      },
    );
    if (sync.state === "updating") return false;
    if (
      sync.state === "conflicts" &&
      (await this.onConflict(
        record.repository,
        record.number,
        installationId,
        pr.base.ref,
        sync.baseSha,
      ))
    ) {
      return false;
    }
    // Claim the PR before starting anything: the write only lands if no one
    // else claimed it first, so a second pass or the ingress path can't start
    // another run. Everything pending goes into this one run.
    const claim = `${CLAIM_PREFIX}${newId("clm")}`;
    let feedback: Array<Feedback> = [];
    let run = 0;
    await this.change(record.repository, record.number, (f) => {
      feedback = [];
      if (f.assignmentId || f.paused || f.pending.length === 0) {
        return undefined;
      }
      feedback = [...new Map(f.pending.map((p) => [p.id, p])).values()];
      const skipsCap = baseSyncOnly(feedback, f.syncRuns);
      // A base-only round past the bound counts, but only a real round
      // resets the bound, so it can't skip again.
      const baseOnly = feedback.every((p) => p.kind === "conflict");
      run = f.runs + (skipsCap ? 0 : 1);
      return {
        ...f,
        pending: [],
        inFlight: feedback,
        runs: run,
        syncRuns: skipsCap
          ? (f.syncRuns ?? 0) + 1
          : baseOnly
            ? (f.syncRuns ?? 0)
            : 0,
        skippedCap: skipsCap,
        assignmentId: claim,
        dueAt: new Date(this.now()).toISOString(),
      };
    });
    if (feedback.length === 0) return false;
    try {
      return await this.begin(
        record,
        installationId,
        pr,
        role,
        first,
        feedback,
        run,
        claim,
      );
    } catch (error) {
      await this.unclaim(record, claim, feedback);
      throw error;
    }
  }

  /**
   * A draft PR that is approved with green checks goes out of draft instead
   * of being handed back. Returns whether it did.
   */
  private async readyIfApproved(
    installationId: number,
    record: PullRequestRecord,
  ): Promise<boolean> {
    const repo = record.repository.split("/")[1];
    const get = (path: string) =>
      this.app.request<unknown>(
        installationId,
        "GET",
        `/repos/${record.repository}${path}`,
        undefined,
        repo,
      );
    const reviewPages = () =>
      this.fetchPaginated(
        get,
        `/pulls/${record.number}/reviews`,
        z.array(ReadyGateReviewSchema),
      );
    try {
      const pr = ReadyGatePullSchema.parse(
        await get(`/pulls/${record.number}`),
      );
      if (!isReadyCandidate(pr)) return false;
      const latest = this.latestReviewVerdicts(
        await reviewPages(),
        pr.head.sha,
      );
      if (!(await this.hasWriteApproval(get, latest))) return false;
      const green = await this.areChecksGreen(get, pr.head.sha);
      if (!green) return false;
      const stillValid = await this.confirmReadyPrecondition(
        get,
        record.number,
        pr.head.sha,
        reviewPages,
      );
      if (!stillValid) return false;
      await this.app.graphql(installationId, READY, { id: pr.node_id });
      await this.comment(
        installationId,
        record.repository,
        record.number,
        `I've followed up on this PR ${record.followUp!.runs} times, and it's approved with green checks, so I've marked it ready for review. Your feedback is kept: mention me and I'll pick it up.`,
      );
      return true;
    } catch (error) {
      if (isPermissionError(error) || error instanceof z.ZodError) throw error;
      return false;
    }
  }

  private async fetchPaginated<T>(
    get: (path: string) => Promise<unknown>,
    path: string,
    schema: z.ZodType<Array<T>>,
  ): Promise<Array<T>> {
    const all: Array<T> = [];
    for (let page = 1; ; page++) {
      const items = schema.parse(
        await get(`${path}?per_page=100&page=${page}`),
      );
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  private latestReviewVerdicts(
    reviews: ReadonlyArray<ReadyGateReview>,
    headSha: string,
  ): Map<string, { state: string; writer: boolean }> {
    const latest = new Map<string, { state: string; writer: boolean }>();
    for (const r of reviews) {
      if (!r.user || r.state === "PENDING" || r.state === "COMMENTED") {
        continue;
      }
      const state =
        r.state === "APPROVED" && r.commit_id !== headSha
          ? "DISMISSED"
          : r.state;
      const writer =
        WRITERS.includes(r.author_association ?? "") &&
        !isKado(this.app, r.user.login);
      latest.set(r.user.login, { state, writer });
    }
    return latest;
  }

  private async hasWriteApproval(
    get: (path: string) => Promise<unknown>,
    latest: ReadonlyMap<string, { state: string; writer: boolean }>,
  ): Promise<boolean> {
    if ([...latest.values()].some((v) => v.state === "CHANGES_REQUESTED")) {
      return false;
    }
    for (const [login, v] of latest) {
      if (v.state !== "APPROVED" || !v.writer) continue;
      const { permission } = CollaboratorPermissionSchema.parse(
        await get(`/collaborators/${login}/permission`),
      );
      if (["write", "maintain", "admin"].includes(permission ?? "")) {
        return true;
      }
    }
    return false;
  }

  private async areChecksGreen(
    get: (path: string) => Promise<unknown>,
    headSha: string,
  ): Promise<boolean> {
    const runs: Array<z.infer<typeof CheckRunEntrySchema>> = [];
    for (let page = 1; ; page++) {
      const parsed = CheckRunsPageSchema.parse(
        await get(`/commits/${headSha}/check-runs?per_page=100&page=${page}`),
      );
      runs.push(...parsed.check_runs);
      if (parsed.check_runs.length < 100) break;
    }
    const status = CombinedStatusSchema.parse(
      await get(`/commits/${headSha}/status`),
    );
    return (
      runs.length > 0 &&
      runs.every(
        (c) =>
          c.status === "completed" &&
          ["success", "neutral", "skipped"].includes(c.conclusion ?? ""),
      ) &&
      (!status.total_count || status.state === "success")
    );
  }

  private async confirmReadyPrecondition(
    get: (path: string) => Promise<unknown>,
    number: number,
    expectedHeadSha: string,
    reviewPages: () => Promise<Array<ReadyGateReview>>,
  ): Promise<boolean> {
    const live = ReadyGatePullSchema.parse(await get(`/pulls/${number}`));
    if (!isReadyCandidate(live) || live.head.sha !== expectedHeadSha) {
      return false;
    }
    const verdicts = this.latestReviewVerdicts(
      await reviewPages(),
      expectedHeadSha,
    );
    return this.hasWriteApproval(get, verdicts);
  }

  /** Give a claimed PR's feedback back to the queue, so the next pass retries it. */
  private async unclaim(
    record: PullRequestRecord,
    claim: string,
    feedback: ReadonlyArray<Feedback>,
  ) {
    await this.change(record.repository, record.number, (f) => {
      if (f.assignmentId !== claim) return undefined;
      const queued = new Set(f.pending.map((p) => p.id));
      return {
        ...f,
        pending: [...feedback.filter((x) => !queued.has(x.id)), ...f.pending],
        inFlight: undefined,
        assignmentId: undefined,
        // A round that never started gives back what its claim took: a sync
        // slot for a base-only round, a followup count otherwise.
        ...giveBack(f),
      };
    });
  }

  private async begin(
    record: PullRequestRecord,
    installationId: number,
    pr: {
      head: { ref: string; sha: string };
      body?: string | null;
      base: { ref: string };
    },
    role: Awaited<ReturnType<Coordinator["roleFor"]>>,
    first: AssignmentRecord,
    feedback: Array<Feedback>,
    run: number,
    claim: string,
  ): Promise<boolean> {
    const mergeBase = feedback
      .find((f) => f.kind === "conflict")
      ?.id.slice("conflict:".length);
    const { assignmentId } = await this.coordinator.addAssignment(
      record.taskId,
      {
        source: {
          ...first.source,
          deliveryId: `followup:${record.repository}#${record.number}@${feedback.at(-1)!.id}`,
          // The PR's own repository, which may be one of the workspace's.
          context: contextForPull(
            first.source,
            record.repository,
            installationId,
            {
              pullNumber: record.number,
              headRef: pr.head.ref,
              headSha: pr.head.sha,
              followUp: 1,
              // A conflict to resolve: the base commit to merge in.
              ...(mergeBase ? { mergeBase } : {}),
            },
          ),
        },
        title: first.title,
        instructions: followUpInstructions({
          original: first.instructions,
          repository: record.repository,
          number: record.number,
          sha: pr.head.sha,
          feedback,
          description: pr.body,
          conversation: await fetchConversation(
            this.app,
            installationId,
            record.repository,
            record.number,
          ),
          commits: await fetchBranchLog(
            this.app,
            installationId,
            record.repository,
            pr.base.ref,
            pr.head.sha,
          ),
          base: pr.base.ref,
        }),
        baseRef: pr.head.sha,
        repository: record.repository,
        workspace: [],
        // A Sr Engineer took this PR over: only Sr Engineers work on it now.
        ...(record.junior?.takenOver
          ? { seniorOnly: true, takeover: record.junior.takenOver.reason }
          : role?.machine
            ? { role }
            : {}),
        // Screenshots in the feedback, such as what still looks wrong.
        attachments: await this.coordinator.keepImages(
          await issueImages(
            this.app,
            installationId,
            record.repository,
            record.number,
          ),
          (entry) => this.log(entry),
        ),
      },
    );
    await this.change(record.repository, record.number, (f) =>
      f.assignmentId === claim ? { ...f, assignmentId } : undefined,
    );
    this.log({
      msg: "kado.follow_up_started",
      repository: record.repository,
      number: record.number,
      run,
      assignmentId,
    });
    return true;
  }

  /**
   * A follow-up run finished: push its changes onto the PR and reply with
   * its message. `push` returns the new head, or undefined when the branch
   * moved meanwhile. Returns the line for the task's status, or undefined
   * when there's nothing to do.
   */
  public async finish(
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    /** The pushed head, and whether it merged the base in, if it pushed. */
    push: () => Promise<string | { sha: string; merged: boolean } | undefined>,
  ): Promise<string | undefined> {
    const c = assignment.source.context ?? {};
    const repository = `${String(c.owner)}/${String(c.repo)}`;
    const number = Number(c.pullNumber);
    const record = await this.coordinator.getPullRequest(repository, number);
    const followUp = record?.followUp;
    if (
      !record ||
      !followUp ||
      followUp.assignmentId !== assignment.assignmentId ||
      followUp.handled === assignment.assignmentId
    ) {
      return undefined;
    }
    const installationId = Number(c.installationId);
    const inFlight = followUp.inFlight ?? [];
    const who = mentionsOf(inFlight);
    let line: string;
    let reply: string;
    let pushedSha: string | undefined;
    let merged = false;
    // The reply is the run's message, without the lines meant for Kado.
    const { points, summary: answered } = pointsOf(
      spoken(attempt?.result?.summary ?? ""),
    );
    const summary = answered.replace(/^\s*\**PR title:?\**.*$/gim, "").trim();
    if (assignment.state === "succeeded") {
      let pushed: string | undefined;
      if (attempt?.changesRef) {
        const result = await push();
        pushed = typeof result === "string" ? result : result?.sha;
        merged = typeof result === "object" && result.merged;
        if (!pushed) {
          line = `PR #${number} changed while I worked on the feedback, so I left my changes out.`;
          reply = `${who}The branch moved while I was working on your feedback, so I left my changes out. Mention me if you still want them.`;
        } else {
          pushedSha = pushed;
          line = `Pushed ${pushed.slice(0, 7)} to PR #${number} for the feedback.`;
          reply = `${summary || "Done."}\n\nPushed ${pushed.slice(0, 7)}.`;
        }
      } else {
        line = `Answered the feedback on PR #${number}.`;
        reply =
          summary ||
          `${who}I looked at your feedback and didn't change anything.`;
      }
    } else if (assignment.state === "canceled") {
      line = `The follow-up on PR #${number} was canceled.`;
      reply = "";
    } else {
      line = `My follow-up on PR #${number} didn't finish.`;
      reply = `${who}I couldn't finish working on your feedback: ${assignment.reason ?? "the run failed"}. Mention me to try again.`;
    }
    // Only this run's fields: feedback queued while it ran stays pending.
    await this.change(repository, number, (f) =>
      f.assignmentId === assignment.assignmentId
        ? {
            ...f,
            inFlight: undefined,
            assignmentId: undefined,
            handled: assignment.assignmentId,
          }
        : undefined,
    );
    // Each line comment gets its answer in its own thread; threads are only
    // resolved when a commit was actually pushed to the PR.
    const threaded = new Set<string>();
    // Changes made but not pushed (the branch moved): nothing is fixed on
    // the PR, so the threads stay as they are and the PR comment says why.
    const leftOut = Boolean(attempt?.changesRef) && !pushedSha;
    if (assignment.state === "succeeded" && !leftOut) {
      for (const [index, feedback] of inFlight.entries()) {
        const point = points.get(index + 1);
        if (!point || feedback.kind !== "review_comment") continue;
        const resolved = point.fixed && Boolean(pushedSha);
        const replyBody = resolved
          ? `Fixed${point.text ? `: ${point.text}` : "."} (${pushedSha!.slice(0, 7)})`
          : point.fixed
            ? `Not resolved (no commit was pushed)${point.text ? `: ${point.text}` : "."}`
            : `Not changed${point.text ? `: ${point.text}` : "."}`;
        await this.answerThread(
          installationId,
          repository,
          number,
          feedback,
          replyBody,
          resolved,
        );
        threaded.add(feedback.id);
      }
    }
    // The PR comment carries the rest; an automated reviewer answered in
    // its threads needs nothing more.
    const unanswered = inFlight.some(
      (f) => !threaded.has(f.id) && f.kind !== "conflict",
    );
    const conflictOnly =
      inFlight.length > 0 && inFlight.every((f) => f.kind === "conflict");
    if (reply && conflictOnly && pushedSha) {
      // Only a real merge of the base clears the conflict on GitHub.
      reply = merged
        ? `Merged the base branch in to resolve the conflicts (${pushedSha.slice(0, 7)}).`
        : `I couldn't merge the base branch in, so this PR still conflicts with it; it needs a person to resolve. What I pushed (${pushedSha.slice(0, 7)}): ${summary || "my changes"}`;
    } else if (
      reply &&
      conflictOnly &&
      assignment.state === "succeeded" &&
      !leftOut &&
      !pushedSha
    ) {
      // A failed run keeps its own reply: the error and how to retry.
      reply = `I couldn't merge the base branch in, so this PR still conflicts with it; it needs a person to resolve.${summary ? ` ${summary}` : ""}`;
    }
    if (reply && (unanswered || conflictOnly || !threaded.size)) {
      await this.comment(installationId, repository, number, reply);
    }
    return line;
  }

  /** Reply in a line comment's thread, and resolve the thread if it's done. */
  private async answerThread(
    installationId: number,
    repository: string,
    number: number,
    feedback: Feedback,
    body: string,
    resolve: boolean,
  ) {
    const id = Number(feedback.id.split(":")[1]);
    const repo = repository.split("/")[1];
    try {
      await this.app.request(
        installationId,
        "POST",
        `/repos/${repository}/pulls/${number}/comments/${id}/replies`,
        { body },
        repo,
      );
      if (!resolve) return;
      const [owner, name] = repository.split("/");
      const data = ReviewThreadsSchema.parse(
        await this.app.graphql<unknown>(installationId, THREADS, {
          owner,
          name,
          number,
        }),
      );
      const thread = data.repository?.pullRequest?.reviewThreads.nodes.find(
        (t) => t.comments.nodes.some((c) => c.databaseId === id),
      );
      if (thread && !thread.isResolved) {
        await this.app.graphql(installationId, RESOLVE, { id: thread.id });
      }
    } catch (error) {
      if (isPermissionError(error) || error instanceof z.ZodError) throw error;
      // A thread that can't be answered still has the PR comment.
      this.log({
        msg: "kado.thread_reply_failed",
        repository,
        number,
        comment: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A run on the PR (a follow-up, or a fix on a workspace repository's PR)
   * stopped to ask there; the next reply on the PR is the answer.
   */
  public async waitFor(
    context: { owner: string; repo: string; pullNumber?: number },
    _assignmentId: string,
  ) {
    const repository = `${context.owner}/${context.repo}`;
    const number = Number(context.pullNumber);
    await this.change(repository, number, (f) => ({ ...f, waiting: true }));
  }

  /** Change the follow-up record from its latest value; see changeFollowUp. */
  private change(
    repository: string,
    number: number,
    next: (current: FollowUpRecord) => FollowUpRecord | undefined,
  ) {
    return this.coordinator.changeFollowUp(repository, number, (current) =>
      next(current ?? { pending: [], runs: 0 }),
    );
  }

  private async comment(
    installationId: number,
    repository: string,
    number: number,
    body: string,
  ) {
    await this.app.request(
      installationId,
      "POST",
      `/repos/${repository}/issues/${number}/comments`,
      { body },
      repository.split("/")[1],
    );
  }
}

/** "@a @b " for the people who left feedback. */
const THREADS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
      }
    }
  }
}`;

const RESOLVE = `mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { id } }
}`;

const isReadyCandidate = (pr: z.infer<typeof ReadyGatePullSchema>): boolean =>
  pr.state === "open" &&
  Boolean(pr.draft) &&
  Boolean(pr.node_id) &&
  pr.mergeable !== false &&
  pr.mergeable_state !== "dirty";

const mentionsOf = (feedback: ReadonlyArray<Feedback>) =>
  [
    ...new Set(
      feedback
        .filter((f) => !f.bot && f.kind !== "conflict" && f.kind !== "lead")
        .map((f) => f.author),
    ),
  ]
    .map((a) => `@${a} `)
    .join("");
