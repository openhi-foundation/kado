import type { AssistantGitHub } from "../../github";
import { parseRef } from "../../github";
import type { BlockerKind, Readiness } from "../../readiness";
import type { CheckinServices } from "../input";

// REST can't change a PR's draft state; GraphQL can.
const TO_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

type PullFix = { target: string; r: Readiness; done: string[]; left: string[] };

const setReady = async (
  { github, coordinator }: CheckinServices,
  { target, r, done }: PullFix,
  kinds: Set<BlockerKind>,
) => {
  const { owner } = parseRef(target);

  const wontBlockReady = [...kinds].every((k) =>
    ["draft", "behind", "unknown"].includes(k),
  );

  if (kinds.has("draft") && wontBlockReady && r.facts.nodeId) {
    // Approved and green: the draft is the only thing left to clear.
    if (r.facts.approved) {
      await github.ownerGraphql(owner, TO_READY, {
        id: r.facts.nodeId,
      });
      done.push(`marked ${target} ready for review`);
      await coordinator.checkins.noteAction(
        target,
        "ready",
        "marked ready for review",
      );
    }
  }
};

const updateBranch = async (
  github: AssistantGitHub,
  { target, r, done, left }: PullFix,
) => {
  const { owner, repo, number } = parseRef(target);
  await github
    .issueRequest(owner, repo, "PUT", `/pulls/${number}/update-branch`, {
      expected_head_sha: r.facts.headSha,
    })
    .then(() => done.push(`brought ${target}'s branch up to date`))
    .catch(() => left.push(`${target} couldn't be brought up to date`));
};

const rerunFailed = async (
  github: AssistantGitHub,
  { target, r, done, left }: PullFix,
) => {
  const { owner, repo } = parseRef(target);

  const { workflow_runs: runs = [] } = await github.issueRequest<{
    workflow_runs?: Array<{
      id: number;
      name: string;
      conclusion: string | null;
    }>;
  }>(
    owner,
    repo,
    "GET",
    `/actions/runs?head_sha=${r.facts.headSha}&per_page=50`,
  );

  for (const run of runs.filter((x) =>
    ["failure", "timed_out", "cancelled", "startup_failure"].includes(
      x.conclusion ?? "",
    ),
  )) {
    await github
      .issueRequest(
        owner,
        repo,
        "POST",
        `/actions/runs/${run.id}/rerun-failed-jobs`,
      )
      .then(() => done.push(`reran ${run.name} on ${target}`))
      .catch(() => left.push(`${run.name} on ${target} wouldn't rerun`));
  }
};

const reviewMissing = (r: Readiness, kinds: Set<BlockerKind>) =>
  kinds.has("review_missing") &&
  !r.facts.requestedReviewers.length &&
  !r.facts.reviewed;

export const fixPull = async (services: CheckinServices, fix: PullFix) => {
  const { target, r, left } = fix;
  const kinds = new Set(r.blockers.map((b) => b.kind));
  await setReady(services, fix, kinds);

  if (kinds.has("behind")) {
    await updateBranch(services.github, fix);
  }

  if (kinds.has("checks_failing") && r.facts.flaky) {
    await rerunFailed(services.github, fix);
  }

  if (reviewMissing(r, kinds)) {
    left.push(`${target}: no reviewer is asked; use request_review`);
  }
};
