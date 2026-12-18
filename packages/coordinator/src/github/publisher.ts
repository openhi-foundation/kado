import {
  displayNameOf,
  isCutTitle,
  LOCAL_AGENT,
  prTitle,
  roleLine,
  secretValues,
  StoredChanges,
} from "@kado/protocol";
import type { JsonValue } from "@kado/protocol";
import { z } from "zod";
import type { ArtifactStore } from "../artifacts";
import {
  sourceConfig,
  type AssignmentRecord,
  type AttemptRecord,
  type Coordinator,
  type SourceRef,
} from "../coordinator";
import { CoordinatorError } from "../errors";
import { withRunSecrets } from "../guard/outbound";
import { notesOf } from "../memory";
import { isJuniorRun } from "../roles";
import type { SecretStore } from "../secrets";
import { GitHubError, isPermissionError, type GitHubApp } from "./app";
import { branchName } from "./branch";
import { FOLLOW_UP_DELAY_MS } from "./followups";
import { pullFiles } from "./reviews";
import { type Checks } from "./validation";

const PullRequestSchema = z.looseObject({
  number: z.int().positive(),
  html_url: z.string().min(1),
  state: z.string().optional(),
  draft: z.boolean().optional(),
  created_at: z.string().optional(),
  title: z.string().optional(),
  body: z.string().nullish(),
  head: z
    .looseObject({
      ref: z.string().min(1),
      sha: z.string().optional(),
    })
    .optional(),
  base: z.looseObject({ ref: z.string().min(1) }).optional(),
});

const PullRequestListSchema = z.array(PullRequestSchema);

const PullFileEntrySchema = z.looseObject({
  filename: z.string().min(1),
  status: z.string().optional(),
});

const CompareFilesSchema = z.looseObject({
  files: z.array(PullFileEntrySchema).optional(),
});

const PullBodySchema = z.looseObject({
  body: z.string().nullish(),
  title: z.string().optional(),
  state: z.string().optional(),
  base: z.looseObject({ ref: z.string().min(1) }).optional(),
});

const RepoInfoSchema = z.looseObject({
  default_branch: z.string().min(1),
});

const GitRefSchema = z.looseObject({
  object: z.looseObject({ sha: z.string().min(1) }),
});

const GitCommitSchema = z.looseObject({
  message: z.string(),
  parents: z.array(z.looseObject({ sha: z.string().min(1) })).default([]),
});

type ParsedPullRequest = z.infer<typeof PullRequestSchema>;

interface FileOverlap {
  readonly number: number;
  readonly url: string;
  readonly files: ReadonlyArray<string>;
}

const MAX_COLLISION_FILE_CHECKS = 20;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/** What publishing needs to know about a task's repository, from any surface. */
export interface PublishContext {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  /** The issue the work came from; absent for work asked for elsewhere. */
  readonly issueNumber?: number;
  /** Absent on tasks queued before boards existed. */
  readonly issueNodeId?: string;
  /**
   * Set when the PR is only a slice of the issue (a split): it says "For #N"
   * rather than "Closes #N", so merging it doesn't close the issue.
   */
  readonly partial?: boolean;
  /** Where the request came from when it wasn't an issue, for the PR body. */
  readonly requestedIn?: string;
  readonly defaultBranch: string;
  /** Explicit stacked PR base branch when different from `defaultBranch`. */
  readonly baseBranch?: string;
  readonly branchTemplate: string;
  /** The title's type to the branch's, from the repository's file. */
  readonly branchTypes?: Record<string, string>;
  /** The checks that validate a PR; undefined when the repository names none. */
  readonly checks?: Checks;
  /** Set on a run that fixes an open PR's failed checks: push onto it. */
  readonly pullNumber?: number;
  readonly headRef?: string;
  /** Set on a run that answers feedback on the PR. */
  readonly followUp?: boolean;
  /**
   * Someone asked for this change on an open PR: it goes onto that PR's
   * branch, which is also `defaultBranch`, so a fallback PR targets it.
   */
  readonly onto?: { readonly pullNumber: number; readonly headRef: string };
}

/** A run's changes as stored beside its bundle; see StoredChanges. */
type ChangeSet = StoredChanges;

export interface PullRequest {
  readonly number: number;
  readonly html_url: string;
  readonly draft?: boolean;
  readonly created_at?: string;
  /** The commit pushed onto someone's PR, when the change went there. */
  readonly pushed?: string;
}

/** How a PR names the others from the same run. */
const SIBLINGS = "Part of one change across";

/**
 * Whether a run's new description is too short to be a whole one: under a
 * third of the current description's prose, when that has some length.
 */
export const tooShortToReplace = (
  description: string,
  current: string,
): boolean => {
  const prose = current
    .replace(/<details>[\s\S]*?<\/details>/g, "")
    .split("\n")
    .filter((line) => !line.startsWith(SIBLINGS))
    .join("\n")
    .trim();
  return prose.length >= 400 && description.trim().length < prose.length / 3;
};

/** Branch names when a repository has no process file. */
export const DEFAULT_BRANCH_TEMPLATE = "{type}/{slug}-{id}";

