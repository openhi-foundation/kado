import { planPending, StoredBaseCiPolicy } from "@kado/protocol";
import type {
  BaseCiPolicy,
  BoardSettings,
  OrgSettings,
  RepositorySettings,
} from "@kado/protocol";
import { z } from "zod";
import { orgOf } from "../budget";
import type { ChannelPost } from "../budget";
import type {
  BoardRecord,
  Coordinator,
  CreateTaskInput,
  PullRequestRecord,
} from "../coordinator";
import type { GitHubApp } from "./app";
import type { GitHubBoards } from "./boards";
import { safeText } from "./guardstop";
import { isPermissionError } from "./integration";
import type { GitHubIntegration } from "./integration";
import type { GitHubLead } from "./lead";
import { publishContextOf } from "./publisher";
import type { GitHubPullRequests } from "./pulls";
import { outcomeOf } from "./validation";

/** The most PRs one sweep reads. */
const MAX_PULLS = 10;

/** The most waiting questions one sweep takes up. */
const MAX_QUESTIONS = 10;

/** A question gets this long to reach the Lead by its own event first. */
const QUESTION_AGE_MS = 30 * 60_000;

/** Minimum open PRs failing the same check before opening a base-CI fix card. */
const MIN_BLOCKED_PRS = 2;

const GITHUB_PAGE_SIZE = 100;

