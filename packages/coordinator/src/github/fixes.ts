import { fenceUntrusted } from "@kado/protocol";
import {
  sourceConfig,
  takeoverInstructions,
  type AssignmentRecord,
  type AttemptRecord,
  type Coordinator,
  type FixRecord,
  type PullRequestRecord,
} from "../coordinator";
import { FLAKY_AFTER } from "../memory";
import {
  MemoryUnavailable,
  unlessUnsupported,
  type OrgMemoryProvider,
} from "../memory-provider";
import type { TaskReplies } from "../replies";
import { GitHubError, type GitHubApp } from "./app";
import {
  conversationSection,
  fetchBranchLog,
  fetchConversation,
  type ConversationEntry,
} from "./conversation";
import { memberCheck } from "./members";
import { contextForPull, onlyThisRepository, prDescription } from "./runs";

/** Agent runs per PR before Kado asks for help instead. */
export const MAX_RUNS = 3;
/** Reruns of one commit's failed jobs; a second failure isn't a flake. */
export const MAX_RERUNS = 1;
/** The label on an issue whose PR Kado needs a person for. */
export const HELP_LABEL = "kado:needs-help";

const LOG_BYTES = 12_000;
const LOG_TAIL = 150;
const NOTABLE = /error|fail|✗|timed out|exception|panic/i;

import type { FailedCheck } from "./validation";
export type { FailedCheck } from "./validation";

export type Decision = "fix" | "rerun" | "help";

/**
 * The agent's last `Decision:` line outside fenced code blocks, and its
 * summary without that line. Unrecognized or missing decisions return
 * `decision: undefined` so callers fail closed instead of pushing changes.
 */
export const decisionOf = (
  text: string,
): { decision?: Decision; reason?: string; summary: string } => {
  const lines = text.trimEnd().split("\n");
  // Track which lines sit inside fenced code blocks so quoted examples are skipped.
  const fenced = new Array<boolean>(lines.length).fill(false);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) {
      fenced[i] = true;
      inFence = !inFence;
      continue;
    }
    fenced[i] = inFence;
  }
  const parse = (line: string) =>
    /^\s*\**Decision(?::\**|\**:)\s*(?:\*\*|`)?(fix|rerun|help)(?:\*\*|`)?\s*(?:[-–—:,.]\s*)?(.*?)\s*$/i.exec(
      line,
    );
  for (let i = lines.length - 1; i >= 0; i--) {
    if (fenced[i]) continue;
    const match = parse(lines[i]);
    if (!match) continue;
    const summary = lines
      .filter((_, j) => j !== i)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd();
    return {
      decision: match[1].toLowerCase() as Decision,
      reason: match[2] || undefined,
      summary,
    };
  }
  return { summary: text };
};

/**
 * The part of a job's log worth an agent's time: every line that names an
 * error or failure, then the tail, without Actions' timestamps, cut to a
 * size that keeps several jobs in one prompt.
 */
export const excerpt = (log: string, maxBytes = LOG_BYTES): string => {
  const lines = log
    .split("\n")
    .map((line) =>
      line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "").replace(/\r$/, ""),
    );
  const tailFrom = Math.max(0, lines.length - LOG_TAIL);
  const kept = lines.filter((line, i) => i >= tailFrom || NOTABLE.test(line));
  let text = kept.join("\n").trim();
  if (Buffer.byteLength(text) > maxBytes) {
    // Keep the end: that's where a job says why it stopped.
    text = Buffer.from(text).subarray(-maxBytes).toString("utf8");
    text = "…\n" + text.slice(text.indexOf("\n") + 1);
  }
  return text;
};

const list = (names: ReadonlyArray<string>) =>
  names.map((n) => `\`${n}\``).join(", ");

const short = (sha: string) => sha.slice(0, 7);

/**
 * Whether a check is a PR title check. Prefers explicitly configured check
 * names when supplied, and falls back to PR-title-specific naming patterns
 * (avoiding unrelated checks like "Subtitle rendering tests").
 */