/** A task's repository context, as the integration that took it stored it. */
export const publishContextOf = (source: SourceRef): PublishContext => {
  const c = source.context ?? {};
  const config = sourceConfig(source);
  return {
    installationId: Number(c.installationId),
    owner: String(c.owner),
    repo: String(c.repo),
    ...(c.issueNumber ? { issueNumber: Number(c.issueNumber) } : {}),
    issueNodeId: c.issueNodeId ? String(c.issueNodeId) : undefined,
    ...(c.partial ? { partial: true } : {}),
    ...(c.requestedIn ? { requestedIn: String(c.requestedIn) } : {}),
    defaultBranch: String(c.defaultBranch),
    ...(typeof c.baseBranch === "string" && c.baseBranch.trim()
      ? { baseBranch: c.baseBranch.trim() }
      : {}),
    branchTemplate: c.branchTemplate
      ? String(c.branchTemplate)
      : DEFAULT_BRANCH_TEMPLATE,
    branchTypes: config.branchTypes,
    checks: config.checks,
    ...(c.pullNumber
      ? { pullNumber: Number(c.pullNumber), headRef: String(c.headRef) }
      : {}),
    ...(c.followUp ? { followUp: true } : {}),
    ...(c.ontoPull
      ? {
          onto: { pullNumber: Number(c.ontoPull), headRef: String(c.ontoRef) },
        }
      : {}),
  };
};

/** The model a run used, as the coordinator recorded it or the worker said. */
export const attemptModel = (attempt: AttemptRecord): string | undefined =>
  attempt.model ?? attempt.provenance?.model ?? attempt.modelName;

/** Who ran it, such as "Jr Engineer on qwen3.8:27b", when the run had a role. */
export const ranBy = (attempt: AttemptRecord): string | undefined =>
  roleLine(
    attempt.roleName ??
      ((attempt.role ?? attempt.provenance?.role)
        ? displayNameOf(attempt.role ?? attempt.provenance!.role!)
        : undefined),
    attemptModel(attempt),
  );

/** The collapsed provenance section GitHub shows under a PR or comment. */
export const provenance = (attempt: AttemptRecord) => {
  const p = attempt.provenance;
  if (!p) return "";
  const by = ranBy(attempt);
  return [
    "<details><summary>Provenance</summary>",
    "",
    ...(by ? [`- Role: ${by}`] : []),
    `- Agent: ${p.agent}${p.agentVersion ? ` ${p.agentVersion}` : ""}${p.profile ? ` (profile ${p.profile})` : ""}`,
    `- Worker: ${p.workerId}, worker ${p.workerVersion}`,
    `- Attempt: ${attempt.attemptId}`,
    ...(attempt.usage?.costUsd !== undefined
      ? [
          `- Cost: $${attempt.usage.costUsd.toFixed(2)}${attempt.usage.estimated ? " (estimated)" : ""}`,
        ]
      : []),
    ...(attempt.images
      ? [
          `- Images: ${attempt.images.count} generated, $${attempt.images.costUsd.toFixed(2)}`,
        ]
      : []),
    "",
    "</details>",
  ].join("\n");
};

const overlapLines = (overlaps: ReadonlyArray<FileOverlap>): Array<string> =>
  overlaps.length
    ? [
        "**Potential overlap:** touches files also changed in open PRs:",
        ...overlaps.map(
          (o) =>
            `- PR #${o.number}: ${o.files
              .slice(0, 5)
              .map((f) => `\`${f}\``)
              .join(", ")}`,
        ),
        "",
      ]
    : [];

/**
 * A PR's description: where the work came from, what the run said (its
 * `PR description:` when it wrote one), and what the repository is missing.
 */
const pullBody = (
  context: PublishContext,
  attempt: AttemptRecord,
  ontoFailed = false,
  overlaps: ReadonlyArray<FileOverlap> = [],
): string => {
  const {
    setup,
    notRun,
    summary,
    description: noted,
  } = notesOf(attempt.result?.summary ?? "");
  const description = attempt.result?.description ?? noted;
  // A PR that completes its issue closes it on merge; a slice only refers to
  // it. The description is the run's own text, so it may already close it.
  const closes = `Closes #${context.issueNumber}`;
  const closing =
    context.issueNumber !== undefined &&
    !context.partial &&
    !new RegExp(`\\bcloses ${closes.slice(7)}(?!\\d)`, "i").test(
      description ?? "",
    );
  return [
    context.issueNumber
      ? context.partial
        ? `For #${context.issueNumber}.`
        : closing
          ? `${closes}.`
          : `For #${context.issueNumber}.`
      : `Requested ${context.requestedIn ?? "outside GitHub"}.`,
    "",
    ...(ontoFailed
      ? [
          `I couldn't push onto #${context.onto!.pullNumber}'s branch (it moved, or doesn't take pushes from me), so this PR goes into it instead.`,
          "",
        ]
      : []),
    ...overlapLines(overlaps),
    // The agent's notes go to operators, not into the PR.
    description || summary || "(no summary from the agent)",
    "",
    // What the repository didn't declare, so the next run has it.
    ...(setup.length
      ? [
          "**Environment:** this run had to set up things the repository doesn't declare. Add them to `mise.toml` (tool versions) or `.kado/setup.sh` (anything else) so the next run starts with them:",
          ...setup.map((line) => `- ${line}`),
          "",
        ]
      : []),
    ...(notRun.length
      ? [
          "**Not verified:** these checks didn't run, so this PR stays a draft until its draft CI checks pass or a person marks it ready:",
          ...notRun.map((line) => `- ${line}`),
          "",
        ]
      : []),
    ...(context.checks === undefined
      ? [
          "**Not validated:** this repository has no required checks in Kado, so this PR stays a draft until they're set.",
          "",
        ]
      : context.checks === "none"
        ? ["**Not validated:** checks are turned off for this repository.", ""]
        : []),
    provenance(attempt),
  ].join("\n");
};

