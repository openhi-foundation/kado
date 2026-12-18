import { cardFor, testingCard } from "@kado/protocol";
import { z } from "zod";
import {
  sourceConfig,
  type Coordinator,
  type JuniorPullRecord,
  type PullRequestRecord,
} from "../coordinator";
import { unlessUnsupported, type OrgMemoryProvider } from "../memory-provider";
import type { TaskReplies } from "../replies";
import { isPermissionError, type GitHubApp } from "./app";
import { failureFromBase, hasMergeQueue, syncWithBase } from "./base-sync";
import type { GitHubBoards } from "./boards";
import { fixRunning, GitHubCheckFixes, type FailedCheck } from "./fixes";
import { GitHubFollowUps } from "./followups";
import type { GitHubLead } from "./lead";
import { MAX_LEAD_ROUNDS } from "../lead";
import { isKado, memberCheck } from "./members";
import { previewTask, previewUrl, wantsPreview } from "./preview";
import type { QaStarter } from "./qa";
import { requestReviewers } from "./reviewers";
import { reviewTask } from "./reviews";
import {
  evaluate,
  outcomeOf,
  phaseLine,
  shouldBeReady,
  type Outcome,
  type Phase,
} from "./validation";

const StatusContextNodeSchema = z.looseObject({
  __typename: z.string().min(1),
  name: z.string().optional(),
  status: z.string().optional(),
  conclusion: z.string().nullish(),
  startedAt: z.string().nullish(),
  databaseId: z.number().nullish(),
  detailsUrl: z.string().nullish(),
  checkSuite: z
    .looseObject({
      workflowRun: z
        .looseObject({ databaseId: z.number().optional() })
        .nullish(),
    })
    .nullish(),
  context: z.string().optional(),
  state: z.string().optional(),
  createdAt: z.string().nullish(),
  targetUrl: z.string().nullish(),
});

const PullStateNodeSchema = z.looseObject({
  id: z.string().min(1),
  isDraft: z.boolean(),
  state: z.string().min(1),
  mergedAt: z.string().nullish(),
  headRefName: z.string().optional(),
  headRefOid: z.string().min(1),
  baseRefName: z.string().optional(),
  baseRef: z
    .looseObject({
      target: z.looseObject({ oid: z.string().optional() }).nullish(),
    })
    .nullish(),
  mergeable: z.string().optional(),
  reviewDecision: z.string().nullish(),
  commits: z.looseObject({
    nodes: z.array(
      z.looseObject({
        commit: z.looseObject({
          oid: z.string().min(1),
          statusCheckRollup: z
            .looseObject({
              contexts: z.looseObject({
                nodes: z.array(StatusContextNodeSchema),
              }),
            })
            .nullish(),
        }),
      }),
    ),
  }),
});

const PullStateResponseSchema = z.looseObject({
  repository: z
    .looseObject({
      pullRequest: PullStateNodeSchema.nullish(),
    })
    .nullish(),
});

const CommitPullsSchema = z.array(
  z.looseObject({ number: z.int().positive() }),
);

const RestPullStateSchema = z.looseObject({
  state: z.string().min(1),
});

const RestPullBodySchema = z.looseObject({
  body: z.string().nullish(),
});

const IssueCommentSchema = z.looseObject({
  body: z.string().optional(),
});

type PullStateNode = z.infer<typeof PullStateNodeSchema>;

type LivePullCheck =
  | { readonly status: "ok"; readonly pr: PullStateNode }
  | { readonly status: "head_moved" }
  | { readonly status: "blocked" }
  | {
      readonly status: "closed";
      readonly merged: boolean;
      readonly mergedAt?: string;
    };

export interface ReconcileOptions {
  /**
   * A person asked for this reconcile, rather than a check event or a
   * sweep. A failed automatic ready-for-review attempt on this head is
   * retried once more.
   */
  readonly manual?: boolean;
}

interface LeadGateOutcome {
  readonly hold: boolean;
  readonly line?: string;
  readonly stale?: boolean;
  readonly closed?: boolean;
  readonly merged?: boolean;
  readonly mergedAt?: string;
}

const MARKER = "<!-- kado:status -->";

/**
 * Whether a Jr Engineer's PR still waits on the Reviewer: no review passed
 * yet, and no Sr Engineer took it over.
 */
export const juniorGated = (junior: JuniorPullRecord | undefined): boolean =>
  Boolean(junior && !junior.takenOver && junior.review?.state !== "passed");

/** The parts of check, status and pull request events Kado reads. */
export interface ChecksEvent {
  readonly action?: string;
  readonly installation?: { id: number };
  readonly repository?: {
    name: string;
    full_name: string;
    owner: { login: string };
  };
  readonly check_suite?: { pull_requests?: Array<{ number: number }> };
  readonly check_run?: { pull_requests?: Array<{ number: number }> };
  readonly pull_request?: {
    number: number;
    html_url?: string;
    merged?: boolean;
    merged_by?: { login: string; type?: string } | null;
  };
  /** `pull_request_review` events: who reviewed, and what they said. */
  readonly review?: {
    id?: number;
    body?: string | null;
    state?: string;
    html_url?: string;
    submitted_at?: string;
    user?: { login: string; type?: string } | null;
  };
  /** `pull_request_review_comment` events: a comment on a line. */
  readonly comment?: {
    id: number;
    body: string;
    path?: string;
    line?: number | null;
    html_url?: string;
    created_at?: string;
    user?: { login: string; type?: string } | null;
  };
  readonly sender?: { login: string; type?: string };
  /** `status` events: the commit and the state of one context. */
  readonly sha?: string;
  readonly state?: string;
}

