import { parseRef, type AssistantGitHub } from "./github";

/** What can stand between a PR and a merge GitHub would accept. */
export type BlockerKind =
  | "draft"
  | "review_missing"
  | "changes_requested"
  | "checks_failing"
  | "checks_running"
  | "behind"
  | "conflicting"
  | "unresolved_threads"
  | "dependency"
  | "blocked"
  | "unknown";

export interface Blocker {
  readonly kind: BlockerKind;
  readonly detail: string;
  /** For a dependency: the PR it waits on. */
  readonly pull?: string;
  readonly link?: string;
}

export interface Readiness {
  readonly pull: string;
  readonly link: string;
  readonly state: "open" | "merged" | "closed";
  readonly author?: string;
  readonly ready: boolean;
  readonly blockers: Array<Blocker>;
  /** Facts the fixes need. */
  readonly facts: {
    readonly draft: boolean;
    readonly nodeId?: string;
    readonly headSha: string;
    readonly requestedReviewers: Array<string>;
    readonly reviewed: boolean;
    /** An APPROVED review stands and no change request is outstanding. */
    readonly approved: boolean;
    /** Failed GitHub Actions runs that haven't been retried yet. */
    readonly flaky: boolean;
  };
}

/** How far a chain of "depends on" PRs is followed. */
const MAX_DEPTH = 3;

const DEPENDS =
  /\b(?:depends on|blocked by|requires|waiting on|waits on|after)\s*:?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+)|#(\d+))/gi;

/** The line Kado adds to each PR of a multi-repository change. */
const SIBLINGS = /^Part of one change across\s+(.+)$/im;
const REF = /([\w.-]+\/[\w.-]+)#(\d+)/g;

/**
 * The PRs a PR's description says it depends on, as owner/repo#number. The
 * other PRs of the same change (Kado's "Part of one change across" line)
 * count when a sentence says to merge one first and names it or its repo.
 */