/**
 * The title with a conventional type the repository allows. `types` is its
 * title-type map (the keys are the allowed types). With a "*" any other type
 * is fine, so the title is left alone; without one a title of another type
 * gets `chore`, or `feat`, or the first allowed one. Titles without a type,
 * and repositories without a map, are left alone.
 */
export const titleFor = (
  title: string,
  types: Record<string, string> | undefined,
): string => {
  if (!types || types["*"]) return title;
  const allowed = Object.keys(types);
  const match = /^([A-Za-z]+)(\([^)]*\))?(!?:\s*)/.exec(title);
  if (!match || allowed.length === 0) return title;
  if (allowed.includes(match[1].toLowerCase())) return title;
  const type = ["chore", "feat"].find((t) => allowed.includes(t)) ?? allowed[0];
  return `${type}${match[2] ?? ""}${match[3]}${title.slice(match[0].length)}`;
};

const TITLE_LINE = /^\s*[-*]?\s*\**PR title:?\**:?\s*(.+?)\s*$/im;

/**
 * Turns a finished attempt into GitHub commits and PRs through the App,
 * whichever surface the work was asked for on. Workers never push.
 */
export class GitHubPublisher {
  private secrets?: SecretStore;

  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly artifacts: ArtifactStore,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /** The organization's logins, so a build with the browser can't publish one. */
  public withSecrets(secrets: SecretStore | undefined): this {
    this.secrets = secrets;
    return this;
  }

  /**
   * Run `work` with the board's login values scanned for, exactly, in every
   * file and text it sends, when the build had the browser. The whole
   * delivery goes through it: pushes, follow-ups, fixes and PR edits.
   */
  public async withBrowserSecrets<T>(
    owner: string,
    assignment: AssignmentRecord | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    if (
      !this.secrets ||
      !assignment ||
      !(await this.coordinator.buildGetsBrowser(assignment))
    ) {
      return work();
    }
    const values = secretValues(await this.secrets.values(owner));
    return values.length ? withRunSecrets(values, work) : work();
  }

  /**
   * Rebuild the attempt's commit through the Git Data API (one commit on the
   * base, authored by the App), point the attempt's branch at it, and open a
   * draft PR if there is none.
   */
  public async publish(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
    /** Another workspace repository's changes, instead of the attempt's own. */
    changesRef?: string,
  ): Promise<PullRequest> {
    return this.publishNow(context, assignment, attempt, changesRef);
  }

  private async publishNow(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
    changesRef?: string,
  ): Promise<PullRequest> {
    const call = this.repoCall(context);
    let ontoFailed = false;
    if (context.onto && !changesRef && assignment.state === "succeeded") {
      const pushed = await this.pushOntoAsked(context, assignment, attempt);
      if (pushed) return pushed;
      ontoFailed = true;
    }
    const changes = await this.changesOf(attempt, changesRef);

    // The repository's naming, from the attempt's title and ids: the same
    // attempt always gets the same branch, so a retry finds its own PR.
    const branch = branchName(
      context.branchTemplate,
      {
        title: prTitle(attempt.result?.title, assignment.title),
        taskId: assignment.taskId,
        attemptId: attempt.attemptId,
      },
      context.branchTypes,
    );
    const head = `${context.owner}:${branch}`;
    const existing = PullRequestListSchema.parse(
      await call<unknown>(
        "GET",
        `/pulls?state=all&head=${encodeURIComponent(head)}`,
      ),
    );
    if (existing.length > 0) {
      const pullRequest = existing[0];
      const repository = `${context.owner}/${context.repo}`;
      if (
        assignment.state === "succeeded" &&
        !(await this.coordinator.getPullRequest(repository, pullRequest.number))
      ) {
        await this.registerPullRequest(
          context,
          assignment,
          attempt,
          pullRequest,
          changesRef,
        );
      }
      return pullRequest;
    }

    const targetBase = this.resolveTargetBase(
      context,
      assignment,
      changesRef,
      ontoFailed,
    );
    const overlaps = await this.detectOpenPullCollisions({
      call,
      context,
      assignment,
      branch,
      targetBase,
      changes,
    });

    const commit = await this.commitOn(call, context, changes);
    try {
      await call("POST", "/git/refs", {
        ref: `refs/heads/${branch}`,
        sha: commit,
      });
    } catch (error) {
      // The branch belongs to this attempt alone, so a retried delivery may
      // move it to the rebuilt commit.
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      await call("PATCH", `/git/refs/heads/${branch}`, {
        sha: commit,
        force: true,
      });
    }

    const result = attempt.result!;
    const body = pullBody(context, attempt, ontoFailed, overlaps);

    // A draft until its required checks pass. Only an explicit opt-out
    // opens ready, and that PR says it isn't validated.
    const draft =
      context.checks !== "none" ||
      notesOf(result.summary ?? "").notRun.length > 0;
    let pullRequest: PullRequest;
    try {
      pullRequest = PullRequestSchema.parse(
        await call<unknown>("POST", "/pulls", {
          title: titleFor(
            prTitle(attempt.result?.title, assignment.title),
            context.branchTypes,
          ),
          head: branch,
          base: targetBase,
          body,
          draft,
        }),
      );
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      const [found] = PullRequestListSchema.parse(
        await call<unknown>(
          "GET",
          `/pulls?state=all&head=${encodeURIComponent(head)}`,
        ),
      );
      if (!found) throw error;
      pullRequest = found;
    }
    await this.registerPullRequest(
      context,
      assignment,
      attempt,
      pullRequest,
      changesRef,
    );
    return pullRequest;
  }