const ADD_BOARD_ITEM = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
    item { id }
  }
}`;

const GitHubRepoSchema = z.object({
  id: z.number().optional(),
  default_branch: z.string().min(1),
  owner: z
    .object({
      login: z.string().optional(),
      type: z.string().optional(),
    })
    .optional(),
});

const GitHubOpenPullSchema = z.object({
  number: z.int().positive(),
  head: z.object({
    sha: z.string().min(1),
    ref: z.string().optional(),
  }),
});

const GitHubOpenPullsSchema = z.array(GitHubOpenPullSchema);

const GitHubCheckRunSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullish(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
  html_url: z.string().nullish(),
  details_url: z.string().nullish(),
  head_sha: z.string().optional(),
});

const GitHubCheckRunsSchema = z.object({
  check_runs: z.array(GitHubCheckRunSchema),
});

const GitHubCommitSchema = z.object({
  sha: z.string().trim().min(1),
});

const GitHubOpenIssueSchema = z.object({
  number: z.int().positive(),
  title: z.string().optional(),
  body: z.string().nullish(),
  html_url: z.string().optional(),
  pull_request: z.json().optional(),
});

const GitHubOpenIssuesSchema = z.array(GitHubOpenIssueSchema);

const CreatedIssueSchema = z.object({
  number: z.int().positive(),
  node_id: z.string().min(1).optional(),
  html_url: z.string().min(1).optional(),
});

const AddedBoardItemSchema = z.object({
  addProjectV2ItemById: z.object({
    item: z.object({
      id: z.string().min(1),
    }),
  }),
});

/** Parsed GitHub check-run entry from `/commits/{ref}/check-runs`. */
export type GitHubCheckRun = z.infer<typeof GitHubCheckRunSchema>;

/** Failing check names observed on one open PR's head commit. */
export interface PullCheckFailure {
  readonly number: number;
  readonly failedChecks: ReadonlyArray<string>;
}

/** A check failing on the repository's default-branch HEAD. */
export interface DefaultBranchCheckFailure {
  readonly checkName: string;
  readonly runUrl?: string;
  readonly sha?: string;
}

/** A default-branch CI breakage blocking open PRs in a repository. */
export interface BaseCiBreakage {
  readonly repository: string;
  readonly checkName: string;
  readonly defaultBranchRunUrl?: string;
  readonly defaultBranchSha?: string;
  readonly affectedPrNumbers: ReadonlyArray<number>;
}

/** Consolidated default-branch CI breakages sharing `(repository, defaultBranchSha)`. */
export interface BaseCiBreakageGroup {
  readonly repository: string;
  readonly defaultBranchSha?: string;
  readonly breakages: ReadonlyArray<BaseCiBreakage>;
  readonly affectedPrNumbers: ReadonlyArray<number>;
}

/** Optional collaborators for base-branch CI breakage filing, board placement, and Slack notices. */
export interface LeadSweepOptions {
  readonly app?: GitHubApp;
  readonly boards?: GitHubBoards;
  readonly integration?: Pick<GitHubIntegration, "issueTask">;
  readonly notifySlack?: ChannelPost;
}

/** What one sweep did. */
export interface LeadSweepResult {
  /** PRs read again, or read for the first time. */
  readonly pulls: number;
  /** Waiting questions the Lead answered. */
  readonly answered: number;
  /** Organizations skipped because the Lead is at its share of the budget. */
  readonly skipped: ReadonlyArray<string>;
  /** Base-branch CI fix issues opened during this sweep. */
  readonly baseCiOpened: number;
  /** Base-branch CI fix tasks started during this sweep. */
  readonly baseCiStarted: number;
}

interface CreateIssuePayload {
  readonly title: string;
  readonly body: string;
  readonly assignees?: ReadonlyArray<string>;
}

const safeErrorText = (message: string): string =>
  safeText(message).replaceAll(
    /\b(?:xox[a-z]|gh[pousr]|github_pat)_[A-Za-z0-9_-]+|\bxox[a-z]-[A-Za-z0-9-]+/gi,
    "[redacted]",
  );

/** Deterministic HTML comment marker used to deduplicate open base-CI fix issues. */
export const baseCiMarker = (checkName: string): string =>
  `<!-- kado:base-ci:${encodeURIComponent(checkName.trim().toLowerCase())} -->`;

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Whether an issue body carries the base-CI marker for `checkName` (case-insensitive). */
export const hasBaseCiMarker = (
  body: string | null | undefined,
  checkName: string,
): boolean => {
  if (!body) {
    return false;
  }

  const target = checkName.trim().toLowerCase();
  const encodedTarget = encodeURIComponent(target).toLowerCase();

  for (const match of body.matchAll(/<!--\s*kado:base-ci:([\s\S]*?)\s*-->/gi)) {
    const raw = match[1].trim().toLowerCase();
    if (
      raw === target ||
      raw === encodedTarget ||
      safeDecode(raw).trim().toLowerCase() === target
    ) {
      return true;
    }
  }

  return false;
};

const toDefaultBranchFailure = (
  run: GitHubCheckRun,
): DefaultBranchCheckFailure => {
  const url = run.html_url ?? run.details_url ?? undefined;
  if (url && run.head_sha) {
    return { checkName: run.name.trim(), runUrl: url, sha: run.head_sha };
  }
  if (url) {
    return { checkName: run.name.trim(), runUrl: url };
  }
  if (run.head_sha) {
    return { checkName: run.name.trim(), sha: run.head_sha };
  }
  return { checkName: run.name.trim() };
};

/**
 * Extract currently failing check names from GitHub check-runs using each check's
 * newest run (case-insensitive by name). Completed non-passing runs that match
 * `outcomeOf(conclusion) === "fail"` are returned.
 */
export const failingCheckRunsOf = (
  runs: ReadonlyArray<GitHubCheckRun>,
): Array<DefaultBranchCheckFailure> => {
  const latest = new Map<
    string,
    { readonly at: string; readonly run: GitHubCheckRun }
  >();

  for (const run of runs) {
    const key = run.name.trim().toLowerCase();
    if (!key) {
      continue;
    }
    const at = run.started_at ?? run.completed_at ?? "";
    const seen = latest.get(key);
    if (!seen || at >= seen.at) {
      latest.set(key, { at, run });
    }
  }

  const failures: Array<DefaultBranchCheckFailure> = [];

  for (const { run } of latest.values()) {
    if (
      run.status.toLowerCase() === "completed" &&
      outcomeOf(run.conclusion) === "fail"
    ) {
      failures.push(toDefaultBranchFailure(run));
    }
  }

  return failures;
};

const indexFailedPulls = (
  pullFailures: ReadonlyArray<PullCheckFailure>,
): Map<string, Set<number>> => {
  const prsByCheck = new Map<string, Set<number>>();

  for (const pull of pullFailures) {
    for (const rawName of pull.failedChecks) {
      const key = rawName.trim().toLowerCase();
      if (!key) {
        continue;
      }
      const existing = prsByCheck.get(key) ?? new Set<number>();
      existing.add(pull.number);
      prsByCheck.set(key, existing);
    }
  }

  return prsByCheck;
};

const toBreakage = (
  repository: string,
  baseFailure: DefaultBranchCheckFailure,
  affected: ReadonlySet<number>,
): BaseCiBreakage => {
  const affectedPrNumbers = [...affected].toSorted((a, b) => a - b);
  const checkName = baseFailure.checkName.trim();
  if (baseFailure.runUrl && baseFailure.sha) {
    return {
      repository,
      checkName,
      defaultBranchRunUrl: baseFailure.runUrl,
      defaultBranchSha: baseFailure.sha,
      affectedPrNumbers,
    };
  }
  if (baseFailure.runUrl) {
    return {
      repository,
      checkName,
      defaultBranchRunUrl: baseFailure.runUrl,
      affectedPrNumbers,
    };
  }
  if (baseFailure.sha) {
    return {
      repository,
      checkName,
      defaultBranchSha: baseFailure.sha,
      affectedPrNumbers,
    };
  }
  return { repository, checkName, affectedPrNumbers };
};

/**
 * Resolve the opt-in base-branch CI auto-filing policy with precedence:
 * repository > board > organization. Returns undefined when unset.
 */
export const resolveBaseCiPolicy = (args: {
  readonly repoSettings?: RepositorySettings;
  readonly boardSettings?: BoardSettings;
  readonly orgSettings?: OrgSettings;
}): BaseCiPolicy | undefined => {
  const raw =
    args.repoSettings?.baseCi ??
    args.boardSettings?.baseCi ??
    args.orgSettings?.baseCi;
  return raw ? StoredBaseCiPolicy.parse(raw) : undefined;
};

/**
 * Pure detector for default-branch CI breakages: emits an entry for every
 * check failing on the default branch HEAD that is also failing on at least
 * `minBlockedPulls` (default 2) open PRs in the same repository.
 */
export const detectBaseCiBreakages = (args: {
  readonly repository: string;
  readonly pullFailures: ReadonlyArray<PullCheckFailure>;
  readonly defaultBranchFailures: ReadonlyArray<DefaultBranchCheckFailure>;
  readonly minBlockedPulls?: number;
}): Array<BaseCiBreakage> => {
  const minBlocked = args.minBlockedPulls ?? MIN_BLOCKED_PRS;
  const prsByCheck = indexFailedPulls(args.pullFailures);
  const seenChecks = new Set<string>();
  const breakages: Array<BaseCiBreakage> = [];

  for (const baseFailure of args.defaultBranchFailures) {
    const key = baseFailure.checkName.trim().toLowerCase();
    if (!key || seenChecks.has(key)) {
      continue;
    }
    seenChecks.add(key);
    const affected = prsByCheck.get(key);
    if (!affected || affected.size < minBlocked) {
      continue;
    }
    breakages.push(toBreakage(args.repository, baseFailure, affected));
  }

  return breakages.toSorted((a, b) =>
    a.checkName.toLowerCase().localeCompare(b.checkName.toLowerCase()),
  );
};

interface BreakageBucket {
  readonly repository: string;
  readonly defaultBranchSha?: string;
  readonly items: Array<BaseCiBreakage>;
  readonly affected: Set<number>;
}

const addBreakageToBucket = (
  byKey: Map<string, BreakageBucket>,
  breakage: BaseCiBreakage,
): void => {
  const key = `${breakage.repository.toLowerCase()}:${breakage.defaultBranchSha ?? ""}`;
  let bucket = byKey.get(key);

  if (!bucket) {
    bucket = breakage.defaultBranchSha
      ? {
          repository: breakage.repository,
          defaultBranchSha: breakage.defaultBranchSha,
          items: [],
          affected: new Set<number>(),
        }
      : {
          repository: breakage.repository,
          items: [],
          affected: new Set<number>(),
        };
    byKey.set(key, bucket);
  }

  bucket.items.push(breakage);

  for (const pr of breakage.affectedPrNumbers) {
    bucket.affected.add(pr);
  }
};

const finalizeBreakageGroup = (bucket: BreakageBucket): BaseCiBreakageGroup => {
  const breakages = bucket.items.toSorted((a, b) =>
    a.checkName.toLowerCase().localeCompare(b.checkName.toLowerCase()),
  );
  const affectedPrNumbers = [...bucket.affected].toSorted((a, b) => a - b);

  return bucket.defaultBranchSha
    ? {
        repository: bucket.repository,
        defaultBranchSha: bucket.defaultBranchSha,
        breakages,
        affectedPrNumbers,
      }
    : {
        repository: bucket.repository,
        breakages,
        affectedPrNumbers,
      };
};

/**
 * Group simultaneous default-branch CI breakages by `(repository, defaultBranchSha)`
 * into consolidated fix-card groups with sorted checks and deduplicated PR numbers.
 */
export const groupBaseCiBreakages = (
  breakages: ReadonlyArray<BaseCiBreakage>,
): Array<BaseCiBreakageGroup> => {
  const byKey = new Map<string, BreakageBucket>();

  for (const breakage of breakages) {
    addBreakageToBucket(byKey, breakage);
  }

  return [...byKey.values()]
    .map(finalizeBreakageGroup)
    .toSorted((a, b) =>
      `${a.repository}:${a.defaultBranchSha ?? ""}`
        .toLowerCase()
        .localeCompare(
          `${b.repository}:${b.defaultBranchSha ?? ""}`.toLowerCase(),
        ),
    );
};

/** Concise GitHub issue title for one or more default-branch CI breakages. */
export const formatBaseCiIssueTitle = (
  checkNameOrNames: string | ReadonlyArray<string>,
  defaultBranch: string,
): string => {
  const names =
    typeof checkNameOrNames === "string"
      ? [checkNameOrNames]
      : checkNameOrNames;
  if (names.length <= 1) {
    return `Fix failing \`${names[0] ?? "CI"}\` check on \`${defaultBranch}\``;
  }
  const shown = names
    .slice(0, 3)
    .map((n) => `\`${n}\``)
    .join(", ");
  const extra = names.length > 3 ? `, +${names.length - 3} more` : "";
  return `Fix failing base CI checks (${shown}${extra}) on \`${defaultBranch}\``;
};