export const dependenciesOf = (body: string, repository: string) => {
  const found = new Set<string>();
  const siblings = SIBLINGS.exec(body);
  if (siblings) {
    const sentences = body
      .replace(SIBLINGS, "")
      .split(/(?<=[.!?])\s+|\n+/)
      .filter((s) => /\bmerge\b/i.test(s) && /\bfirst\b/i.test(s));
    for (const m of siblings[1].matchAll(REF)) {
      const repoName = m[1].split("/")[1].toLowerCase();
      const named = sentences.some(
        (s) =>
          s.includes(`${m[1]}#${m[2]}`) ||
          s.toLowerCase().includes(m[1].toLowerCase()) ||
          new RegExp(
            `\\b${repoName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
            "i",
          ).test(s),
      );
      if (named) found.add(`${m[1]}#${m[2]}`);
    }
  }
  for (const m of body.matchAll(DEPENDS)) {
    const ref = m[1]
      ? `${m[1]}#${m[2]}`
      : m[3]
        ? `${m[3]}#${m[4]}`
        : `${repository}#${m[5]}`;
    found.add(ref);
  }
  return [...found];
};

const THREADS = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewDecision
      reviewThreads(first: 100) { nodes { isResolved isOutdated } }
    }
  }
}`;

/**
 * Whether GitHub would merge a PR right now, and each thing in the way:
 * draft, reviews, checks, being behind or conflicting, unresolved threads,
 * and PRs it depends on (in any repository of the workspace) that aren't
 * merged. A PR is ready only when nothing is in the way and GitHub itself
 * calls it clean.
 */
export const mergeReadiness = async (
  github: AssistantGitHub,
  ref: string,
  owners: ReadonlyArray<string>,
  seen: Set<string> = new Set(),
  depth = 0,
): Promise<Readiness> => {
  const { owner, repo, number } = parseRef(ref);
  const name = `${owner}/${repo}#${number}`;
  seen.add(name.toLowerCase());
  const get = <T>(path: string) =>
    github.issueRequest(owner, repo, "GET", path) as Promise<T>;
  const pr = await get<{
    state: string;
    merged?: boolean;
    draft?: boolean;
    node_id?: string;
    body?: string | null;
    html_url: string;
    mergeable_state?: string;
    user?: { login: string } | null;
    base: { ref: string };
    head: { sha: string };
    requested_reviewers?: Array<{ login: string }>;
  }>(`/pulls/${number}`);
  const link = pr.html_url;
  const requestedReviewers = (pr.requested_reviewers ?? []).map((r) => r.login);
  const base = {
    pull: name,
    link,
    ...(pr.user ? { author: pr.user.login } : {}),
  };
  const facts = {
    draft: Boolean(pr.draft),
    ...(pr.node_id ? { nodeId: pr.node_id } : {}),
    headSha: pr.head.sha,
    requestedReviewers,
    reviewed: false,
    approved: false,
    flaky: false,
  };
  if (pr.merged) {
    return { ...base, state: "merged", ready: false, blockers: [], facts };
  }
  if (pr.state !== "open") {
    return {
      ...base,
      state: "closed",
      ready: false,
      blockers: [{ kind: "blocked", detail: "it's closed without merging" }],
      facts,
    };
  }

  const blockers: Array<Blocker> = [];
  if (pr.draft) blockers.push({ kind: "draft", detail: "it's a draft" });

  // Reviews: the decision GitHub reaches from the repository's rules.
  const reviews = await get<
    Array<{ user?: { login: string } | null; state: string }>
  >(`/pulls/${number}/reviews?per_page=100`);
  const latest = new Map<string, string>();
  for (const r of reviews) {
    if (!r.user || r.state === "PENDING" || r.state === "COMMENTED") continue;
    latest.set(r.user.login, r.state);
  }
  const reviewed = [...latest.values()].some(
    (s) => s === "APPROVED" || s === "CHANGES_REQUESTED",
  );
  const approved =
    [...latest.values()].includes("APPROVED") &&
    ![...latest.values()].includes("CHANGES_REQUESTED");
  let decision: string | null | undefined;
  let threads = 0;
  try {
    const data = await github.ownerGraphql<{
      repository?: {
        pullRequest?: {
          reviewDecision?: string | null;
          reviewThreads?: {
            nodes?: Array<{ isResolved: boolean; isOutdated?: boolean }>;
          };
        };
      };
    }>(owner, THREADS, { owner, repo, number });
    const found = data.repository?.pullRequest;
    decision = found?.reviewDecision;
    threads = (found?.reviewThreads?.nodes ?? []).filter(
      (t) => !t.isResolved,
    ).length;
  } catch {
    // Without GraphQL, fall back to the reviews themselves.
    decision = [...latest.values()].includes("CHANGES_REQUESTED")
      ? "CHANGES_REQUESTED"
      : undefined;
  }
  if (decision === "CHANGES_REQUESTED") {
    const who = [...latest].filter(([, s]) => s === "CHANGES_REQUESTED");
    blockers.push({
      kind: "changes_requested",
      detail: `changes requested by ${who.map(([l]) => l).join(", ")} and not re-approved`,
    });
  } else if (decision === "REVIEW_REQUIRED") {
    blockers.push({
      kind: "review_missing",
      detail: requestedReviewers.length
        ? `needs a review from ${requestedReviewers.join(", ")}`
        : "needs a review and nobody is asked yet",
    });
  }
  if (threads) {
    blockers.push({
      kind: "unresolved_threads",
      detail: `${threads} unresolved review thread${threads === 1 ? "" : "s"}`,
    });
  }

  // Checks on the latest commit.
  const { check_runs: runs = [] } = await get<{
    check_runs?: Array<{
      name: string;
      status: string;
      conclusion: string | null;
    }>;
  }>(`/commits/${pr.head.sha}/check-runs?per_page=100`);
  const failing = runs.filter((r) =>
    [
      "failure",
      "cancelled",
      "timed_out",
      "startup_failure",
      "action_required",
    ].includes(r.conclusion ?? ""),
  );
  const running = runs.filter((r) => r.status !== "completed");
  if (failing.length) {
    blockers.push({
      kind: "checks_failing",
      detail: `failing: ${failing.map((r) => r.name).join(", ")}`,
    });
  }
  if (running.length) {
    blockers.push({
      kind: "checks_running",
      detail: `still running: ${running.map((r) => r.name).join(", ")}`,
    });
  }
  let flaky = false;
  if (failing.length) {
    // A first failure on GitHub Actions is worth one rerun; a second isn't flaky.
    const { workflow_runs: attempts = [] } = await get<{
      workflow_runs?: Array<{
        conclusion: string | null;
        run_attempt?: number;
      }>;
    }>(`/actions/runs?head_sha=${pr.head.sha}&per_page=50`).catch(() => ({
      workflow_runs: [],
    }));
    const failed = attempts.filter((r) =>
      ["failure", "timed_out", "cancelled", "startup_failure"].includes(
        r.conclusion ?? "",
      ),
    );
    flaky = failed.length > 0 && failed.every((r) => (r.run_attempt ?? 1) < 2);
  }

  // Against its base.
  if (pr.mergeable_state === "dirty") {
    blockers.push({
      kind: "conflicting",
      detail: "it conflicts with its base branch",
    });
  } else {
    const compare = await get<{ behind_by?: number }>(
      `/compare/${encodeURIComponent(pr.base.ref)}...${pr.head.sha}`,
    ).catch(() => ({ behind_by: 0 }));
    if ((compare.behind_by ?? 0) > 0 || pr.mergeable_state === "behind") {
      blockers.push({
        kind: "behind",
        detail: `it's behind ${pr.base.ref} by ${compare.behind_by ?? "some"} commits`,
      });
    }
  }

  // PRs it depends on, in any repository of the workspace.
  if (depth < MAX_DEPTH) {
    for (const dep of dependenciesOf(pr.body ?? "", `${owner}/${repo}`)) {
      if (seen.has(dep.toLowerCase())) continue;
      const { owner: o } = parseRef(dep);
      if (!owners.some((w) => w.toLowerCase() === o.toLowerCase())) {
        blockers.push({
          kind: "dependency",
          pull: dep,
          detail: `depends on ${dep}, outside this workspace`,
          link: `https://github.com/${dep.replace("#", "/pull/")}`,
        });
        continue;
      }
      const found = await mergeReadiness(
        github,
        dep,
        owners,
        seen,
        depth + 1,
      ).catch(() => undefined);
      if (!found) {
        blockers.push({
          kind: "dependency",
          pull: dep,
          detail: `depends on ${dep}, which can't be read`,
          link: `https://github.com/${dep.replace("#", "/pull/")}`,
        });
      } else if (found.state !== "merged") {
        blockers.push({
          kind: "dependency",
          pull: dep,
          link: found.link,
          detail: `depends on ${dep}, which isn't merged${
            found.ready
              ? " (it is ready to merge)"
              : found.blockers.length
                ? ` (${found.blockers.map((b) => b.detail).join("; ")})`
                : ""
          }`,
        });
      }
    }
  }

  // GitHub has the last word: anything it still holds back is a blocker.
  const known = new Set(blockers.map((b) => b.kind));
  if (pr.mergeable_state === "unknown" || pr.mergeable_state === undefined) {
    blockers.push({
      kind: "unknown",
      detail: "GitHub is still working out whether it can merge",
    });
  } else if (
    !blockers.length &&
    pr.mergeable_state !== "clean" &&
    pr.mergeable_state !== "has_hooks"
  ) {
    blockers.push({
      kind: "blocked",
      detail: `GitHub says it can't merge yet (${pr.mergeable_state})`,
    });
  } else if (
    pr.mergeable_state === "blocked" &&
    ![...known].some((k) => k !== "dependency")
  ) {
    blockers.push({
      kind: "blocked",
      detail: "required checks or reviews haven't passed",
    });
  }

  return {
    ...base,
    state: "open",
    ready: blockers.length === 0,
    blockers,
    facts: { ...facts, reviewed, approved, flaky },
  };
};

/**
 * Whether a line asks someone to merge, or says a PR is ready to: only a
 * PR that merge_readiness calls ready may be put that way.
 */
export const asksToMerge = (text: string) =>
  /\b(ready (?:to|for) merg|can you merge|could you merge|please merge|push\b.{0,40}\bthrough|merge (?:it|this|them)\b|needs? (?:a|your) merge)/i.test(
    text,
  );