  /**
   * Preserve stacked PR base branches (`baseBranch`, `onto.headRef`, or a
   * non-SHA stacked `assignment.baseRef`) instead of resetting to default.
   */
  private resolveTargetBase(
    context: PublishContext,
    assignment: AssignmentRecord,
    changesRef: string | undefined,
    ontoFailed: boolean,
  ): string {
    if (context.baseBranch) {
      return context.baseBranch;
    }
    if (ontoFailed && context.onto?.headRef) {
      return context.onto.headRef;
    }
    const baseRef = assignment.baseRef?.trim();
    if (
      !changesRef &&
      !context.onto &&
      baseRef &&
      baseRef !== "HEAD" &&
      !COMMIT_SHA_RE.test(baseRef) &&
      baseRef !== context.defaultBranch
    ) {
      return baseRef;
    }
    return context.defaultBranch;
  }

  /** Fetch all open PRs in the repository across paginated GitHub responses. */
  private async fetchOpenPulls(
    call: ReturnType<GitHubPublisher["repoCall"]>,
  ): Promise<Array<ParsedPullRequest>> {
    const all: Array<ParsedPullRequest> = [];
    for (let page = 1; page <= 30; page++) {
      const batch = PullRequestListSchema.parse(
        await call<unknown>(
          "GET",
          `/pulls?state=open&per_page=100&page=${page}`,
        ),
      );
      all.push(...batch);
      if (batch.length < 100) {
        break;
      }
    }
    return all;
  }

  /**
   * Check live open PRs before creating a branch/PR: abort duplicates for the
   * same task/branch/issue, and surface overlapping changed files cleanly.
   */
  private async detectOpenPullCollisions(args: {
    readonly call: ReturnType<GitHubPublisher["repoCall"]>;
    readonly context: PublishContext;
    readonly assignment: AssignmentRecord;
    readonly branch: string;
    readonly targetBase: string;
    readonly changes: ChangeSet;
  }): Promise<Array<FileOverlap>> {
    const { call, context, assignment, branch, targetBase, changes } = args;
    const repository = `${context.owner}/${context.repo}`;
    const openPulls = await this.fetchOpenPulls(call);
    const candidates = openPulls.filter(
      (pr) =>
        pr.head?.ref !== branch &&
        pr.number !== context.onto?.pullNumber &&
        pr.head?.ref !== targetBase,
    );
    const duplicate = await this.findDuplicateOpenPull(
      repository,
      assignment.taskId,
      context,
      candidates,
    );
    if (duplicate) {
      this.log({
        msg: "kado.pr_collision_detected",
        kind: "duplicate",
        repository,
        taskId: assignment.taskId,
        branch,
        existingPullNumber: duplicate.number,
        existingPullUrl: duplicate.html_url,
      });
      throw new CoordinatorError(
        "conflict",
        `Open PR #${duplicate.number} (${duplicate.html_url}) already exists for this task/branch.`,
      );
    }
    const overlaps = await this.findFileOverlaps(
      call,
      candidates,
      targetBase,
      changes.files.map((f) => f.path),
    );
    if (overlaps.length > 0) {
      this.log({
        msg: "kado.pr_collision_detected",
        kind: "file_overlap",
        repository,
        taskId: assignment.taskId,
        branch,
        overlaps,
      });
    }
    return overlaps;
  }

  private async findDuplicateOpenPull(
    repository: string,
    taskId: string,
    context: PublishContext,
    candidates: ReadonlyArray<ParsedPullRequest>,
  ): Promise<ParsedPullRequest | undefined> {
    const byNumber = new Map(candidates.map((pr) => [pr.number, pr]));
    const tracked = await this.coordinator.listPullRequests();
    for (const record of tracked) {
      if (record.done || record.repository !== repository) {
        continue;
      }
      if (record.taskId !== taskId) {
        continue;
      }
      const live = byNumber.get(record.number);
      if (live) {
        return live;
      }
    }
    if (context.partial || context.issueNumber === undefined) {
      return undefined;
    }
    const closesIssue = new RegExp(
      `\\b(?:closes|fixes|resolves)\\s+#${context.issueNumber}(?!\\d)`,
      "i",
    );
    return candidates.find((pr) => closesIssue.test(pr.body ?? ""));
  }

  private async findFileOverlaps(
    call: ReturnType<GitHubPublisher["repoCall"]>,
    candidates: ReadonlyArray<ParsedPullRequest>,
    targetBase: string,
    paths: ReadonlyArray<string>,
  ): Promise<Array<FileOverlap>> {
    if (paths.length === 0 || candidates.length === 0) {
      return [];
    }
    const mine = new Set(paths);
    const ordered = [...candidates].sort(
      (a, b) =>
        Number(b.base?.ref === targetBase) - Number(a.base?.ref === targetBase),
    );
    const overlaps: Array<FileOverlap> = [];
    for (const pr of ordered.slice(0, MAX_COLLISION_FILE_CHECKS)) {
      const files = await pullFiles(
        <T>(path: string) => call<T>("GET", path),
        pr.number,
      );
      const shared = files
        .map((f) => f.filename)
        .filter((name) => mine.has(name));
      if (shared.length > 0) {
        overlaps.push({ number: pr.number, url: pr.html_url, files: shared });
      }
    }
    return overlaps;
  }