const formatGroupedBreakageBody = (
  defaultBranch: string,
  group: BaseCiBreakageGroup,
): string => {
  const names = group.breakages.map((b) => `\`${b.checkName}\``).join(", ");
  const lines = [
    `Multiple checks are failing on the default branch (\`${defaultBranch}\`) and blocking ${group.affectedPrNumbers.length} open PRs:`,
    "",
    `Failing checks on \`${defaultBranch}\`:`,
    ...group.breakages.map((b) =>
      b.defaultBranchRunUrl
        ? `- \`${b.checkName}\` (${b.defaultBranchRunUrl})`
        : `- \`${b.checkName}\``,
    ),
    "",
    "Blocked open PRs:",
    ...group.affectedPrNumbers.map((n) => `- #${n}`),
  ];

  if (group.defaultBranchSha) {
    lines.push("", `Default-branch HEAD commit: \`${group.defaultBranchSha}\``);
  }

  lines.push(
    "",
    `Investigate the failures on \`${defaultBranch}\`, fix the root cause, and verify ${names} pass.`,
    "",
    ...group.breakages.map((b) => baseCiMarker(b.checkName)),
  );
  return lines.join("\n");
};

/** Issue body linking failing default-branch runs, affected PRs, and dedup markers. */
export const formatBaseCiIssueBody = (
  args:
    | { readonly defaultBranch: string; readonly breakage: BaseCiBreakage }
    | { readonly defaultBranch: string; readonly group: BaseCiBreakageGroup },
): string => {
  if ("group" in args) {
    if (args.group.breakages.length === 1) {
      return formatBaseCiIssueBody({
        defaultBranch: args.defaultBranch,
        breakage: args.group.breakages[0],
      });
    }
    return formatGroupedBreakageBody(args.defaultBranch, args.group);
  }

  const { defaultBranch, breakage } = args;
  const lines = [
    `The \`${breakage.checkName}\` check is failing on the default branch (\`${defaultBranch}\`) and blocking ${breakage.affectedPrNumbers.length} open PRs:`,
    "",
    ...breakage.affectedPrNumbers.map((n) => `- #${n}`),
  ];

  if (breakage.defaultBranchRunUrl) {
    lines.push(
      "",
      `Failing default-branch run: ${breakage.defaultBranchRunUrl}`,
    );
  }
  if (breakage.defaultBranchSha) {
    lines.push(
      "",
      `Default-branch HEAD commit: \`${breakage.defaultBranchSha}\``,
    );
  }

  lines.push(
    "",
    `Investigate the failure on \`${defaultBranch}\`, fix the root cause, and verify \`${breakage.checkName}\` passes.`,
    "",
    baseCiMarker(breakage.checkName),
  );
  return lines.join("\n");
};