const PR_STATE = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      isDraft
      state
      mergedAt
      headRefName
      headRefOid
      baseRefName
      baseRef { target { oid } }
      mergeable
      reviewDecision
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion startedAt databaseId detailsUrl
                    checkSuite { workflowRun { databaseId } }
                  }
                  ... on StatusContext { context state createdAt targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

export interface ReadyForReviewOutcome {
  /** A re-read of the PR showed `isDraft: false`. */
  readonly ready: boolean;
  /** Why the PR isn't ready, for the log and the status comment. */
  readonly error?: string;
  /** How many times the mutation was sent. */
  readonly attempts: number;
}

/**
 * Mark a PR ready for review and prove it with a re-read.
 *
 * A successful mutation response is not proof: GitHub can accept
 * markPullRequestReadyForReview without changing `isDraft`. So the PR is
 * read again after the mutation. If the re-read still says draft, fails, or
 * the mutation threw, the mutation is sent once more. "Ready" is reported
 * only when a re-read shows `isDraft: false`. A mutation error is logged
 * and returned rather than swallowed, so the status comment can say what
 * GitHub actually reports.
 */
export const ensureReadyForReview = async (args: {
  readonly markReady: () => Promise<unknown>;
  /** GitHub's current isDraft; undefined when it couldn't be read. */
  readonly readIsDraft: () => Promise<boolean | undefined>;
  readonly log?: (entry: Record<string, unknown>) => void;
}): Promise<ReadyForReviewOutcome> => {
  const messageOf = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  const attempt = async (): Promise<string | undefined> => {
    try {
      await args.markReady();
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  };
  const read = async (): Promise<{ draft?: boolean; error?: string }> => {
    try {
      return { draft: await args.readIsDraft() };
    } catch (error) {
      return { error: messageOf(error) };
    }
  };
  const log = (error: string, retried: boolean) =>
    args.log?.({ msg: "kado.pull_ready_failed", error, retried });
  const fail = (
    error: string,
    attempts: number,
    retried: boolean,
  ): ReadyForReviewOutcome => {
    log(error, retried);
    return { ready: false, error, attempts };
  };

  const firstError = await attempt();
  const firstRead = await read();
  // GitHub's answer wins over a mutation error: the error stays in the log.
  if (firstRead.draft === false) {
    if (firstError) log(firstError, false);
    return { ready: true, attempts: 1 };
  }

  // The first call may have thrown, its re-read may have failed, or GitHub
  // may still say draft. None of those is proof, so try once more before
  // reporting failure.
  const retryError = await attempt();
  const secondRead = await read();
  if (secondRead.draft === false) {
    const error = firstError ?? retryError;
    if (error) log(error, true);
    return { ready: true, attempts: 2 };
  }

  const mutationError = firstError ?? retryError;
  const readError = firstRead.error ?? secondRead.error;
  if (mutationError) {
    const retry =
      retryError && retryError !== firstError
        ? ` The retry failed too: ${retryError}`
        : "";
    const reRead = secondRead.error
      ? ` I also couldn't re-read the PR from GitHub: ${secondRead.error}`
      : "";
    return fail(
      `The ready-for-review call failed: ${mutationError}.${retry}${reRead}`,
      2,
      true,
    );
  }
  if (readError) {
    return fail(`I couldn't re-read the PR from GitHub: ${readError}`, 2, true);
  }
  return fail(
    "markPullRequestReadyForReview did not make it ready for review after two attempts.",
    2,
    true,
  );
};

interface Context {
  __typename: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  databaseId?: number | null;
  detailsUrl?: string | null;
  checkSuite?: { workflowRun?: { databaseId?: number } | null } | null;
  context?: string;
  state?: string;
  createdAt?: string | null;
  targetUrl?: string | null;
}

/**
 * Each check's latest result on the head commit. A check that ran more than
 * once (re-run, or again after leaving draft) counts by its newest run.
 */
export const resultsOf = (
  contexts: ReadonlyArray<Context>,
): Map<string, Outcome> => {
  const latest = new Map<string, { at: string; outcome: Outcome }>();
  for (const c of contexts) {
    const name = c.__typename === "CheckRun" ? c.name : c.context;
    if (!name) continue;
    const at = (c.__typename === "CheckRun" ? c.startedAt : c.createdAt) ?? "";
    const outcome =
      c.__typename === "CheckRun"
        ? c.status === "COMPLETED"
          ? outcomeOf(c.conclusion)
          : "pending"
        : outcomeOf(c.state);
    const seen = latest.get(name);
    if (!seen || at >= seen.at) latest.set(name, { at, outcome });
  }
  return new Map([...latest].map(([name, v]) => [name, v.outcome]));
};

/** How long after a commit's newest check started to keep waiting on the rest. */
const MAX_WAIT_MS = 90 * 60 * 1000;

/**
 * Required checks whose newest run on the commit hasn't finished: queued,
 * running, or a status still pending. A skipped or neutral run is finished,
 * and so is one `WAITING` on an approval, which no run of ours will move. A
 * queued run with no start time is the newest. Past `MAX_WAIT_MS` since the
 * newest check started, nothing is waited on, so a stuck job can't stall the
 * decision.
 */
export const unfinishedChecks = (
  contexts: ReadonlyArray<Context>,
  required: ReadonlyArray<string>,
  now: number = Date.now(),
): Array<string> => {
  const newest = new Map<string, { at: string; open: boolean }>();
  let latest = -Infinity;
  for (const c of contexts) {
    const check = c.__typename === "CheckRun";
    const name = check ? c.name : c.context;
    if (!name) continue;
    const started = (check ? c.startedAt : c.createdAt) ?? undefined;
    const time = started ? Date.parse(started) : NaN;
    if (!Number.isNaN(time)) latest = Math.max(latest, time);
    // A run with no start time is queued: newer than any that has one.
    const at = started ?? (check ? "\uffff" : "");
    const open = check
      ? c.status !== "COMPLETED" && c.status !== "WAITING"
      : ["PENDING", "EXPECTED"].includes((c.state ?? "").toUpperCase());
    const seen = newest.get(name);
    if (!seen || at >= seen.at) newest.set(name, { at, open });
  }
  if (now - latest > MAX_WAIT_MS) return [];
  return required.filter((name) => newest.get(name)?.open);
};

/**
 * The newest run of each failed check, with the Actions job and workflow run
 * behind it when there is one, so its log can be read and the run rerun.
 */
export const failedChecks = (
  contexts: ReadonlyArray<Context>,
  names: ReadonlyArray<string>,
): Array<FailedCheck> =>
  names.map((name) => {
    let newest: Context | undefined;
    for (const c of contexts) {
      if ((c.__typename === "CheckRun" ? c.name : c.context) !== name) continue;
      const at =
        (c.__typename === "CheckRun" ? c.startedAt : c.createdAt) ?? "";
      const seen =
        (newest?.__typename === "CheckRun"
          ? newest.startedAt
          : newest?.createdAt) ?? "";
      if (!newest || at >= seen) newest = c;
    }
    if (newest?.__typename !== "CheckRun") {
      return {
        name,
        ...(newest?.targetUrl ? { url: newest.targetUrl } : {}),
        ...(newest?.createdAt ? { startedAt: newest.createdAt } : {}),
      };
    }
    const runId = newest.checkSuite?.workflowRun?.databaseId;
    return {
      name,
      ...(runId && newest.databaseId
        ? { jobId: newest.databaseId, runId }
        : {}),
      ...(newest.detailsUrl ? { url: newest.detailsUrl } : {}),
      ...(newest.startedAt ? { startedAt: newest.startedAt } : {}),
    };
  });

/**
 * Kado's PRs open as drafts and are validated by the repository's own
 * required checks on the head commit. Every event works out where the PR
 * should be from GitHub's current state and brings the draft state, the
 * status comment and the card in line, so a step that failed last time is
 * repaired by the next one.
 */
export class GitHubPullRequests {
  private readonly fixes: GitHubCheckFixes;
  /** Runs answering people's feedback on Kado's PRs. */
  public readonly followUps: GitHubFollowUps;
  /** QA once Kado moves a merged card to Testing; absent, none starts. */
  private qa?: QaStarter;
  /** The Lead, when it runs: no PR goes to a person before it has read it. */
  private lead?: GitHubLead;

  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly boards?: GitHubBoards,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly memory?: OrgMemoryProvider,
    /** Replies for tasks asked for outside GitHub, such as in Slack. */
    private readonly replies?: TaskReplies,
  ) {
    this.fixes = new GitHubCheckFixes(
      app,
      coordinator,
      now,
      undefined,
      memory,
      replies,
    );
    this.followUps = new GitHubFollowUps(app, coordinator, () =>
      Date.parse(now()),
    );
  }

  /** Start QA when a merged card reaches its board's Testing column. */
  public withQa(qa: QaStarter | undefined): this {
    this.qa = qa;
    return this;
  }

  /** The Lead reads every PR before a person is asked; absent, people are asked as before. */
  public withLead(lead: GitHubLead | undefined): this {
    this.lead = lead;
    return this;
  }

  public async onEvent(event: string, body: ChecksEvent): Promise<void> {
    const { repository, installation } = body;
    if (!repository || !installation) return;
    await this.learn(event, body);
    if (
      event === "pull_request_review" ||
      event === "pull_request_review_comment"
    ) {
      await this.onFeedback(event, body);
      return;
    }
    let numbers: Array<number> = [];
    if (event === "check_suite" && body.action === "completed") {
      numbers = (body.check_suite?.pull_requests ?? []).map((p) => p.number);
    } else if (event === "check_run" && body.action === "completed") {
      numbers = (body.check_run?.pull_requests ?? []).map((p) => p.number);
    } else if (
      event === "pull_request" &&
      body.pull_request &&
      ["synchronize", "ready_for_review", "closed", "reopened"].includes(
        body.action ?? "",
      )
    ) {
      numbers = [body.pull_request.number];
    } else if (event === "status" && body.sha && body.state !== "pending") {
      const pulls = CommitPullsSchema.parse(
        await this.app.request<unknown>(
          installation.id,
          "GET",
          `/repos/${repository.full_name}/commits/${body.sha}/pulls`,
          undefined,
          repository.name,
        ),
      );
      numbers = pulls.map((p) => p.number);
    }
    for (const number of new Set(numbers)) {
      const record = await this.coordinator.getPullRequest(
        repository.full_name,
        number,
      );
      if (record && !record.done) {
        // A person marking the PR ready is a manual trigger: it may retry a
        // ready-for-review failure even after this head's automatic attempts.
        const manual =
          event === "pull_request" &&
          body.action === "ready_for_review" &&
          body.sender?.type !== "Bot";
        await this.reconcile(
          { installationId: installation.id, ...record },
          { manual },
        );
      }
    }
  }

  /** A review or a line comment on a PR: Kado's to answer if it's its PR. */
  private async onFeedback(event: string, body: ChecksEvent) {
    const { repository, installation, pull_request: pr } = body;
    if (!repository || !installation || !pr) return;
    if (event === "pull_request_review") {
      const review = body.review;
      if (body.action !== "submitted" || !review?.user || !review.id) return;
      if (isKado(this.app, review.user.login)) return;
      const bot = review.user.type === "Bot";
      // An approval or a bare "comment" review says nothing to act on; its
      // line comments arrive as their own events.
      if (!review.body?.trim() && review.state !== "changes_requested") return;
      // An approval is no feedback: it must not clear the Lead's reading or
      // queue a follow-up.
      if (review.state?.toLowerCase() === "approved") return;
      // A review brings the Lead back: what it cleared is read again once
      // the worker has answered.
      await this.reopenForLead(repository.full_name, pr.number);
      await this.followUps.onFeedback(
        repository.full_name,
        pr.number,
        installation.id,
        {
          id: `review:${review.id}`,
          kind: "review",
          author: review.user.login,
          ...(bot ? { bot: true } : {}),
          body:
            review.body?.trim() ||
            "(Changes requested; see the line comments.)",
          state: review.state?.toUpperCase(),
          url: review.html_url,
          at: review.submitted_at ?? this.now(),
        },
      );
      return;
    }
    const comment = body.comment;
    if (body.action !== "created" || !comment?.user) return;
    if (isKado(this.app, comment.user.login)) return;
    // Automated reviewers' line comments are feedback too, weighed as such.
    const bot = comment.user.type === "Bot";
    await this.followUps.onFeedback(
      repository.full_name,
      pr.number,
      installation.id,
      {
        id: `review_comment:${comment.id}`,
        kind: "review_comment",
        author: comment.user.login,
        ...(bot ? { bot: true } : {}),
        body: comment.body,
        ...(comment.path ? { path: comment.path } : {}),
        ...(comment.line ? { line: comment.line } : {}),
        url: comment.html_url,
        at: comment.created_at ?? this.now(),
      },
    );
  }

  /**
   * Who reviews and merges Kado's PRs, and who pushes to one Kado asked
   * for help on. Members only, never Kado itself, once per PR or issue.
   */
  private async learn(event: string, body: ChecksEvent) {
    const { repository, pull_request: pr } = body;
    if (!this.memory || !repository || !pr) return;
    let person: { login: string; type?: string } | null | undefined;
    let role: "reviewer" | "helper" = "reviewer";
    if (event === "pull_request_review" && body.action === "submitted") {
      person = body.review?.user;
    } else if (
      event === "pull_request" &&
      body.action === "closed" &&
      pr.merged
    ) {
      person = pr.merged_by;
    } else if (event === "pull_request" && body.action === "synchronize") {
      person = body.sender;
      role = "helper";
    }
    if (!person || person.type === "Bot" || isKado(this.app, person.login)) {
      return;
    }
    const record = await this.coordinator.getPullRequest(
      repository.full_name,
      pr.number,
    );
    if (!record) return;
    let ref = `${repository.full_name}#${pr.number}`;
    if (role === "helper") {
      if (record.fix?.state !== "help") return;
      const issue = (await this.coordinator.getTask(record.taskId))?.source
        .context?.issueNumber;
      // The same help request as a comment on its issue would count.
      if (issue) ref = `${repository.full_name}#${String(issue)}`;
    }
    const owner = repository.owner.login;
    if (!(await memberCheck(this.app)(owner, person.login))) return;
    await unlessUnsupported(
      () =>
        this.memory!.learn(owner, {
          kind: "person",
          role,
          repository: repository.name,
          subject: person.login,
          ref,
          ...(pr.html_url ? { link: pr.html_url } : {}),
        }),
      false,
    );
  }

  /**
   * The scheduled backstop: reconcile open PRs that haven't been brought in
   * line recently, in case an event was missed or a step failed.
   */
  public async reconcileStale(maxAgeMs = 10 * 60_000): Promise<number> {
    const cutoff = new Date(Date.parse(this.now()) - maxAgeMs).toISOString();
    let count = 0;
    const failed: Array<string> = [];
    for (const record of await this.coordinator.listPullRequests()) {
      if (record.applied && record.applied.at > cutoff) continue;
      if (!record.installationId) continue;
      try {
        await this.reconcile(record);
        count++;
      } catch (error) {
        // One PR's trouble doesn't hold up the rest; it's tried again next time.
        failed.push(
          `${record.repository}#${record.number}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (failed.length > 0) throw new Error(failed.join("; "));
    return count;
  }

  /**
   * Kado's PR merged. On a board that tests merged work, the issue's card
   * moves to its testing column, once every PR of the task has merged; the
   * issue stays open until people close it after testing. Boards without a
   * testing column leave the card where it is.
   */
  private async merged(record: PullRequestRecord, owner: string) {
    const task = await this.coordinator.getTask(record.taskId);
    const issueNodeId = task?.source.context?.issueNodeId;
    if (!task || !issueNodeId) return;
    const others = (await this.coordinator.listPullRequests()).filter(
      (p) =>
        p.taskId === record.taskId &&
        !(p.repository === record.repository && p.number === record.number),
    );
    // Asked of GitHub, not Kado's records: two PRs merging together would
    // each see the other as open and neither move the card.
    for (const other of others) {
      const pr = RestPullStateSchema.parse(
        await this.app.request<unknown>(
          Number(other.installationId ?? record.installationId),
          "GET",
          `/repos/${other.repository}/pulls/${other.number}`,
          undefined,
          other.repository.split("/")[1],
        ),
      );
      if (pr.state === "open") return;
    }
    // Safe to repeat: a card already in testing stays put, and only the
    // move that put it there starts QA.
    const entered =
      (testingCard(task.workflow?.policy)
        ? await this.boards?.move(String(issueNodeId), "testing", {
            throwOnError: true,
            owner,
          })
        : undefined) ?? [];
    await this.qa?.enteredTesting(entered);
  }

  /** Fetch and validate live PR state from GitHub GraphQL. */
  private async fetchPullState(
    installationId: number,
    owner: string,
    name: string,
    number: number,
  ): Promise<PullStateNode | null | undefined> {
    const data = PullStateResponseSchema.parse(
      await this.app.graphql<unknown>(installationId, PR_STATE, {
        owner,
        name,
        number,
      }),
    );
    return data.repository?.pullRequest;
  }

  /**
   * Mark the PR ready, then re-read it until GitHub agrees. Errors and a
   * mutation that didn't take are logged and returned for the status line.
   */
  private async markReady(
    installationId: number,
    owner: string,
    name: string,
    number: number,
    id: string,
    sha: string,
  ): Promise<ReadyForReviewOutcome> {
    return ensureReadyForReview({
      markReady: async () => {
        await this.app.graphql(installationId, READY, { id });
      },
      readIsDraft: async () => {
        const live = await this.fetchPullState(
          installationId,
          owner,
          name,
          number,
        );
        return live && live.state === "OPEN" ? live.isDraft : undefined;
      },
      log: (entry) =>
        console.log(
          JSON.stringify({
            ...entry,
            repository: `${owner}/${name}`,
            number,
            sha,
          }),
        ),
    });
  }

  /** Mark a PR record done when GitHub reports it closed or merged. */
  private async closeOutPull(
    record: PullRequestRecord,
    owner: string,
    merged: boolean,
    mergedAt?: string,
  ): Promise<undefined> {
    if (merged) await this.merged(record, owner);
    // An update, not a put: feedback counted since the record was read
    // stays counted.
    await this.coordinator.updatePullRequest(record.repository, record.number, {
      done: true,
      ...(merged ? { mergedAt: mergedAt ?? this.now() } : {}),
    });
    return undefined;
  }

  /**
   * Re-verify live PR state and `headRefOid` immediately before mutating
   * draft readiness or requesting reviewers.
   */
  private async confirmLivePullBeforeAction(
    installationId: number,
    owner: string,
    name: string,
    number: number,
    expectedHeadOid: string,
  ): Promise<LivePullCheck> {
    const live = await this.fetchPullState(installationId, owner, name, number);
    if (!live || live.state !== "OPEN") {
      return {
        status: "closed",
        merged: live?.state === "MERGED",
        mergedAt: live?.mergedAt ?? undefined,
      };
    }
    if (live.headRefOid !== expectedHeadOid) return { status: "head_moved" };
    if (
      live.reviewDecision === "CHANGES_REQUESTED" ||
      live.mergeable === "CONFLICTING"
    ) {
      return { status: "blocked" };
    }
    return { status: "ok", pr: live };
  }

  /** Work out where the PR should be and bring everything in line. */
  public async reconcile(
    record: PullRequestRecord,
    options: ReconcileOptions = {},
  ): Promise<Phase | undefined> {
    const [owner, name] = record.repository.split("/");
    const installationId = Number(record.installationId);
    const pr = await this.fetchPullState(
      installationId,
      owner,
      name,
      record.number,
    );
    if (!pr || pr.state !== "OPEN") {
      return this.closeOutPull(
        record,
        owner,
        pr?.state === "MERGED",
        pr?.mergedAt ?? undefined,
      );
    }
    const headRefName = pr.headRefName ?? "";

    // Conflicts with its base branch: Kado merges the base in, as it would
    // answer feedback.
    const baseTip = pr.baseRef?.target?.oid;
    if (pr.mergeable === "CONFLICTING" && baseTip && pr.baseRefName) {
      await this.followUps.onConflict(
        record.repository,
        record.number,
        installationId,
        pr.baseRefName,
        baseTip,
      );
    }

    const task = await this.coordinator.getTask(record.taskId);
    // The rules the task's pinned workflow defines. A task pinned before they
    // were part of it keeps the earlier behavior.
    const policy = task?.workflow?.policy;
    const context = task?.source.context;
    const checks = task && sourceConfig(task.source).checks;
    const head = pr.commits.nodes[0]?.commit;
    const sha = head?.oid ?? pr.headRefOid;
    const contexts = head?.statusCheckRollup?.contexts.nodes ?? [];
    const evaluation = evaluate(checks, resultsOf(contexts));

    // Behind its base is not a reason to merge it in: that rebuilds the PR
    // for nothing each time the base moves. By default only a failed check
    // that looks caused by the base does; the workflow's update-base step
    // can change that. Not while a run is about to push to the PR.
    // Review is only asked for on a PR without conflicts.
    const busy =
      Boolean(record.followUp?.assignmentId) || fixRunning(record.fix);
    let upToDate = false;
    let updating = false;
    const failed =
      evaluation.phase === "failed"
        ? failedChecks(contexts, evaluation.failed)
        : [];
    if (pr.mergeable === "MERGEABLE" && pr.baseRefName && !busy) {
      const base = {
        number: record.number,
        baseRef: pr.baseRefName,
        headSha: pr.headRefOid,
      };
      upToDate = true;
      try {
        const mode = policy?.baseUpdates ?? "failure";
        const due =
          mode === "behind"
            ? !(await hasMergeQueue(
                this.app,
                installationId,
                record.repository,
                pr.baseRefName,
              ))
            : mode === "failure" &&
              failed.length > 0 &&
              (await failureFromBase(
                this.app,
                installationId,
                record.repository,
                base,
                failed,
              ));
        if (due) {
          const sync = await syncWithBase(
            this.app,
            installationId,
            record.repository,
            base,
          );
          updating = sync.state === "updating";
          upToDate = sync.state === "current";
        }
      } catch (error) {
        if (isPermissionError(error) || error instanceof z.ZodError)
          throw error;
        console.log(
          JSON.stringify({
            msg: "kado.base_sync_failed",
            repository: record.repository,
            number: record.number,
            error: String(error),
          }),
        );
      }
    }

    // Failed checks get read and answered; a pass ends whatever was under way.
    // Start with what GitHub said on this read; after the ready check below,
    // the line is rebuilt from the re-read's answer.
    const baseLine = phaseLine(record.number, sha, evaluation, {
      isDraft: pr.isDraft,
    });
    let line = baseLine;
    let fix = record.fix;
    const withInstallation = { ...record, installationId };
    const unfinished =
      evaluation.phase === "failed" && checks && checks !== "none"
        ? unfinishedChecks(
            contexts,
            // A draft only runs the draft checks.
            pr.isDraft ? checks.draft : [...checks.draft, ...checks.ready],
            Date.parse(this.now()),
          )
        : [];
    if (updating) {
      line = `${line} I merged the base branch in.`;
    } else if (unfinished.length > 0 && !fixRunning(fix)) {
      // One decision should see every failure: wait for the rest to finish.
      line = `${line} Waiting for ${unfinished.map((n) => `\`${n}\``).join(", ")} to finish before I decide what to do.`;
    } else if (evaluation.phase === "failed") {
      ({ fix, line } = await this.fixes.onFailed(
        withInstallation,
        { headRef: headRefName, sha },
        failed,
      ));
    } else if (evaluation.phase === "validated" && fix) {
      await this.fixes.onPassed(withInstallation, sha);
      fix = undefined;
    }

    // A Jr Engineer's PR: the Reviewer reviews it first, and it stays a
    // draft with nobody asked until that passes or a Sr Engineer took it over.
    const gated = (policy?.juniorGate ?? true) && juniorGated(record.junior);
    // A required check that hasn't run keeps the PR a draft with nobody asked.
    // The hold ends when the PR's own CI has passed its draft checks or a
    // person took it out of draft; it never fights either.
    const listed = (record.unverified ?? []).length > 0;
    const unverified =
      listed &&
      (policy?.holdUnverified ?? true) &&
      pr.isDraft &&
      evaluation.phase !== "ready_checks" &&
      evaluation.phase !== "validated";
    if (unverified && evaluation.phase !== "failed") {
      const names = record.unverified!.map((n) => `\`${n}\``).join(", ");
      line = shouldBeReady(evaluation.phase)
        ? `Draft PR #${record.number}: ${names} hasn't run, so I haven't marked it ready.`
        : `${line} ${names} hasn't run, so I haven't marked it ready.`;
    }
    let junior = record.junior;
    if (gated && shouldBeReady(evaluation.phase) && upToDate) {
      junior = await this.gateReview(withInstallation, sha);
      line = `${line} ${
        junior?.review?.state === "blocking"
          ? "The Reviewer found problems, so a Sr Engineer is taking it over."
          : junior?.review?.state === "incomplete"
            ? "The Reviewer didn't return a complete verdict, so this stays a draft until reviewed."
            : "The Reviewer is checking it before I ask anyone."
      }`;
    }

    // The Lead reads it before a person is asked.
    const leadReview = Boolean(
      this.lead && (task?.workflow?.policy.leadReview ?? true),
    );
    let leadHold = false;
    if (
      leadReview &&
      shouldBeReady(evaluation.phase) &&
      upToDate &&
      !gated &&
      !unverified
    ) {
      const led = await this.leadGate(
        withInstallation,
        installationId,
        sha,
        evaluation.phase,
        contexts,
        pr.mergeable === "CONFLICTING",
      );
      if (led.stale) {
        if (led.closed) {
          return this.closeOutPull(
            record,
            owner,
            Boolean(led.merged),
            led.mergedAt,
          );
        }
        return undefined;
      }
      leadHold = led.hold;
      if (led.line) line = `${line} ${led.line}`;
    } else if (
      leadReview &&
      shouldBeReady(evaluation.phase) &&
      !upToDate &&
      !gated &&
      !unverified
    ) {
      // Not read yet: a PR still merging, conflicting or with a run pushing
      // to it must not leave draft unchecked. The next event tries again.
      leadHold = true;
      line = `${line} The Lead hasn't read it yet: it isn't up to date with its base.`;
    }

    // Out of draft when the phase calls for it; never back into draft, since
    // people may already be reviewing.
    const changesRequested = pr.reviewDecision === "CHANGES_REQUESTED";
    const readyPrecondition =
      shouldBeReady(evaluation.phase) &&
      upToDate &&
      !gated &&
      !unverified &&
      !leadHold &&
      !changesRequested;
    // Whether to take it out of draft is decided on the live re-read below,
    // not on the snapshot from the start of this reconcile. A PR GitHub
    // already reports as ready needs no re-check: an early return on a moved
    // head would skip the status comment, card move and applied update.
    const wantsReady = readyPrecondition && pr.isDraft;
    const wantsReviewers =
      readyPrecondition &&
      !(
        leadReview &&
        (policy?.waitReadyChecks ?? true) &&
        evaluation.phase === "ready_checks"
      ) &&
      !record.reviewRequested;
    let liveDraft = pr.isDraft;
    let readyError: string | undefined;
    if (wantsReady || wantsReviewers) {
      const liveCheck = await this.confirmLivePullBeforeAction(
        installationId,
        owner,
        name,
        record.number,
        pr.headRefOid,
      );
      if (liveCheck.status === "closed") {
        return this.closeOutPull(
          record,
          owner,
          liveCheck.merged,
          liveCheck.mergedAt,
        );
      }
      if (liveCheck.status === "head_moved" || liveCheck.status === "blocked") {
        return undefined;
      }
      liveDraft = liveCheck.pr.isDraft;
    }
    // A successful mutation response isn't proof: re-read the PR, and if
    // GitHub still reports it as a draft, try once more before reporting.
    const priorReadyFailure =
      record.readyFailure?.sha === sha ? record.readyFailure : undefined;
    let nextReadyFailure: PullRequestRecord["readyFailure"] | null | undefined;
    if (wantsReady && liveDraft) {
      if (priorReadyFailure && !options.manual) {
        // Two automatic attempts already failed on this head. Sending them
        // again on every check event can't help; wait for a new head or a
        // person to trigger another try.
        readyError = priorReadyFailure.error;
      } else {
        const outcome = await this.markReady(
          installationId,
          owner,
          name,
          record.number,
          pr.id,
          sha,
        );
        liveDraft = !outcome.ready;
        if (outcome.ready) {
          nextReadyFailure = null;
        } else {
          readyError = outcome.error;
          nextReadyFailure = {
            sha,
            attempts: outcome.attempts,
            error: outcome.error ?? "GitHub still reports the PR as a draft.",
          };
        }
      }
    }
    // What GitHub says, not what this reconcile intended to do. A PR that
    // stayed a draft isn't waiting on preview checks: GitHub skips them.
    const actualDraft = liveDraft;
    if (nextReadyFailure === undefined) {
      if (!actualDraft) {
        // GitHub says it's ready. A person may have marked it, so if it is
        // ever a draft again it starts with fresh automatic attempts.
        if (record.readyFailure) nextReadyFailure = null;
      } else if (record.readyFailure && record.readyFailure.sha !== sha) {
        // A new head gets its own attempts.
        nextReadyFailure = null;
      }
    }
    const stuckInDraft = shouldBeReady(evaluation.phase) && actualDraft;
    const phase: Phase = stuckInDraft ? "draft_checks" : evaluation.phase;
    // The line's first sentence may have been built from the earlier read.
    // Replace that prefix with what the re-read says, keeping any notes that
    // were appended (Lead, Reviewer, base merges).
    const finalBase = phaseLine(record.number, sha, evaluation, {
      isDraft: actualDraft,
      ...(readyError ? { error: readyError } : {}),
    });
    if (line.startsWith(baseLine)) {
      line = finalBase + line.slice(baseLine.length);
    }
    // A preview found by a check on the head commit would wait forever on a
    // draft: GitHub skips that check. Start it once the PR is really ready.
    const preview = stuckInDraft
      ? undefined
      : await this.startPreview(
          record,
          installationId,
          headRefName,
          sha,
          phase,
        );
    // Ready for people: ask the right ones to review it, once. Not while
    // GitHub still says draft: the ready mutation didn't take.
    let asked: { logins: Array<string>; line?: string } | undefined;
    if (wantsReviewers && !stuckInDraft) {
      const log = (entry: Record<string, unknown>) =>
        console.log(JSON.stringify(entry));
      try {
        asked = await requestReviewers({
          app: this.app,
          memory: this.memory,
          record: withInstallation,
          installationId,
          preferred: task?.workflow?.policy.signOffHolders,
          log,
        });
        if (asked.line) line = `${line} ${asked.line}`;
      } catch (error) {
        if (isPermissionError(error) || error instanceof z.ZodError)
          throw error;
        // Never holds the PR up; the next reconcile asks again.
        log({
          msg: "kado.review_request_failed",
          repository: record.repository,
          number: record.number,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (task?.source.kind === "github" && task.statusCommentId) {
      // The status comment is on the task's issue, which may be in another
      // repository (and installation) than this PR when the task changed
      // several repositories.
      const issueRepository =
        context?.owner && context?.repo
          ? `${String(context.owner)}/${String(context.repo)}`
          : record.repository;
      await this.statusLine(
        context?.installationId
          ? Number(context.installationId)
          : installationId,
        issueRepository,
        task.statusCommentId,
        line,
      );
    } else if (task) {
      await this.replies?.setStatusLine(task, line);
    }
    const issueNodeId = context?.issueNodeId;
    if (issueNodeId) {
      const card = cardFor(
        policy,
        unverified && evaluation.phase !== "failed" ? "draft_checks" : phase,
      );
      if (card) {
        await this.boards?.move(String(issueNodeId), card, {
          throwOnError: true,
          owner,
        });
      }
    }
    if (listed && !unverified) {
      await this.dropNotVerified(installationId, record);
    }
    // Whether the checks passed the first time they finished, once: a
    // pass, or a failure with nothing still running.
    const checksFirstTry =
      record.checksFirstTry === undefined &&
      !updating &&
      (evaluation.phase === "validated" ||
        (evaluation.phase === "failed" && unfinished.length === 0))
        ? evaluation.phase === "validated"
        : undefined;
    // Recorded last: if any step above threw, the next event does it again.
    // Only the fields this owns, so a fix run's delivery isn't undone.
    await this.coordinator.updatePullRequest(record.repository, record.number, {
      installationId,
      applied: { sha, phase, at: this.now() },
      ...(nextReadyFailure !== undefined
        ? { readyFailure: nextReadyFailure }
        : {}),
      ...(fix !== record.fix ? { fix: fix ?? null } : {}),
      ...(listed && !unverified ? { unverified: null } : {}),
      ...(asked
        ? { reviewRequested: { at: this.now(), logins: asked.logins } }
        : {}),
      ...(junior !== record.junior && junior ? { junior } : {}),
      ...(preview ? { preview } : {}),
      ...(checksFirstTry !== undefined ? { checksFirstTry } : {}),
    });
    return phase;
  }

  /**
   * A review arrived: the Lead's reading of this PR no longer stands, so it
   * reads it again when the worker has answered.
   */
  private async reopenForLead(repository: string, number: number) {
    if (!this.lead) return;
    const record = await this.coordinator.getPullRequest(repository, number);
    if (!record || record.done || !record.lead) return;
    await this.coordinator.updatePullRequest(repository, number, {
      lead: null,
    });
  }

  /**
   * The Lead's turn on a PR whose checks passed: read once per head commit.
   * Ready, it posts its note and the PR goes on to a person. Findings go
   * back to the worker and hold the PR as a draft with nobody asked. After a
   * few rounds, or where the work is a person's call, a person is asked
   * with what's left in the note.
   */
  private async leadGate(
    record: PullRequestRecord & { installationId: number },
    installationId: number,
    sha: string,
    phase: Phase,
    contexts: ReadonlyArray<Context>,
    conflicts: boolean,
  ): Promise<LeadGateOutcome> {
    const lead = this.lead!;
    const task = await this.coordinator.getTask(record.taskId);
    const policy = task?.workflow?.policy;
    if (policy && !policy.leadReview) {
      return { hold: false };
    }
    const maxRounds = policy ? policy.leadMaxRounds : MAX_LEAD_ROUNDS;
    const [owner, repo] = record.repository.split("/");
    const where = { installationId, owner, repo };
    const fullSuite = phase === "validated" || phase === "unvalidated";
    const prior = record.lead;
    // The worker is answering feedback: read it when it's pushed.
    const followUp = record.followUp;
    if (followUp?.pending.length || followUp?.inFlight?.length) {
      return {
        hold: Boolean(prior?.state === "findings" || !prior),
        line: "The Lead will read it once the worker has answered the feedback.",
      };
    }
    // One note per commit, however many events reach this at once.
    // A "couldn't read" note doesn't use up the commit's real review.
    const noteOnce = async (note: string, kind: "skipped" | "verdict") => {
      const noteClaim = `${record.repository}#${record.number}:${sha}:${kind}`;
      if (!(await this.coordinator.claimEvent("lead-note", noteClaim))) return;
      try {
        await lead.note(where, record, sha, note);
      } catch (error) {
        await this.coordinator.releaseEvent("lead-note", noteClaim);
        throw error;
      }
    };
    if (prior?.sha === sha) {
      if (prior.state === "findings") {
        return { hold: true, line: "The Lead's findings are with the worker." };
      }
      // Its note waits for the full suite: that's when a person is asked.
      if (
        !prior.noted &&
        prior.note &&
        (fullSuite || prior.state === "skipped")
      ) {
        await noteOnce(
          prior.note,
          prior.state === "skipped" ? "skipped" : "verdict",
        );
        await this.coordinator.updatePullRequest(
          record.repository,
          record.number,
          {
            lead: { ...prior, noted: true },
          },
        );
      }
      return { hold: false };
    }
    const rounds = prior?.rounds ?? 0;
    // One reading per commit: a second event for it waits for the first.
    const claim = `${record.repository}#${record.number}:${sha}`;
    if (!(await this.coordinator.claimEvent("lead-pr", claim))) {
      return { hold: true, line: "The Lead is reading it." };
    }
    // Another event may have read this commit since this one was loaded.
    const fresh = await this.coordinator.getPullRequest(
      record.repository,
      record.number,
    );
    if (fresh?.lead?.sha === sha) {
      await this.coordinator.releaseEvent("lead-pr", claim);
      return { hold: fresh.lead.state === "findings" };
    }
    let result: Awaited<ReturnType<GitHubLead["readPull"]>>;
    try {
      result =
        rounds >= maxRounds
          ? ({
              state: "escalate",
              note:
                rounds === 0
                  ? "This workflow escalates PR review directly to a person. Please read it in full."
                  : `I sent findings back ${rounds} times and some may still be open, so I'm leaving the rest to you. Please read it in full.`,
            } as const)
          : await lead.readPull({
              where,
              record,
              sha,
              checks: [...resultsOf(contexts)]
                .map(([name, outcome]) => `${name}: ${outcome}`)
                .join("\n"),
              ci: !(record.unverified ?? []).length && phase !== "failed",
              conflicts,
            });
    } catch (error) {
      await this.coordinator.releaseEvent("lead-pr", claim);
      throw error;
    }
    // Held while it's recorded; after that the commit's record is the guard,
    // and a review that clears it lets the Lead read the commit again.
    try {
      const live = await this.fetchPullState(
        installationId,
        owner,
        repo,
        record.number,
      );
      if (!live || live.state !== "OPEN" || live.headRefOid !== sha) {
        return {
          hold: true,
          stale: true,
          closed: !live || live.state !== "OPEN",
          merged: live?.state === "MERGED",
          mergedAt: live?.mergedAt ?? undefined,
        };
      }
      return await this.recordLead(
        record,
        sha,
        fullSuite,
        rounds,
        result,
        noteOnce,
      );
    } finally {
      await this.coordinator.releaseEvent("lead-pr", claim);
    }
  }

  /** What the gate does with the Lead's verdict on a commit. */
  private async recordLead(
    record: PullRequestRecord & { installationId: number },
    sha: string,
    fullSuite: boolean,
    rounds: number,
    result: Awaited<ReturnType<GitHubLead["readPull"]>>,
    noteOnce: (note: string, kind: "skipped" | "verdict") => Promise<void>,
  ): Promise<{ hold: boolean; line?: string }> {
    const at = this.now();
    if (result.state === "skipped") {
      const budget = result.why === "budget" || result.why === "near_budget";
      // The workflow may hold the PR rather than leave it to a person; the
      // next event reads it again once the budget allows.
      if (
        budget &&
        (await this.coordinator.getTask(record.taskId))?.workflow?.policy
          .leadBudgetSkip === "hold"
      ) {
        return {
          hold: true,
          line: "The Lead can't read it within the budget yet, so I'm holding it.",
        };
      }
      console.log(
        JSON.stringify({
          msg: "kado.lead_pr_skipped",
          repository: record.repository,
          number: record.number,
          sha,
          why: result.why,
          ...(result.reason ? { error: result.reason } : {}),
        }),
      );
    }
    if (result.state === "findings") {
      const queued = await this.followUps.onLeadFindings(
        record.repository,
        record.number,
        sha,
        result.findings,
      );
      if (queued === "duplicate") {
        return { hold: true, line: "The Lead's findings are with the worker." };
      }
      if (queued === "queued") {
        await this.coordinator.updatePullRequest(
          record.repository,
          record.number,
          {
            lead: { sha, state: "findings", at, rounds: rounds + 1 },
          },
        );
        return {
          hold: true,
          line: `The Lead found ${result.findings.length} ${result.findings.length === 1 ? "problem" : "problems"} and sent ${result.findings.length === 1 ? "it" : "them"} back to the worker.`,
        };
      }
      // People asked Kado to stay out of this PR: they get the findings.
      const note = `${result.note}\n\nOpen:\n${result.findings.map((f) => `- ${f}`).join("\n")}`;
      await this.coordinator.updatePullRequest(
        record.repository,
        record.number,
        {
          lead: { sha, state: "escalate", at, rounds, note, noted: fullSuite },
        },
      );
      if (fullSuite) await noteOnce(note, "verdict");
      return { hold: false, line: "The Lead left its findings in a note." };
    }
    // A read that didn't happen is noted at once: the PR may leave draft
    // on it, and a person must see that nothing was checked. Only the first
    // verdict note per commit is posted; a review that clears the record and
    // a re-read of the same commit doesn't post a second verdict.
    const post = fullSuite || result.state === "skipped";
    await this.coordinator.updatePullRequest(record.repository, record.number, {
      lead: {
        sha,
        state: result.state,
        at,
        rounds,
        note: result.note,
        noted: post,
      },
    });
    if (post) {
      await noteOnce(
        result.note,
        result.state === "skipped" ? "skipped" : "verdict",
      );
    }
    return {
      hold: false,
      line:
        result.state === "ready"
          ? "The Lead checked it: ready for sign-off."
          : result.state === "escalate"
            ? "The Lead checked it and left a question for a person."
            : "The Lead did less on this one; its note says so.",
    };
  }

  /**
   * A preview run for a PR's head commit, once: only where the repository
   * has a preview setting and the PR changes the UI. Where it finds the
   * preview by a check, it waits until the link exists. Never throws; the
   * next event tries again.
   */
  private async startPreview(
    record: PullRequestRecord,
    installationId: number,
    branch: string,
    sha: string,
    phase: Phase,
  ): Promise<PullRequestRecord["preview"]> {
    if (record.preview?.sha === sha || phase === "failed") return undefined;
    try {
      const setting = (await this.coordinator.getRepository(record.repository))
        ?.settings.preview;
      if (!setting) return undefined;
      const [owner, name] = record.repository.split("/");
      const get = <T>(path: string) =>
        this.app.request<T>(
          installationId,
          "GET",
          `/repos/${record.repository}${path}`,
          undefined,
          name,
        );
      if (!(await wantsPreview(get, setting, record.number))) return undefined;
      const url = await previewUrl({
        get,
        setting,
        number: record.number,
        branch,
        sha,
      });
      // The repository deploys its own and it isn't up yet: wait, don't guess.
      if (setting.url && !url) return undefined;
      const input = await previewTask({
        get,
        setting,
        installationId,
        owner,
        repo: name,
        number: record.number,
        sha,
        branch,
        taskId: record.taskId,
        ...(url ? { url } : {}),
      });
      const { assignmentId } = await this.coordinator.createTask(input);
      return { sha, assignmentId };
    } catch (error) {
      if (isPermissionError(error) || error instanceof z.ZodError) throw error;
      console.log(
        JSON.stringify({
          msg: "kado.preview_not_started",
          repository: record.repository,
          number: record.number,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return undefined;
    }
  }

  /**
   * Queue the Reviewer's review of a Jr Engineer's PR, once: a
   * comment-only review like any other, whose verdict decides whether
   * people are asked next or a Sr Engineer takes the PR over.
   */
  private async gateReview(
    record: PullRequestRecord & { installationId: number },
    sha: string,
  ): Promise<JuniorPullRecord | undefined> {
    const junior = record.junior;
    if (!junior || junior.review) return junior;
    const [owner, repo] = record.repository.split("/");
    const task = await reviewTask({
      get: <T>(path: string) =>
        this.app.request<T>(
          record.installationId,
          "GET",
          `/repos/${record.repository}${path}`,
          undefined,
          repo,
        ),
      installationId: record.installationId,
      owner,
      repo,
      number: record.number,
      requestedBy: this.app.accountLogin,
      deliveryId: `junior-review:${record.repository}#${record.number}`,
    });
    const { assignmentId } = await this.coordinator.createTask({
      ...task,
      source: {
        ...task.source,
        context: { ...task.source.context, juniorGate: 1 },
      },
      instructions: [
        task.instructions,
        "",
        "A Jr Engineer wrote this PR. Review it as the gate before people are asked: anything that must change before it can merge is blocking.",
      ].join("\n"),
    });
    return { ...junior, review: { assignmentId, sha, state: "running" } };
  }

  /** Remove the **Not verified** section from the PR's body once the hold clears. */
  private async dropNotVerified(
    installationId: number,
    record: { repository: string; number: number },
  ) {
    const repo = record.repository.split("/")[1];
    const path = `/repos/${record.repository}/pulls/${record.number}`;
    const rawCurrent = await this.app.request<unknown>(
      installationId,
      "GET",
      path,
      undefined,
      repo,
    );
    const body =
      rawCurrent === undefined
        ? ""
        : (RestPullBodySchema.parse(rawCurrent).body ?? "");
    const stripped = body.replace(
      /^\*\*Not verified:\*\*[^\n]*\n(?:- [^\n]*\n?)*\n?/m,
      "",
    );
    if (stripped === body) return;
    await this.app.request(
      installationId,
      "PATCH",
      path,
      { body: stripped },
      repo,
    );
  }

  /** Put the PR's phase in the status comment's first line, if it changed. */
  private async statusLine(
    installationId: number,
    repository: string,
    commentId: string,
    line: string,
  ) {
    const repo = repository.split("/")[1];
    const path = `/repos/${repository}/issues/comments/${commentId}`;
    const current = IssueCommentSchema.parse(
      await this.app.request<unknown>(
        installationId,
        "GET",
        path,
        undefined,
        repo,
      ),
    );
    const lines = (current.body ?? "").split("\n");
    if (lines[1] === line) return;
    const rest = lines.slice(2).join("\n");
    await this.app.request(
      installationId,
      "PATCH",
      path,
      { body: [MARKER, line, rest].filter(Boolean).join("\n") },
      repo,
    );
  }
}