  private async registerPullRequest(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
    pullRequest: PullRequest,
    changesRef?: string,
  ): Promise<void> {
    const result = attempt.result;
    // The task's own PR; a workspace repository's is linked from it.
    if (!changesRef) {
      await this.coordinator.setTaskReply(
        assignment.taskId,
        "pullRequestUrl",
        pullRequest.html_url,
        { pullRequestNumber: pullRequest.number },
      );
    }
    // Finished work gets validated; a failed attempt's draft stays a draft.
    if (assignment.state === "succeeded") {
      const { reviewers, notRun } = notesOf(result?.summary ?? "");
      await this.coordinator.putPullRequest({
        repository: `${context.owner}/${context.repo}`,
        number: pullRequest.number,
        taskId: assignment.taskId,
        installationId: context.installationId,
        ...(reviewers.length ? { reviewers: reviewers.slice(0, 3) } : {}),
        ...(pullRequest.created_at ? { openedAt: pullRequest.created_at } : {}),
        // The model whose run opened it, for comparing models.
        ...(attempt.modelName || attemptModel(attempt)
          ? {
              ran: {
                ...(attempt.modelName ? { modelName: attempt.modelName } : {}),
                ...(attemptModel(attempt)
                  ? { model: attemptModel(attempt) }
                  : {}),
              },
            }
          : {}),
        ...(notRun.length ? { unverified: notRun.slice(0, 10) } : {}),
        // A Jr Engineer's PR: the Reviewer reviews it before people are
        // asked.
        ...(isJuniorRun(attempt.role, attempt.agent)
          ? {
              junior: {
                ...(attempt.agent === LOCAL_AGENT ? { local: true } : {}),
                ...(attemptModel(attempt)
                  ? { model: attemptModel(attempt) }
                  : {}),
              },
            }
          : {}),
      });
    }
  }

  /**
   * Members' messages sent while the run went that the agent never got:
   * the ones queued for an agent without hooks, and live ones it didn't
   * take before it finished. They become feedback on `target`, the one PR
   * this task's run opened or pushed onto, so a multi-repository task keeps
   * them once. When there's no such PR to follow up, or the run didn't
   * finish, the issue hears they weren't applied. Returns that notice when
   * there's no issue to say it on. Done once per run.
   */
  public async settleSteering(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    target: { repository: string; number: number } | undefined,
  ): Promise<string | undefined> {
    const taken = new Set(attempt?.steeringDelivered ?? []);
    const unheard = (assignment.steering ?? []).filter(
      (m) => m.queued || !taken.has(m.id),
    );
    if (!unheard.length) return undefined;
    if (
      !(await this.coordinator.claimEvent("steer", assignment.assignmentId))
    ) {
      return undefined;
    }
    if (target && assignment.state === "succeeded") {
      const ids = unheard.map((m) => `steer:${m.id}`);
      const stored = await this.coordinator.changeFollowUp(
        target.repository,
        target.number,
        (f) => {
          if (f?.paused) return undefined;
          const have = new Set(
            [...(f?.pending ?? []), ...(f?.inFlight ?? [])].map((x) => x.id),
          );
          const add = unheard
            .filter((m) => !have.has(`steer:${m.id}`))
            .map((m) => ({
              id: `steer:${m.id}`,
              kind: "comment" as const,
              author: m.author,
              body: m.body,
              at: m.at,
            }));
          if (!add.length) return undefined;
          return {
            ...(f ?? { runs: 0 }),
            pending: [...(f?.pending ?? []), ...add],
            // The normal delay, so checks and the reviewer pass come first.
            dueAt: new Date(Date.now() + FOLLOW_UP_DELAY_MS).toISOString(),
          };
        },
      );
      const kept = new Set(
        [...(stored?.pending ?? []), ...(stored?.inFlight ?? [])].map(
          (x) => x.id,
        ),
      );
      if (ids.every((id) => kept.has(id))) return undefined;
    }
    const notice = [
      "The agent didn't get these messages while it worked, and they weren't applied:",
      "",
      ...unheard.map(
        (m) =>
          `> ${/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(m.author) ? "@" : ""}${m.author.replace(/@/g, "@\u200b")}: ${m.body.replace(/@/g, "@\u200b").replace(/\n+/g, " ")}`,
      ),
      "",
      "Say them again here if you still want them done.",
    ].join("\n");
    const number =
      context.issueNumber ??
      (target?.repository === `${context.owner}/${context.repo}`
        ? target.number
        : undefined);
    if (!number) return notice;
    await this.repoCall(context)("POST", `/issues/${number}/comments`, {
      body: notice,
    });
    return undefined;
  }

  /**
   * Put the change on the PR someone asked for it on, as one commit on the
   * head the run started from, and say so on that PR. Never forced:
   * undefined when the branch moved or won't take the push.
   */
  private async pushOntoAsked(
    context: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
  ): Promise<PullRequest | undefined> {
    const { pullNumber, headRef } = context.onto!;
    // A redelivery after the push: the task already says where it went.
    const task = await this.coordinator.getTask(assignment.taskId);
    if (task?.pullRequestNumber === pullNumber && task.pushedSha) {
      return {
        number: pullNumber,
        html_url: task.pullRequestUrl!,
        pushed: task.pushedSha,
      };
    }
    const pushed = await this.pushMerging(
      { ...context, headRef },
      attempt,
    ).catch((error: unknown) => {
      if (isPermissionError(error) || error instanceof z.ZodError) throw error;
      if (error instanceof GitHubError) return undefined;
      throw error;
    });
    if (!pushed) return undefined;
    const call = this.repoCall(context);
    const pull = PullRequestSchema.parse(
      await call<unknown>("GET", `/pulls/${pullNumber}`),
    );
    // Recorded first, so a retry finds the push even if the comment fails.
    await this.coordinator.setTaskReply(
      assignment.taskId,
      "pullRequestUrl",
      pull.html_url,
      { pullRequestNumber: pull.number, pushedSha: pushed.sha },
    );
    if (await this.coordinator.claimEvent("onto", attempt.attemptId)) {
      await call("POST", `/issues/${pullNumber}/comments`, {
        body: [
          `Pushed ${pushed.sha.slice(0, 7)} onto this PR${context.issueNumber ? ` for #${context.issueNumber}` : ""}.`,
          "",
          notesOf(attempt.result?.summary ?? "").summary ||
            "(no summary from the agent)",
          "",
          provenance(attempt),
        ].join("\n"),
      });
    }
    return { number: pull.number, html_url: pull.html_url, pushed: pushed.sha };
  }