/** Concise Slack mrkdwn notice linking the newly opened base-CI fix card. */
export const formatBaseCiSlackNotice = (args: {
  readonly repository: string;
  readonly defaultBranch: string;
  readonly checkNames: ReadonlyArray<string>;
  readonly issueNumber: number;
  readonly issueUrl: string;
  readonly affectedPrNumbers: ReadonlyArray<number>;
  readonly started: boolean;
}): string => {
  const prs = args.affectedPrNumbers.map((n) => `#${n}`).join(", ");
  const status = args.started
    ? "I opened a fix card and started work on it"
    : "I opened a fix card (waiting on budget or WIP capacity to start)";
  const names = args.checkNames.length > 0 ? args.checkNames : ["CI"];
  const summary =
    names.length === 1
      ? `\`${names[0]}\` is failing`
      : `checks ${names.map((n) => `\`${n}\``).join(", ")} are failing`;
  return `${status}: <${args.issueUrl}|${args.repository}#${args.issueNumber}> — ${summary} on \`${args.defaultBranch}\` and blocking PRs ${prs}.`;
};

interface SlackTarget {
  readonly team: string;
  readonly channel: string;
}

const addSlackTarget = (
  found: Map<string, SlackTarget>,
  team: string,
  channel: string,
): void => {
  found.set(`${team}/${channel}`, { team, channel });
};

const configuredSlackChannels = async (
  coordinator: Coordinator,
  repository: string,
  owner: string,
): Promise<Array<SlackTarget>> => {
  const found = new Map<string, SlackTarget>();
  const ownerKey = owner.toLowerCase();

  for (const board of (await coordinator.listBoards?.()) ?? []) {
    const checkin = board.settings.checkin;
    if (checkin?.enabled && orgOf(board.board) === ownerKey) {
      addSlackTarget(found, checkin.team, checkin.channel);
    }
  }

  if (found.size > 0) {
    return [...found.values()];
  }

  const repoKey = repository.toLowerCase();
  const workspaces = (await coordinator.listSlackWorkspaces?.()) ?? [];

  for (const workspace of workspaces) {
    if (!workspace.owners.some((o) => o.toLowerCase() === ownerKey)) {
      continue;
    }
    const matching = workspace.channels.filter(
      (c) => c.repository.toLowerCase() === repoKey,
    );
    const selected =
      matching.length > 0
        ? matching
        : workspace.channels.filter((c) => orgOf(c.repository) === ownerKey);
    for (const ch of selected) {
      addSlackTarget(found, ch.team, ch.channel);
    }
  }

  return [...found.values()];
};

const shaFromRunList = (
  defaultBranchFailures: ReadonlyArray<DefaultBranchCheckFailure>,
  defaultRuns: ReadonlyArray<GitHubCheckRun>,
): string | undefined => {
  for (const failure of defaultBranchFailures) {
    const sha = failure.sha?.trim();

    if (sha) {
      return sha;
    }
  }

  for (const run of defaultRuns) {
    const sha = run.head_sha?.trim();

    if (sha) {
      return sha;
    }
  }

  return undefined;
};

interface CandidateRepoEntry {
  readonly repository: string;
  readonly installationId?: number;
}

const addCandidatePullRepo = (
  byKey: Map<string, CandidateRepoEntry>,
  record: PullRequestRecord,
): void => {
  const key = record.repository.toLowerCase();
  const existing = byKey.get(key);

  if (!existing || (!existing.installationId && record.installationId)) {
    byKey.set(key, {
      repository: existing?.repository ?? record.repository,
      installationId: record.installationId,
    });
  }
};

const boardBaseCiSettingsOf = (
  boards: ReadonlyArray<BoardRecord>,
  ownerKey: string,
): BoardSettings | undefined => {
  const ownerBoards = boards.filter((b) => orgOf(b.board) === ownerKey);
  return (
    ownerBoards.find(
      (b) =>
        Boolean(b.settings.ready?.length) && b.settings.baseCi !== undefined,
    )?.settings ??
    ownerBoards.find((b) => b.settings.baseCi !== undefined)?.settings
  );
};

/**
 * The Lead's scheduled sweep of Kado's open PRs, runs waiting on an answer,
 * and opt-in default-branch CI breakages blocking multiple PRs. Repositories
 * without an enabled `baseCi` policy or organizations blocked by Lead readiness,
 * org budget, or WIP capacity are skipped before mutating GitHub, boards, or Slack.
 */