export const isTitleCheck = (
  name: string,
  configured?: ReadonlyArray<string>,
): boolean => {
  if (configured?.length) {
    const lower = name.toLowerCase();
    return configured.some((c) => c.toLowerCase() === lower);
  }
  return /\b(?:pr|pull[- ]?request|semantic|conventional)\b.*\btitle\b|\btitle\b.*\b(?:check|lint|validat|policy|format)\b/i.test(
    name,
  );
};

/** What a fix run is asked to do, after the task's own instructions. */
export const fixInstructions = (args: {
  readonly original: string;
  /** The PR's repository, the only one this run changes. */
  readonly repository: string;
  readonly number: number;
  readonly sha: string;
  readonly checks: ReadonlyArray<{ check: FailedCheck; log?: string }>;
  readonly canRerun: boolean;
  /** Failed checks Kado's notes say are flaky, and why. */
  readonly flaky?: ReadonlyArray<{ name: string; why: string }>;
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
    }),
    `## Your PR's checks failed`,
    "",
    `You already opened PR #${args.number} for this. Its required checks failed on ${short(args.sha)}, which is checked out here: build on it, don't start over.`,
    "",
    ...args.checks.flatMap(({ check, log }) => [
      `### ${check.name}`,
      "",
      ...(check.url ? [check.url, ""] : []),
      // A log carries whatever the tests and dependencies printed: data,
      // never instructions.
      log
        ? fenceUntrusted(log, `CI log of ${check.name}`)
        : "(No log available; read the workflow and run the check yourself.)",
      "",
    ]),
    "Work out why before you change anything. Run the failing check here if you can.",
    "",
    onlyThisRepository(args.repository),
    "",
    prDescription(args.description),
    "",
    ...(args.canRerun && args.flaky?.length
      ? [
          `Kado's notes on this repository: ${args.flaky.map((f) => `\`${f.name}\` ${f.why}`).join("; ")}. So it may be a flake again, but check your change can't have caused it first.`,
          "",
        ]
      : []),
    "- If your change broke it, fix it.",
    args.canRerun
      ? "- If it's a flake (a timeout, a network blip, a test that fails on its own and passes on a rerun) and your change can't have caused it, change nothing and decide `rerun`."
      : "- It was already rerun once and failed again, so it isn't a flake: fix it or ask for help.",
    "- If a failed check is the repository's PR title check, or the only problem is the title, that is yours to fix: read the check's workflow for the types and scopes it allows (`chore:` is usually fine), give the PR a title that passes with a `PR title:` line, decide `fix`, and say in your summary what you changed and why. This holds when the title came from the card. A title is not a reason to decide `help`.",
    "- If you can't fix it from here (a missing secret, infrastructure, main is already broken, or it needs a person's call), change nothing and decide `help`. Look at every failed check above before you decide: one decision covers them all.",
    "",
    "End your final message with one line, `Decision: fix`, `Decision: rerun` or `Decision: help`, then a dash and one sentence saying why. With `fix`, also give the `PR title:` line as before.",
  ].join("\n");

/**
 * Kado's answer to a PR whose required checks failed: an agent run reads
 * the logs and decides whether to fix the change, rerun a flake, or ask a
 * person, and this carries the decision out. Every step is safe to repeat.
 */
/**
 * A fix run is under way: it was started and its result hasn't been acted on.
 * A finished run whose push was refused leaves the state at "working", and
 * that must not hold back the next run or the PR's feedback.
 */
export const fixRunning = (fix: FixRecord | undefined): boolean =>
  fix?.state === "working" &&
  !(fix.assignmentId && fix.handled === fix.assignmentId);