  /**
   * Put a fix run's changes on the PR's branch as one commit on the head it
   * started from. Never forced: if the branch moved meanwhile, returns
   * undefined and the new head is checked on its own. A retry that finds its
   * own commit already there returns it.
   */
  public async pushOnto(
    context: PublishContext,
    attempt: AttemptRecord,
    /**
     * The base branch commit a run was asked to merge in. When the run did
     * merge it, the pushed commit is a merge of it, so GitHub sees the
     * conflict resolved; otherwise an ordinary commit.
     */
    mergeBase?: string,
  ): Promise<string | undefined> {
    return (await this.pushMerging(context, attempt, mergeBase))?.sha;
  }

  /**
   * A run on a PR that wrote a `PR description:` replaces the PR's
   * description with it, and its title with its `PR title:` line if it gave
   * one. Without a description it changes neither. Returns whether it did.
   */
  public async redescribe(
    context: PublishContext,
    attempt: AttemptRecord,
  ): Promise<boolean> {
    const number = context.pullNumber;
    const text = attempt.result?.summary ?? "";
    const description =
      attempt.result?.description ?? notesOf(text).description;
    if (!number) return false;
    // Whether or not this run rewrites the description, what it couldn't run
    // decides the hold.
    await this.syncUnverified(context, text);
    const call = this.repoCall(context);
    // A description over GitHub's limit was dropped by the worker: never
    // write half of one.
    if (attempt.result?.descriptionTooLong && !description) {
      await call("POST", `/issues/${number}/comments`, {
        body: "This run wrote a description longer than GitHub allows (65,536 characters), so I left the description as it was.",
      });
      return false;
    }
    if (!description) return false;
    const rawPull = await call<unknown>("GET", `/pulls/${number}`);
    const current =
      rawPull === undefined ? "" : (PullBodySchema.parse(rawPull).body ?? "");
    // A note about the description isn't one: a run that wrote a line or
    // two after `PR description:` on a PR with a real description leaves it
    // alone, and its words go on the PR as a comment.
    if (tooShortToReplace(description, current)) {
      await call("POST", `/issues/${number}/comments`, {
        body: [
          "This run wrote about the description instead of a whole new one, so I left the description as it was:",
          "",
          ...description.split("\n").map((line) => `> ${line}`),
        ].join("\n"),
      });
      return false;
    }
    // The worker moves a run's `PR title:` line into the result's title.
    // A title cut short keeps the PR's current one.
    const given = (
      attempt.result?.title ?? TITLE_LINE.exec(text)?.[1]
    )?.replace(/^`|`$/g, "");
    const title = given && !isCutTitle(given) ? given : undefined;
    // Links to the change's PRs in other repositories stay.
    const siblings = current
      .split("\n")
      .find((line) => line.startsWith(SIBLINGS));
    await call("PATCH", `/pulls/${number}`, {
      ...(title ? { title: title.slice(0, 256) } : {}),
      body: [pullBody(context, attempt), ...(siblings ? [siblings] : [])].join(
        "\n\n",
      ),
    });
    return true;
  }

  /**
   * Record the run's `Not run:` lines as the PR's unverified checks. A run
   * that lists none leaves the hold alone: it only clears when the PR's CI
   * passes or a person marks the PR ready.
   */
  private async syncUnverified(
    context: PublishContext,
    text: string,
  ): Promise<void> {
    const { notRun } = notesOf(text);
    if (notRun.length === 0) return;
    await this.coordinator
      .updatePullRequest(
        `${context.owner}/${context.repo}`,
        context.pullNumber!,
        {
          unverified: notRun.slice(0, 10),
        },
      )
      .catch((error: unknown) => {
        if (isPermissionError(error) || error instanceof z.ZodError) {
          throw error;
        }
        return undefined;
      });
  }

  /**
   * Give the PR the title the run's `PR title:` line names, and say on the PR
   * what changed and why. Returns the new title, or undefined when the run
   * gave none (or a cut one) or the PR already has it.
   */
  public async retitle(
    context: PublishContext,
    attempt: AttemptRecord | undefined,
    why?: string,
  ): Promise<string | undefined> {
    const number = context.pullNumber;
    if (!number) return undefined;
    const given = (
      attempt?.result?.title ??
      TITLE_LINE.exec(attempt?.result?.summary ?? "")?.[1]
    )?.replace(/^`|`$/g, "");
    if (!given || isCutTitle(given)) return undefined;
    const title = titleFor(given, context.branchTypes).slice(0, 256);
    const call = this.repoCall(context);
    const rawPull = await call<unknown>("GET", `/pulls/${number}`);
    const current =
      rawPull === undefined ? undefined : PullBodySchema.parse(rawPull).title;
    if (current === title) return undefined;
    await call("PATCH", `/pulls/${number}`, { title });
    await call("POST", `/issues/${number}/comments`, {
      body: [
        `I changed this PR's title from \`${current ?? ""}\` to \`${title}\`.`,
        ...(why ? ["", why] : []),
      ].join("\n"),
    });
    return title;
  }