export class LeadSweep {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly pulls: GitHubPullRequests,
    private readonly lead: GitHubLead,
    private readonly now: () => number = () => Date.now(),
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly options: LeadSweepOptions = {},
  ) {}

  public async run(): Promise<LeadSweepResult> {
    const skipped = new Set<string>();
    const allowed = async (owner: string) => {
      const ownerKey = owner.toLowerCase();

      if (skipped.has(ownerKey)) {
        return false;
      }
      const ready = await this.lead.lead.ready(owner, true);

      if ("skip" in ready) {
        skipped.add(ownerKey);
        this.log({ msg: "kado.lead_sweep_skipped", owner, why: ready.skip });
        return false;
      }

      return true;
    };

    const pullRecords = await this.coordinator.listPullRequests();
    const pulls = await this.sweepPulls(pullRecords, allowed);
    const answered = await this.sweepQuestions(allowed);
    const baseCi = await this.sweepBaseCi(pullRecords, allowed);

    this.log({
      msg: "kado.lead_sweep",
      pulls,
      answered,
      skipped: [...skipped],
      baseCiOpened: baseCi.opened,
      baseCiStarted: baseCi.started,
    });
    return {
      pulls,
      answered,
      skipped: [...skipped],
      baseCiOpened: baseCi.opened,
      baseCiStarted: baseCi.started,
    };
  }

  private async sweepPulls(
    pullRecords: ReadonlyArray<PullRequestRecord>,
    allowed: (owner: string) => Promise<boolean>,
  ): Promise<number> {
    let pulls = 0;

    for (const record of pullRecords) {
      if (pulls >= MAX_PULLS) {
        break;
      }
      const owner = record.repository.split("/")[0];
      // Read once per head commit, and not again while its findings are out.
      if (record.lead && record.lead.sha === record.applied?.sha) {
        continue;
      }
      if (!record.installationId || !(await allowed(owner))) {
        continue;
      }
      const prTask = await this.coordinator.getTask?.(record.taskId);
      if (prTask?.workflow && !prTask.workflow.policy.leadReview) {
        continue;
      }
      try {
        await this.pulls.reconcile(record);
        pulls++;
      } catch (error) {
        this.log({
          msg: "kado.lead_sweep_pull_failed",
          repository: record.repository,
          number: record.number,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return pulls;
  }

  private async sweepQuestions(
    allowed: (owner: string) => Promise<boolean>,
  ): Promise<number> {
    let answered = 0;
    let taken = 0;

    for (const task of await this.coordinator.listStalledTasks()) {
      if (taken >= MAX_QUESTIONS) {
        break;
      }
      // Waiting on other work to land, or already urgent: not a question.
      if (!task.waiting || task.waiting.on?.length || task.urgent) {
        continue;
      }
      if (task.workflow && !task.workflow.policy.leadHandlesStops) {
        continue;
      }
      const assignment = await this.coordinator.getAssignment(
        task.waiting.assignmentId,
      );
      if (!assignment || planPending(assignment)) {
        continue;
      }
      if (this.now() - Date.parse(assignment.updatedAt) < QUESTION_AGE_MS) {
        continue;
      }
      const c = assignment.source.context ?? {};
      if (!c.installationId || !c.owner || !c.repo) {
        continue;
      }
      const context = publishContextOf(assignment.source);
      if (!(await allowed(context.owner))) {
        continue;
      }
      // Once per question: a person was already asked, or the Lead tried.
      if (
        !(await this.coordinator.claimEvent(
          "lead-escalated",
          assignment.assignmentId,
        ))
      ) {
        continue;
      }
      taken++;
      let kept = false;
      try {
        const result = await this.lead.onStop({
          where: context,
          number: context.pullNumber ?? context.issueNumber,
          assignment,
          kind: "question",
          question: task.waiting.question,
          live: false,
          // Its work was kept when it stopped.
          save: async () => undefined,
        });
        if (result.outcome === "answered") {
          answered++;
        }
        kept =
          result.outcome === "answered" ||
          result.outcome === "escalate" ||
          result.outcome === "handled";
      } catch (error) {
        this.log({
          msg: "kado.lead_sweep_question_failed",
          taskId: task.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (!kept) {
          await this.coordinator.releaseEvent(
            "lead-escalated",
            assignment.assignmentId,
          );
        }
      }
    }

    return answered;
  }

  private async canActOnBaseCi(
    owner: string,
    allowed: (owner: string) => Promise<boolean>,
  ): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "lead" | "budget" | "wip" }
  > {
    if (!(await allowed(owner))) {
      return { ok: false, reason: "lead" };
    }
    const overBudget = this.coordinator.budgetReached
      ? await this.coordinator.budgetReached(owner)
      : undefined;

    if (overBudget) {
      return { ok: false, reason: "budget" };
    }
    const room = this.coordinator.pools?.drinking
      ? await this.coordinator.pools.drinking(owner)
      : undefined;

    if (room && room.used >= room.limit) {
      return { ok: false, reason: "wip" };
    }

    return { ok: true };
  }

  private async sweepBaseCi(
    pullRecords: ReadonlyArray<PullRequestRecord>,
    allowed: (owner: string) => Promise<boolean>,
  ): Promise<{ readonly opened: number; readonly started: number }> {
    const app = this.options.app;

    if (!app) {
      return { opened: 0, started: 0 };
    }

    const { repos, repoSettingsByName } =
      await this.candidateRepositories(pullRecords);
    const boards = (await this.coordinator.listBoards?.()) ?? [];
    const orgSettingsByOwner = new Map<string, OrgSettings | undefined>();
    const ownerOpened = new Map<string, number>();
    let opened = 0;
    let started = 0;

    for (const { repository, installationId: hintInstallationId } of repos) {
      const [owner, repo] = repository.split("/");

      if (!owner || !repo || !app.servesRepository(owner, repo)) {
        continue;
      }

      const ownerKey = owner.toLowerCase();

      try {
        const repoSettings =
          repoSettingsByName.get(repository.toLowerCase()) ??
          (await this.coordinator.getRepository?.(repository))?.settings;
        const boardSettings = boardBaseCiSettingsOf(boards, ownerKey);

        if (!orgSettingsByOwner.has(ownerKey)) {
          orgSettingsByOwner.set(
            ownerKey,
            await this.coordinator.getOrgSettings?.(owner),
          );
        }
        const policy = resolveBaseCiPolicy({
          repoSettings,
          boardSettings,
          orgSettings: orgSettingsByOwner.get(ownerKey),
        });

        if (!policy || !policy.enabled) {
          continue;
        }

        const alreadyOpened = ownerOpened.get(ownerKey) ?? 0;

        if (alreadyOpened >= policy.maxCardsPerSweep) {
          continue;
        }

        const gate = await this.canActOnBaseCi(owner, allowed);

        if (!gate.ok) {
          this.log({
            msg: "kado.base_ci_skipped",
            repository,
            reason: gate.reason,
          });
          continue;
        }

        const result = await this.sweepRepositoryBaseCi({
          app,
          repository,
          owner,
          repo,
          installationId:
            hintInstallationId ?? (await app.installationFor(owner)),
          policy,
          allowed,
          remainingCards: policy.maxCardsPerSweep - alreadyOpened,
        });
        opened += result.opened;
        started += result.started;

        if (result.opened > 0) {
          ownerOpened.set(ownerKey, alreadyOpened + result.opened);
        }
      } catch (error) {
        if (isPermissionError(error) || error instanceof z.ZodError) {
          throw error;
        }
        this.log({
          msg: "kado.lead_sweep_base_ci_failed",
          repository,
          error: safeErrorText(
            error instanceof Error ? error.message : String(error),
          ),
        });
      }
    }

    return { opened, started };
  }

  private async candidateRepositories(
    pullRecords: ReadonlyArray<PullRequestRecord>,
  ): Promise<{
    readonly repos: ReadonlyArray<CandidateRepoEntry>;
    readonly repoSettingsByName: Map<string, RepositorySettings>;
  }> {
    const byKey = new Map<string, CandidateRepoEntry>();
    const repoSettingsByName = new Map<string, RepositorySettings>();

    for (const record of pullRecords) {
      addCandidatePullRepo(byKey, record);
    }
    const stored = this.coordinator.listRepositories
      ? await this.coordinator.listRepositories()
      : [];

    for (const record of stored) {
      const key = record.name.toLowerCase();
      repoSettingsByName.set(key, record.settings);

      if (!byKey.has(key)) {
        byKey.set(key, { repository: record.name });
      }
    }

    return { repos: [...byKey.values()], repoSettingsByName };
  }

  private async sweepRepositoryBaseCi(args: {
    readonly app: GitHubApp;
    readonly repository: string;
    readonly owner: string;
    readonly repo: string;
    readonly installationId: number;
    readonly policy: BaseCiPolicy;
    readonly allowed: (owner: string) => Promise<boolean>;
    readonly remainingCards: number;
  }): Promise<{ readonly opened: number; readonly started: number }> {
    const {
      app,
      repository,
      owner,
      repo,
      installationId,
      policy,
      allowed,
      remainingCards,
    } = args;
    if (remainingCards <= 0) {
      return { opened: 0, started: 0 };
    }

    const openPulls = await this.fetchPages({
      app,
      installationId,
      basePath: `/repos/${repository}/pulls?state=open`,
      repo,
      schema: GitHubOpenPullsSchema,
    });
    if (openPulls.length < policy.minBlockedPulls) {
      return { opened: 0, started: 0 };
    }

    const repoInfo = GitHubRepoSchema.parse(
      await app.request<unknown>(
        installationId,
        "GET",
        `/repos/${repository}`,
        undefined,
        repo,
      ),
    );
    const defaultRuns = await this.fetchCheckRuns({
      app,
      installationId,
      repository,
      repo,
      ref: repoInfo.default_branch,
    });
    const defaultBranchFailures = failingCheckRunsOf(defaultRuns);
    if (defaultBranchFailures.length === 0) {
      return { opened: 0, started: 0 };
    }

    const defaultBranchSha = await this.resolveDefaultBranchSha({
      app,
      installationId,
      repository,
      repo,
      defaultBranch: repoInfo.default_branch,
      defaultRuns,
      defaultBranchFailures,
    });

    const pullFailures = await this.collectPullFailures({
      app,
      installationId,
      repository,
      repo,
      openPulls,
      maxOpenPullShas: policy.maxOpenPullShas,
    });
    const breakages = detectBaseCiBreakages({
      repository,
      pullFailures,
      defaultBranchFailures,
      minBlockedPulls: policy.minBlockedPulls,
    }).map((b) => ({ ...b, defaultBranchSha }));
    if (breakages.length === 0) {
      return { opened: 0, started: 0 };
    }

    const openIssues = (
      await this.fetchPages({
        app,
        installationId,
        basePath: `/repos/${repository}/issues?state=open`,
        repo,
        schema: GitHubOpenIssuesSchema,
      })
    ).filter((issue) => issue.pull_request === undefined);

    const unmarked = breakages.filter(
      (b) =>
        !openIssues.some((issue) => hasBaseCiMarker(issue.body, b.checkName)),
    );
    if (unmarked.length === 0) {
      return { opened: 0, started: 0 };
    }

    const groups = groupBaseCiBreakages(unmarked);
    let opened = 0;
    let started = 0;

    for (const group of groups) {
      if (opened >= remainingCards) {
        break;
      }
      const gate = await this.canActOnBaseCi(owner, allowed);
      if (!gate.ok) {
        this.log({
          msg: "kado.base_ci_skipped",
          repository,
          reason: gate.reason,
        });
        break;
      }

      const claimed = await this.claimBreakageGroup(
        repository,
        defaultBranchSha,
        group,
      );
      if (!claimed) {
        continue;
      }

      let createdOnGitHub = false;
      try {
        const outcome = await this.openBaseCiIssue({
          app,
          repository,
          owner,
          repo,
          installationId,
          repoInfo,
          group: claimed.group,
          onCreated: () => {
            createdOnGitHub = true;
          },
        });
        opened++;
        if (outcome.started) {
          started++;
        }
        openIssues.push({
          number: outcome.issueNumber,
          body: claimed.group.breakages
            .map((b) => baseCiMarker(b.checkName))
            .join("\n"),
        });
      } catch (error) {
        if (!createdOnGitHub) {
          await this.releaseClaims(claimed.keys);
        }
        throw error;
      }
    }

    return { opened, started };
  }

  private async resolveDefaultBranchSha(args: {
    readonly app: GitHubApp;
    readonly installationId: number;
    readonly repository: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly defaultRuns: ReadonlyArray<GitHubCheckRun>;
    readonly defaultBranchFailures: ReadonlyArray<DefaultBranchCheckFailure>;
  }): Promise<string> {
    const fromRun = shaFromRunList(
      args.defaultBranchFailures,
      args.defaultRuns,
    );

    if (fromRun) {
      return fromRun;
    }

    const commit = GitHubCommitSchema.parse(
      await args.app.request<unknown>(
        args.installationId,
        "GET",
        `/repos/${args.repository}/commits/${encodeURIComponent(args.defaultBranch)}`,
        undefined,
        args.repo,
      ),
    );

    return commit.sha;
  }

  private async claimBreakageGroup(
    repository: string,
    defaultBranchSha: string,
    group: BaseCiBreakageGroup,
  ): Promise<
    | {
        readonly group: BaseCiBreakageGroup;
        readonly keys: ReadonlyArray<string>;
      }
    | undefined
  > {
    const repoKey = repository.toLowerCase();
    const breakages: Array<BaseCiBreakage> = [];
    const keys: Array<string> = [];

    for (const breakage of group.breakages) {
      const claimKey = `${repoKey}:${defaultBranchSha}:${breakage.checkName.toLowerCase()}`;

      if (await this.coordinator.claimEvent("lead-base-ci", claimKey)) {
        breakages.push(breakage);
        keys.push(claimKey);
      }
    }

    if (breakages.length === 0) {
      return undefined;
    }

    const affectedPrNumbers = [
      ...new Set(breakages.flatMap((b) => b.affectedPrNumbers)),
    ].toSorted((a, b) => a - b);

    return {
      group: { ...group, breakages, affectedPrNumbers },
      keys,
    };
  }

  private async releaseClaims(keys: ReadonlyArray<string>): Promise<void> {
    for (const key of keys) {
      await this.coordinator.releaseEvent?.("lead-base-ci", key);
    }
  }

  private async collectPullFailures(args: {
    readonly app: GitHubApp;
    readonly installationId: number;
    readonly repository: string;
    readonly repo: string;
    readonly openPulls: ReadonlyArray<z.infer<typeof GitHubOpenPullSchema>>;
    readonly maxOpenPullShas: number;
  }): Promise<Array<PullCheckFailure>> {
    const bySha = new Map<string, ReadonlyArray<string>>();
    const pullFailures: Array<PullCheckFailure> = [];

    for (const pull of args.openPulls) {
      let failed = bySha.get(pull.head.sha);
      if (!failed) {
        if (bySha.size >= args.maxOpenPullShas) {
          continue;
        }
        const runs = await this.fetchCheckRuns({
          app: args.app,
          installationId: args.installationId,
          repository: args.repository,
          repo: args.repo,
          ref: pull.head.sha,
        });
        failed = failingCheckRunsOf(runs).map((f) => f.checkName);
        bySha.set(pull.head.sha, failed);
      }
      if (failed.length > 0) {
        pullFailures.push({ number: pull.number, failedChecks: failed });
      }
    }

    return pullFailures;
  }

  private async openBaseCiIssue(args: {
    readonly app: GitHubApp;
    readonly repository: string;
    readonly owner: string;
    readonly repo: string;
    readonly installationId: number;
    readonly repoInfo: z.infer<typeof GitHubRepoSchema>;
    readonly group: BaseCiBreakageGroup;
    readonly onCreated?: () => void;
  }): Promise<{ readonly issueNumber: number; readonly started: boolean }> {
    const { app, repository, owner, repo, installationId, repoInfo, group } =
      args;
    const defaultBranch = repoInfo.default_branch;
    const checkNames = group.breakages.map((b) => b.checkName);
    const title = formatBaseCiIssueTitle(checkNames, defaultBranch);
    const body = formatBaseCiIssueBody({ defaultBranch, group });
    const payload: CreateIssuePayload = app.accountLogin
      ? { title, body, assignees: [app.accountLogin] }
      : { title, body };

    const rawCreated = await app.request<unknown>(
      installationId,
      "POST",
      `/repos/${repository}/issues`,
      payload,
      repo,
    );
    args.onCreated?.();
    const created = CreatedIssueSchema.parse(rawCreated);
    const issueUrl =
      created.html_url ??
      `https://github.com/${repository}/issues/${created.number}`;

    if (created.node_id && this.options.boards) {
      await this.placeOnReadyBoard(owner, created.node_id, created.number);
    }

    const started = await this.maybeStartBaseCiTask({
      app,
      repository,
      owner,
      repo,
      installationId,
      repoInfo,
      group,
      created,
      title,
      body,
      issueUrl,
    });

    await this.postSlackNotice({
      repository,
      owner,
      defaultBranch,
      checkNames,
      issueNumber: created.number,
      issueUrl,
      affectedPrNumbers: group.affectedPrNumbers,
      started,
    });

    this.log({
      msg: "kado.base_ci_issue_opened",
      repository,
      checkNames,
      defaultBranchSha: group.defaultBranchSha,
      issueNumber: created.number,
      affectedPrNumbers: [...group.affectedPrNumbers],
      started,
    });

    return { issueNumber: created.number, started };
  }

  private async placeOnReadyBoard(
    owner: string,
    contentId: string,
    issueNumber: number,
  ): Promise<void> {
    const boards = this.options.boards;
    if (!boards) {
      return;
    }

    try {
      const readyBoards = await boards.readyBoardsOf(owner);
      const board = readyBoards[0];
      if (!board) {
        return;
      }
      const via = await boards.queryFor(board, owner);
      if (!via) {
        return;
      }
      const added = AddedBoardItemSchema.parse(
        await via.query<unknown>(ADD_BOARD_ITEM, {
          project: board.project.projectId,
          content: contentId,
        }),
      );
      await this.coordinator.putBoardItem(
        contentId,
        board.board,
        added.addProjectV2ItemById.item.id,
      );
      await boards.move(contentId, "ready", { throwOnError: true, owner });
    } catch (error) {
      if (isPermissionError(error) || error instanceof z.ZodError) {
        throw error;
      }
      this.log({
        msg: "kado.base_ci_board_failed",
        owner,
        issueNumber,
        error: safeErrorText(
          error instanceof Error ? error.message : String(error),
        ),
      });
    }
  }

  private async maybeStartBaseCiTask(args: {
    readonly app: GitHubApp;
    readonly repository: string;
    readonly owner: string;
    readonly repo: string;
    readonly installationId: number;
    readonly repoInfo: z.infer<typeof GitHubRepoSchema>;
    readonly group: BaseCiBreakageGroup;
    readonly created: z.infer<typeof CreatedIssueSchema>;
    readonly title: string;
    readonly body: string;
    readonly issueUrl: string;
  }): Promise<boolean> {
    const {
      app,
      repository,
      owner,
      repo,
      installationId,
      repoInfo,
      group,
      created,
      title,
      body,
      issueUrl,
    } = args;
    const overBudget = Boolean(await this.coordinator.budgetReached?.(owner));
    const room = await this.coordinator.pools?.drinking?.(owner);
    const wipAvailable = !room || room.used < room.limit;

    if (overBudget || !wipAvailable || !this.options.integration) {
      if (overBudget || !wipAvailable) {
        this.log({
          msg: "kado.base_ci_start_deferred",
          repository,
          issueNumber: created.number,
          reason: overBudget ? "budget" : "wip",
        });
      }
      return false;
    }

    try {
      const requestedBy = app.accountLogin || app.botLogin;
      const issuePayload: Parameters<
        GitHubIntegration["issueTask"]
      >[0]["issue"] = {
        number: created.number,
        title,
        body,
        html_url: issueUrl,
        state: "open",
        author_association: "MEMBER",
        user: { login: app.botLogin },
        labels: [],
        assignees: app.accountLogin ? [{ login: app.accountLogin }] : [],
      };
      if (created.node_id) {
        issuePayload.node_id = created.node_id;
      }

      const drafted = await this.options.integration.issueTask({
        deliveryId: `base-ci:${repository}:${group.defaultBranchSha ?? "head"}:${created.number}`,
        installationId,
        repository: {
          id: repoInfo.id ?? 0,
          name: repo,
          full_name: repository,
          default_branch: repoInfo.default_branch,
          owner: {
            login: repoInfo.owner?.login ?? owner,
            type: repoInfo.owner?.type ?? "Organization",
          },
        },
        issue: issuePayload,
        requestedBy,
        trigger: "assigned",
      });
      if (!drafted) {
        return false;
      }

      return await this.createBaseCiTask(drafted, created.node_id);
    } catch (error) {
      if (isPermissionError(error) || error instanceof z.ZodError) {
        throw error;
      }
      this.log({
        msg: "kado.base_ci_start_failed",
        repository,
        issueNumber: created.number,
        error: safeErrorText(
          error instanceof Error ? error.message : String(error),
        ),
      });
      return false;
    }
  }

  private async createBaseCiTask(
    drafted: CreateTaskInput,
    nodeId: string | undefined,
  ): Promise<boolean> {
    if (!nodeId) {
      const result = await this.coordinator.createTask(drafted);
      return !result.duplicate;
    }

    const conversation = `github:${nodeId}`;
    if (await this.coordinator.taskForConversation(conversation)) {
      return false;
    }

    const task: CreateTaskInput = {
      ...drafted,
      expectConversation: { name: conversation },
    };
    const result = await this.coordinator.createTask(task);
    return !result.duplicate;
  }

  private async postSlackNotice(args: {
    readonly repository: string;
    readonly owner: string;
    readonly defaultBranch: string;
    readonly checkNames: ReadonlyArray<string>;
    readonly issueNumber: number;
    readonly issueUrl: string;
    readonly affectedPrNumbers: ReadonlyArray<number>;
    readonly started: boolean;
  }): Promise<void> {
    if (!this.options.notifySlack) {
      return;
    }
    const channels = await configuredSlackChannels(
      this.coordinator,
      args.repository,
      args.owner,
    );
    if (channels.length === 0) {
      return;
    }

    const text = formatBaseCiSlackNotice(args);

    for (const { team, channel } of channels) {
      try {
        await this.options.notifySlack(team, channel, text);
      } catch (error) {
        this.log({
          msg: "kado.lead_sweep_slack_failed",
          repository: args.repository,
          issueNumber: args.issueNumber,
          channel,
          error: safeErrorText(
            error instanceof Error ? error.message : String(error),
          ),
        });
      }
    }
  }

  private async fetchPages<T>(args: {
    readonly app: GitHubApp;
    readonly installationId: number;
    readonly basePath: string;
    readonly repo: string;
    readonly schema: z.ZodType<Array<T>>;
  }): Promise<Array<T>> {
    const all: Array<T> = [];
    const separator = args.basePath.includes("?") ? "&" : "?";

    for (let page = 1; ; page++) {
      const raw = await args.app.request<unknown>(
        args.installationId,
        "GET",
        `${args.basePath}${separator}per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        undefined,
        args.repo,
      );
      const items = args.schema.parse(raw);
      all.push(...items);
      if (items.length < GITHUB_PAGE_SIZE) {
        break;
      }
    }

    return all;
  }

  private async fetchCheckRuns(args: {
    readonly app: GitHubApp;
    readonly installationId: number;
    readonly repository: string;
    readonly repo: string;
    readonly ref: string;
  }): Promise<Array<GitHubCheckRun>> {
    const all: Array<GitHubCheckRun> = [];
    const encodedRef = encodeURIComponent(args.ref);

    for (let page = 1; ; page++) {
      const suffix = page === 1 ? "" : `&page=${page}`;
      const raw = await args.app.request<unknown>(
        args.installationId,
        "GET",
        `/repos/${args.repository}/commits/${encodedRef}/check-runs?per_page=${GITHUB_PAGE_SIZE}${suffix}`,
        undefined,
        args.repo,
      );
      const parsed = GitHubCheckRunsSchema.parse(raw);
      all.push(...parsed.check_runs);
      if (parsed.check_runs.length < GITHUB_PAGE_SIZE) {
        break;
      }
    }

    return all;
  }
}