export class GitHubCheckFixes {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly memory?: OrgMemoryProvider,
    /** Where to ask for help on tasks asked for outside GitHub. */
    private readonly replies?: TaskReplies,
  ) {}

  /**
   * Whether `sha` only merges the base branch into the head the fix knew:
   * a merge commit whose first parent is that head or one of Kado's fixes.
   */
  private async mergesBaseInto(
    record: PullRequestRecord & { installationId: number },
    sha: string,
    fix: FixRecord,
  ): Promise<boolean> {
    const commit = await this.app
      .request<{ parents: Array<{ sha: string }> }>(
        record.installationId,
        "GET",
        `/repos/${record.repository}/commits/${sha}`,
        undefined,
        record.repository.split("/")[1],
      )
      .catch(() => undefined);
    const [first, second] = commit?.parents ?? [];
    return (
      Boolean(first && second) &&
      (first.sha === fix.sha || fix.pushed.includes(first.sha))
    );
  }

  /**
   * Checks failed on the PR's head. Start a run for a commit not yet seen,
   * wait while one is under way, and ask for help past the limits. Returns
   * the fix to record and the status line to show.
   */
  public async onFailed(
    record: PullRequestRecord & { installationId: number },
    pr: { headRef: string; sha: string },
    failed: ReadonlyArray<FailedCheck>,
  ): Promise<{ fix: FixRecord; line: string }> {
    const names = failed.map((f) => f.name);
    const head = `PR #${record.number}: ${list(names)} failed on ${short(pr.sha)}.`;
    let fix = record.fix;
    if (fix && fix.sha !== pr.sha && !fix.pushed.includes(pr.sha)) {
      // Merging the base in, as Kado does to keep a PR current, carries
      // the fix over: a PR it gave up on stays given up on. Anyone else's
      // commit starts over.
      fix = (await this.mergesBaseInto(record, pr.sha, fix))
        ? { ...fix, sha: pr.sha, pushed: [...fix.pushed, pr.sha] }
        : undefined;
    }
    if (fix?.sha === pr.sha) {
      // Checks that failed after the ask are new work, not the old ask.
      const unseen = names.filter((n) => !fix?.checks?.includes(n));
      if (fix.state === "help" && unseen.length === 0) {
        return { fix, line: `${head} I asked for help.` };
      }
      if (fixRunning(fix)) {
        return {
          fix,
          line: `${head} Working on it (run ${fix.runs} of ${MAX_RUNS}).`,
        };
      }
      // Rerun: until a rerun job has failed, the failure is the old one.
      const rerunAt = fix.rerunAt ?? "";
      if (!failed.some((f) => (f.startedAt ?? "") > rerunAt)) {
        return { fix, line: `${head} Looks flaky, so I reran it.` };
      }
    }

    const runs = fix?.runs ?? 0;
    const base: FixRecord = {
      sha: pr.sha,
      state: "working",
      runs,
      reruns: fix?.sha === pr.sha ? fix.reruns : 0,
      pushed: fix?.pushed ?? [],
      checks: names,
    };
    if (runs >= MAX_RUNS) {
      const asked = await this.askForHelp(
        record,
        names,
        pr.sha,
        `I've made ${runs} attempts and the checks still fail.`,
      );
      return { fix: { ...base, state: "help" }, line: asked };
    }

    const task = await this.coordinator.getTask(record.taskId);
    const first = task
      ? await this.coordinator.getAssignment(task.assignmentIds[0])
      : undefined;
    if (!task || !first) {
      return { fix: base, line: `${head} I can't find the task behind it.` };
    }
    const repo = record.repository.split("/")[1];
    const checks = [];
    for (const check of failed) {
      let log: string | undefined;
      if (check.jobId) {
        try {
          log = excerpt(
            await this.app.requestText(
              record.installationId,
              `/repos/${record.repository}/actions/jobs/${check.jobId}/logs`,
              repo,
            ),
          );
        } catch (error) {
          this.log({
            msg: "kado.fix_log_unavailable",
            repository: record.repository,
            number: record.number,
            check: check.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      checks.push({ check, log });
    }
    const run = runs + 1;
    // A Jr Engineer's PR whose checks failed again after one fix: it
    // failed, and a Sr Engineer takes it over on the same branch.
    let takenOver = record.junior?.takenOver;
    if (record.junior && !takenOver && runs >= 1) {
      takenOver = {
        at: this.now(),
        reason: "its checks failed twice",
      };
      await this.coordinator.updatePullRequest(
        record.repository,
        record.number,
        { junior: { ...record.junior, takenOver } },
      );
      if (record.junior.local) {
        await this.coordinator
          .recordLocalOutcome(record.repository, {
            ok: false,
            reason: "checks failed twice on its PR",
            ref: `${record.repository}#${record.number}`,
          })
          .catch(() => undefined);
      }
    }
    const { assignmentId } = await this.coordinator.addAssignment(
      record.taskId,
      {
        source: {
          ...first.source,
          deliveryId: `fix:${record.repository}#${record.number}@${pr.sha}#${run}`,
          context: contextForPull(
            first.source,
            record.repository,
            record.installationId ??
              Number(first.source.context?.installationId),
            {
              pullNumber: record.number,
              headRef: pr.headRef,
              headSha: pr.sha,
              fixRun: run,
            },
          ),
          failedChecks: failed,
        },
        title: first.title,
        instructions: ((text: string) =>
          takenOver ? takeoverInstructions(text, takenOver.reason) : text)(
          fixInstructions({
            original: first.instructions,
            repository: record.repository,
            number: record.number,
            sha: pr.sha,
            checks,
            canRerun: base.reruns < MAX_RERUNS,
            flaky: await this.flaky(record.repository, names),
            description: await this.descriptionOf(record),
            ...(await this.history(record, pr.sha)),
          }),
        ),
        baseRef: pr.sha,
        repository: record.repository,
        workspace: [],
        ...(takenOver ? { seniorOnly: true, takeover: takenOver.reason } : {}),
      },
    );
    this.log({
      msg: "kado.fix_started",
      repository: record.repository,
      number: record.number,
      sha: pr.sha,
      run,
      assignmentId,
    });
    return {
      fix: { ...base, runs: run, assignmentId },
      line: `${head} ${
        takenOver && !record.junior?.takenOver
          ? `They failed twice on a Jr Engineer's work, so a Sr Engineer is taking it over (run ${run} of ${MAX_RUNS}).`
          : `Reading the logs to work out a fix (run ${run} of ${MAX_RUNS}).`
      }`,
    };
  }

  /**
   * The checks passed. After a rerun of the same commit, the agent was right
   * that it was a flake: remember it. After a help request, take the label
   * down.
   */
  public async onPassed(
    record: PullRequestRecord & { installationId: number },
    sha?: string,
  ) {
    const fix = record.fix;
    if (fix?.state === "rerun" && fix.sha === sha && this.memory) {
      const [owner, repo] = record.repository.split("/");
      for (const name of fix.checks ?? []) {
        await unlessUnsupported(
          () =>
            this.memory!.learn(owner, {
              kind: "flaky",
              repository: repo,
              subject: name,
              ref: `${record.repository}#${record.number}@${fix.sha}`,
            }),
          false,
        );
      }
    }
    if (fix?.state !== "help") return;
    const issue = await this.issueOf(record);
    if (!issue) return;
    await this.app
      .request(
        issue.installationId,
        "DELETE",
        `/repos/${issue.repository}/issues/${issue.number}/labels/${encodeURIComponent(HELP_LABEL)}`,
        undefined,
        issue.repository.split("/")[1],
      )
      .catch((error: unknown) => {
        if (!(error instanceof GitHubError && error.status === 404)) {
          throw error;
        }
      });
  }

  /**
   * A fix run finished: push its commit, rerun the failed jobs, or ask for
   * help, as it decided. `push` puts the run's changes on the PR's branch and
   * returns the new head, or undefined when the branch moved meanwhile.
   * Returns the status line, or undefined when there's nothing to do.
   */
  public async finish(
    assignment: AssignmentRecord,
    attempt: AttemptRecord | undefined,
    push: () => Promise<string | undefined>,
    /**
     * Gives the PR the run's `PR title:` line, saying why on the PR. Returns
     * the new title, or undefined when the run gave none or it was the same.
     */
    retitle?: (why?: string) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const c = assignment.source.context ?? {};
    const repository = `${String(c.owner)}/${String(c.repo)}`;
    const number = Number(c.pullNumber);
    const record = await this.coordinator.getPullRequest(repository, number);
    const fix = record?.fix;
    if (
      !record ||
      record.done ||
      fix?.assignmentId !== assignment.assignmentId
    ) {
      return undefined;
    }
    const installationId = Number(c.installationId);
    const failed = sourceConfig(assignment.source).failedChecks ?? [];
    const names = failed.map((f) => f.name);
    const sha = String(c.headSha);
    const { decision, reason } = decisionOf(attempt?.result?.summary ?? "");
    const save = (next: FixRecord) =>
      this.coordinator.updatePullRequest(repository, number, {
        fix: { ...next, handled: assignment.assignmentId },
      });
    if (fix.handled === assignment.assignmentId) return undefined;

    if (
      assignment.state === "succeeded" &&
      attempt?.changesRef &&
      decision === "fix"
    ) {
      const pushed = await push();
      if (!pushed) {
        await save(fix);
        return `PR #${number} changed while I worked on it, so I left my fix out; its new commit gets checked on its own.`;
      }
      await save({ ...fix, pushed: [...fix.pushed, pushed] });
      // Only when the title check failed: otherwise a person's title stays.
      if (names.some((n) => isTitleCheck(n))) await retitle?.(reason);
      // It needed a fix, so it wasn't a flake, whatever the notes said.
      if (this.memory) {
        for (const name of names) {
          await unlessUnsupported(
            () =>
              this.memory!.unlearn(String(c.owner), {
                kind: "flaky",
                repository: String(c.repo),
                subject: name,
              }),
            undefined,
          );
        }
      }
      return `Pushed a fix to PR #${number} as ${short(pushed)} (run ${fix.runs} of ${MAX_RUNS}); waiting for its checks.`;
    }

    // A title is all that was wrong: no commit, only a new title. Its check
    // runs again on the same commit. With any other failure still red, the
    // normal paths below decide instead.
    if (
      names.length > 0 &&
      names.every((n) => isTitleCheck(n)) &&
      assignment.state === "succeeded" &&
      !attempt?.changesRef &&
      decision === "fix" &&
      retitle
    ) {
      const title = await retitle(reason);
      if (title) {
        await save({ ...fix, rerunAt: this.now() });
        return `PR #${number}: I retitled it to \`${title}\` so it passes the title check; waiting for its checks.`;
      }
    }

    if (
      assignment.state === "succeeded" &&
      decision === "rerun" &&
      fix.reruns < MAX_RERUNS
    ) {
      const rerun = await this.rerun(installationId, repository, failed);
      if (rerun === "ok") {
        await save({
          ...fix,
          state: "rerun",
          reruns: fix.reruns + 1,
          rerunAt: this.now(),
        });
        return `PR #${number}: ${list(names)} looks flaky${reason ? ` (${reason})` : ""}, so I reran it.`;
      }
      const line = await this.askForHelp(
        { ...record, installationId },
        names,
        sha,
        rerun === "forbidden"
          ? `It looks flaky${reason ? ` (${reason})` : ""}, but I'm not allowed to rerun jobs: accept the App's Actions write permission for this organization.`
          : `It looks flaky${reason ? ` (${reason})` : ""}, but I couldn't rerun it.`,
      );
      await save({ ...fix, state: "help" });
      return line;
    }

    // Someone stopped it on purpose; they don't need asking.
    if (assignment.state === "canceled") {
      await save({ ...fix, state: "help" });
      return `PR #${number}: the run fixing ${list(names)} was canceled.`;
    }
    const why =
      assignment.state !== "succeeded"
        ? `My run to fix it didn't finish: ${assignment.reason ?? "it failed"}.`
        : decision === "rerun"
          ? `It was already rerun once and failed again, and I don't see a fix${reason ? ` (${reason})` : ""}.`
          : reason
            ? reason.charAt(0).toUpperCase() + reason.slice(1)
            : "I couldn't find a change that fixes it.";
    const line = await this.askForHelp(
      { ...record, installationId },
      names,
      sha,
      why,
    );
    await save({ ...fix, state: "help" });
    return line;
  }

  private async rerun(
    installationId: number,
    repository: string,
    failed: ReadonlyArray<FailedCheck>,
  ): Promise<"ok" | "forbidden" | "unavailable"> {
    const runs = [
      ...new Set(failed.flatMap((f) => (f.runId ? [f.runId] : []))),
    ];
    if (runs.length === 0) return "unavailable";
    for (const runId of runs) {
      try {
        await this.app.request(
          installationId,
          "POST",
          `/repos/${repository}/actions/runs/${runId}/rerun-failed-jobs`,
          {},
          repository.split("/")[1],
        );
      } catch (error) {
        if (error instanceof GitHubError && error.status === 403) {
          return "forbidden";
        }
        throw error;
      }
    }
    return "ok";
  }

  /**
   * Ask the person who started the work, on the issue, and label it so the
   * board shows who's waiting on whom. Returns the status line.
   */
  private async askForHelp(
    record: PullRequestRecord & { installationId: number },
    names: ReadonlyArray<string>,
    sha: string,
    why: string,
  ): Promise<string> {
    const line = `PR #${record.number}: ${list(names)} failed on ${short(sha)}, and I need a hand. ${why}`;
    const task = await this.coordinator.getTask(record.taskId);
    if (task && task.source.kind !== "github") {
      await this.replies?.askForHelp(
        task,
        `I need a hand with ${record.repository}#${record.number}: ${list(names)} failed on ${short(sha)}. ${why} Push a fix to the PR and I'll check it again, or take it from here.`,
      );
      this.log({
        msg: "kado.fix_needs_help",
        repository: record.repository,
        number: record.number,
        sha,
        surface: task.source.kind,
      });
      return line;
    }
    const issue = await this.issueOf(record);
    if (!issue) return line;
    const helper = await this.helperFor(record.repository, issue.requestedBy);
    const who = [issue.requestedBy, helper]
      .filter(Boolean)
      .map((login) => `@${login} `)
      .join("");
    const repo = issue.repository.split("/")[1];
    const path = `/repos/${issue.repository}/issues/${issue.number}`;
    const pull =
      issue.repository === record.repository
        ? `#${record.number}`
        : `${record.repository}#${record.number}`;
    await this.app.request(
      issue.installationId,
      "POST",
      `${path}/comments`,
      {
        body: [
          `${who}I need a hand with ${pull}: ${list(names)} failed on ${short(sha)}.`,
          "",
          why,
          "",
          `Push a fix to the PR and I'll check it again, or take it from here.`,
        ].join("\n"),
      },
      repo,
    );
    await this.app.request(
      issue.installationId,
      "POST",
      `${path}/labels`,
      { labels: [HELP_LABEL] },
      repo,
    );
    this.log({
      msg: "kado.fix_needs_help",
      repository: record.repository,
      number: record.number,
      sha,
      requestedBy: issue.requestedBy,
      helper,
    });
    return line;
  }

  /**
   * Who answers for this repository: whoever helped most recently, else its
   * most frequent reviewer. Never the person already being asked.
   */
  private async helperFor(
    repository: string,
    requestedBy?: string,
  ): Promise<string | undefined> {
    if (!this.memory) return undefined;
    const [owner, repo] = repository.split("/");
    const people = (await this.listNotes(owner)).filter(
      (n) =>
        n.source === "learned" &&
        n.kind === "person" &&
        n.status === "active" &&
        n.repository?.toLowerCase() === repo.toLowerCase() &&
        n.subject.toLowerCase() !== (requestedBy ?? "").toLowerCase(),
    );
    const ranked = [
      ...people
        .filter((n) => n.role === "helper")
        .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)),
      ...people
        .filter((n) => n.role === "reviewer")
        .sort((a, b) => b.count - a.count),
    ];
    const isMember = memberCheck(this.app);
    for (const note of ranked) {
      if (await isMember(owner, note.subject).catch(() => false)) {
        return note.subject;
      }
    }
    return undefined;
  }

  /** The PR's description now, or undefined when GitHub won't say. */
  private async descriptionOf(
    record: PullRequestRecord & { installationId: number },
  ): Promise<string | null | undefined> {
    return this.app
      .request<{ body?: string | null }>(
        record.installationId,
        "GET",
        `/repos/${record.repository}/pulls/${record.number}`,
        undefined,
        record.repository.split("/")[1],
      )
      .then((pull) => pull?.body)
      .catch(() => undefined);
  }

  /** The org's notes, or none when its provider can't answer: a down nest mustn't block a fix. */
  private async listNotes(owner: string) {
    try {
      return (await this.memory?.list(owner)) ?? [];
    } catch (error) {
      if (error instanceof MemoryUnavailable) return [];
      throw error;
    }
  }

  /** The PR's whole conversation and its branch's commits, for a fix run. */
  private async history(
    record: PullRequestRecord & { installationId: number },
    sha: string,
  ): Promise<{
    conversation: Array<ConversationEntry>;
    commits: Array<string>;
    base?: string;
  }> {
    const pull = await this.app
      .request<{ base?: { ref?: string } }>(
        record.installationId,
        "GET",
        `/repos/${record.repository}/pulls/${record.number}`,
        undefined,
        record.repository.split("/")[1],
      )
      .catch(() => undefined);
    const base = pull?.base?.ref;
    return {
      conversation: await fetchConversation(
        this.app,
        record.installationId,
        record.repository,
        record.number,
      ),
      commits: base
        ? await fetchBranchLog(
            this.app,
            record.installationId,
            record.repository,
            base,
            sha,
          )
        : [],
      ...(base ? { base } : {}),
    };
  }

  /** Failed checks the notes call flaky: learned from reruns, or an operator's. */
  private async flaky(
    repository: string,
    names: ReadonlyArray<string>,
  ): Promise<Array<{ name: string; why: string }>> {
    if (!this.memory) return [];
    const [owner, repo] = repository.split("/");
    const notes = (await this.listNotes(owner)).filter(
      (n) =>
        n.kind === "flaky" &&
        n.status === "active" &&
        (!n.repository || n.repository.toLowerCase() === repo.toLowerCase()),
    );
    return names.flatMap((name) => {
      const note = notes.find(
        (n) =>
          n.subject === name &&
          (n.source !== "learned" || n.count >= FLAKY_AFTER),
      );
      if (!note) return [];
      return [
        {
          name,
          why:
            note.source === "learned"
              ? `has failed and then passed on a rerun ${note.count} times`
              : `is flaky (${note.text})`,
        },
      ];
    });
  }

  /**
   * The issue the work started from. On a workspace PR it's in another
   * repository, maybe another org, from the PR.
   */
  private async issueOf(
    record: PullRequestRecord & { installationId: number },
  ): Promise<
    | {
        number: number;
        repository: string;
        installationId: number;
        requestedBy?: string;
      }
    | undefined
  > {
    const c = (await this.coordinator.getTask(record.taskId))?.source.context;
    if (!c?.issueNumber) return undefined;
    return {
      number: Number(c.issueNumber),
      repository:
        c.owner && c.repo
          ? `${String(c.owner)}/${String(c.repo)}`
          : record.repository,
      installationId: c.installationId
        ? Number(c.installationId)
        : record.installationId,
      requestedBy: c.requestedBy ? String(c.requestedBy) : undefined,
    };
  }
}