  /** Like `pushOnto`, saying whether the commit merged `mergeBase` in. */
  public async pushMerging(
    context: PublishContext,
    attempt: AttemptRecord,
    mergeBase?: string,
  ): Promise<{ sha: string; merged: boolean } | undefined> {
    const changes = await this.changesOf(attempt);
    const call = this.repoCall(context);
    const merged = Boolean(
      mergeBase && changes.mergedFrom?.includes(mergeBase),
    );
    const commit = await this.commitOn(
      call,
      context,
      changes,
      merged ? [mergeBase!] : [],
    );
    try {
      await call("PATCH", `/git/refs/heads/${context.headRef}`, {
        sha: commit,
        force: false,
      });
      return { sha: commit, merged };
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      const ref = GitRefSchema.parse(
        await call<unknown>("GET", `/git/ref/heads/${context.headRef}`),
      );
      const head = GitCommitSchema.parse(
        await call<unknown>("GET", `/git/commits/${ref.object.sha}`),
      );
      if (head.message.includes(attempt.attemptId)) {
        return { sha: ref.object.sha, merged };
      }
      // Only the base merged in meanwhile, as Kado does to keep a PR
      // current: the fix goes on top of that merge, unless they touch the
      // same files.
      const onto = merged
        ? undefined
        : await this.baseMergeOnto(
            call,
            changes,
            ref.object.sha,
            head.parents ?? [],
          );
      if (!onto) return undefined;
      const rebased = await this.commitOn(call, context, {
        ...changes,
        baseSha: onto,
      });
      try {
        await call("PATCH", `/git/refs/heads/${context.headRef}`, {
          sha: rebased,
          force: false,
        });
        return { sha: rebased, merged };
      } catch (again) {
        if (!(again instanceof GitHubError && again.status === 422)) {
          throw again;
        }
        return undefined;
      }
    }
  }

  /**
   * The branch's new head, when all that happened since the run started is
   * a merge of the base branch into it that changed none of the run's files.
   */
  private async baseMergeOnto(
    call: ReturnType<GitHubPublisher["repoCall"]>,
    changes: ChangeSet,
    headSha: string,
    parents: ReadonlyArray<{ sha: string }>,
  ): Promise<string | undefined> {
    if (parents.length !== 2 || parents[0]?.sha !== changes.baseSha) {
      return undefined;
    }
    const compare = await call<unknown>(
      "GET",
      `/compare/${changes.baseSha}...${headSha}`,
    )
      .then((raw) => CompareFilesSchema.parse(raw))
      .catch((error: unknown) => {
        if (isPermissionError(error) || error instanceof z.ZodError)
          throw error;
        return undefined;
      });
    const touched = compare?.files;
    // The compare API lists at most 300 files; past that, don't guess.
    if (!touched || touched.length >= 300) return undefined;
    const mine = new Set(changes.files.map((f) => f.path));
    return touched.some((f) => mine.has(f.filename)) ? undefined : headSha;
  }

  /**
   * Put an attempt's changes on a branch of their own, forced, without a PR:
   * work in progress kept for whoever continues it. Returns the commit and
   * the base it was made on.
   */
  public async pushWork(
    context: PublishContext,
    attempt: AttemptRecord,
    branch: string,
    /** Another workspace repository's changes, instead of the attempt's own. */
    changesRef?: string,
  ): Promise<{ sha: string; baseSha: string }> {
    const changes = await this.changesOf(attempt, changesRef);
    const call = this.repoCall(context);
    const sha = await this.commitOn(call, context, changes);
    try {
      await call("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      await call("PATCH", `/git/refs/heads/${branch}`, { sha, force: true });
    }
    return { sha, baseSha: changes.baseSha };
  }

  /**
   * The workspace's other repositories' changes, each as its own draft PR
   * in its own repository, named and checked its own way. Returns them as
   * owner/repo#number with their links.
   */
  public async publishWorkspace(
    from: PublishContext,
    assignment: AssignmentRecord,
    attempt: AttemptRecord,
  ): Promise<Array<{ ref: string; url: string }>> {
    const out: Array<{ ref: string; url: string }> = [];
    for (const changes of attempt.workspaceChanges ?? []) {
      const context = await this.contextFor(changes.repository, from);
      if (!context) continue;
      const pr = await this.publish(
        context,
        assignment,
        attempt,
        changes.changesRef,
      );
      out.push({ ref: `${changes.repository}#${pr.number}`, url: pr.html_url });
    }
    return out;
  }

  /**
   * Publishing in one of the workspace's other repositories: its own
   * installation, base and conventions, said to come with the task's.
   * Undefined for a repository this installation doesn't serve.
   */
  public async contextFor(
    repository: string,
    from: PublishContext,
  ): Promise<PublishContext | undefined> {
    const [owner, repo] = repository.split("/");
    if (!this.app.servesRepository(owner, repo)) return undefined;
    const installationId = await this.app.installationFor(owner);
    const settings = (await this.coordinator.getRepository(repository))
      ?.settings;
    const defaultBranch =
      settings?.base ??
      RepoInfoSchema.parse(
        await this.app.request<unknown>(
          installationId,
          "GET",
          `/repos/${repository}`,
          undefined,
          repo,
        ),
      ).default_branch;
    return {
      installationId,
      owner,
      repo,
      requestedIn: from.issueNumber
        ? `with ${from.owner}/${from.repo}#${from.issueNumber}`
        : (from.requestedIn ?? `with ${from.owner}/${from.repo}`),
      defaultBranch,
      branchTemplate: settings?.branch ?? DEFAULT_BRANCH_TEMPLATE,
      ...(settings?.types ? { branchTypes: settings.types } : {}),
      ...(settings?.checks ? { checks: settings.checks } : {}),
    };
  }

  /**
   * PRs from one run across repositories point at each other, so whoever
   * reviews one finds the rest. Safe to repeat.
   */
  public async linkSiblings(
    pulls: ReadonlyArray<{ ref: string; url: string; installationId?: number }>,
  ) {
    if (pulls.length < 2) return;
    for (const pr of pulls) {
      const [repository, number] = pr.ref.split("#");
      const [owner, repo] = repository.split("/");
      const installationId =
        pr.installationId ?? (await this.app.installationFor(owner));
      const path = `/repos/${repository}/pulls/${number}`;
      const current = PullBodySchema.parse(
        await this.app.request<unknown>(
          installationId,
          "GET",
          path,
          undefined,
          repo,
        ),
      );
      if (current.body?.includes(SIBLINGS)) continue;
      const others = pulls.filter((p) => p !== pr).map((p) => p.ref);
      await this.app.request(
        installationId,
        "PATCH",
        path,
        {
          body: `${current.body ?? ""}\n\n${SIBLINGS} ${others.join(", ")}.`,
        },
        repo,
      );
    }
  }

  private async changesOf(
    attempt: AttemptRecord,
    changesRef?: string,
  ): Promise<ChangeSet> {
    return StoredChanges.parse(
      JSON.parse(
        (await this.artifacts.get(changesRef ?? attempt.changesRef!)).toString(
          "utf8",
        ),
      ),
    );
  }

  private repoCall(context: PublishContext) {
    const repoPath = `/repos/${context.owner}/${context.repo}`;
    return <T>(method: string, path: string, body?: JsonValue) =>
      this.app.request<T>(
        context.installationId,
        method,
        `${repoPath}${path}`,
        body,
        context.repo,
      );
  }

  /** One commit with the change set's files on its base, through the Git Data API. */
  private async commitOn(
    call: ReturnType<GitHubPublisher["repoCall"]>,
    context: PublishContext,
    changes: ChangeSet,
    merged: ReadonlyArray<string> = [],
  ): Promise<string> {
    const baseCommit = await call<{ tree: { sha: string } }>(
      "GET",
      `/git/commits/${changes.baseSha}`,
    );
    // Text goes inline in the tree, a few requests for the whole change;
    // only binary files need a blob each. A change of hundreds of files used
    // to cost a call per file, often more than one run could finish in.
    type Entry = {
      path: string;
      mode: string;
      type: "blob";
      sha?: string | null;
      content?: string;
    };
    const batches: Array<Array<Entry>> = [[]];
    let batchBytes = 0;
    const add = (entry: Entry, bytes: number) => {
      const last = batches[batches.length - 1]!;
      if (
        last.length > 0 &&
        (batchBytes + bytes > TREE_BATCH_BYTES ||
          last.length >= TREE_BATCH_ENTRIES)
      ) {
        batches.push([]);
        batchBytes = 0;
      }
      batches[batches.length - 1]!.push(entry);
      batchBytes += bytes;
    };
    for (const file of changes.files) {
      if ("deleted" in file) {
        add({ path: file.path, mode: "100644", type: "blob", sha: null }, 0);
        continue;
      }
      const text = asText(file.contentBase64);
      if (text !== undefined) {
        add(
          { path: file.path, mode: file.mode, type: "blob", content: text },
          Buffer.byteLength(text),
        );
        continue;
      }
      const blob = await call<{ sha: string }>("POST", "/git/blobs", {
        content: file.contentBase64,
        encoding: "base64",
      });
      add({ path: file.path, mode: file.mode, type: "blob", sha: blob.sha }, 0);
    }
    let treeSha = baseCommit.tree.sha;
    for (const batch of batches) {
      if (batch.length === 0) continue;
      const next = await call<{ sha: string }>("POST", "/git/trees", {
        base_tree: treeSha,
        tree: batch,
      });
      treeSha = next.sha;
    }
    // The issue reference goes in the body, so a squash merge's "(#PR)"
    // suffix lands on a clean subject line.
    const [subject, ...messageBody] = changes.message.split("\n");
    const commit = await call<{ sha: string }>("POST", "/git/commits", {
      message: [
        subject,
        ...(context.issueNumber ? ["", `Refs #${context.issueNumber}`] : []),
        ...messageBody,
      ].join("\n"),
      tree: treeSha,
      parents: [changes.baseSha, ...merged],
    });
    return commit.sha;
  }
}

/** Inline content per tree request, well under GitHub's request size limit. */
export const TREE_BATCH_BYTES = 4 * 1024 * 1024;
export const TREE_BATCH_ENTRIES = 500;

/** A file's text, if it is UTF-8 without NUL bytes; binary files get blobs. */
const asText = (contentBase64: string): string | undefined => {
  const bytes = Buffer.from(contentBase64, "base64");
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};
