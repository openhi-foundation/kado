import type { AssistantContext, Tool } from "../../assistant";
import { Refused } from "../../assistant";
import type { AssistantGitHub } from "../../github";
import { parseRef } from "../../github";
import type { CheckinInput, CheckinServices } from "../input";
import { str, object, logins, loginNames } from "../input";

export const requestReview = (services: CheckinServices): Tool => ({
  spec: {
    name: "request_review",
    description:
      "Ask people to review a PR. On your own initiative, only Kado's own PRs; when someone asks, any PR they can write to. Pick people who can approve it: the repository's code owners (repository_facts lists them), its usual reviewers, and what kado-notes says.",
    inputSchema: object(
      {
        pull: str("owner/repo#number"),
        reviewers: logins("GitHub logins with write access"),
      },
      ["pull", "reviewers"],
    ),
  },
  run: run.bind(null, services),
});

// Kado's own PR goes to review only with its base's latest
// commits in and nothing conflicting; the PR sweep merges the base.
const requireCurrentBase = async (
  github: AssistantGitHub,
  item: ReturnType<typeof parseRef>,
  ref: string,
) => {
  const pull = await github.issueRequest<{
    mergeable_state?: string;
    base: { ref: string };
    head: { sha: string };
  }>(item.owner, item.repo, "GET", `/pulls/${item.number}`);

  if (pull.mergeable_state === "dirty") {
    throw new Refused(
      `${ref} conflicts with its base branch; Kado resolves that before review`,
    );
  }

  const compare = await github.issueRequest<{ behind_by?: number }>(
    item.owner,
    item.repo,
    "GET",
    `/compare/${encodeURIComponent(pull.base.ref)}...${pull.head.sha}`,
  );

  if ((compare.behind_by ?? 0) > 0) {
    throw new Refused(
      `${ref} is behind its base branch; Kado merges the base in before review`,
    );
  }
};

const reviewAccess = async (
  { github, coordinator }: CheckinServices,
  ref: string,
  c: AssistantContext,
) => {
  const item = parseRef(ref);
  github.visibleOwner(c.owners, item.owner);
  const repository = `${item.owner}/${item.repo}`;
  // Kado's own PRs it may send for review itself; anyone else's only
  // when someone who can write there asks.
  const kados = await coordinator.getPullRequest(repository, item.number);

  if (!kados) {
    if (c.checkin || !c.login) {
      throw new Refused(`${ref} isn't one of Kado's PRs`);
    }

    await github.requireRole(repository, c.login, "write");
  } else {
    await requireCurrentBase(github, item, ref);
  }

  return { item, repository };
};

const run = async (
  services: CheckinServices,
  input: CheckinInput,
  c: AssistantContext,
) => {
  const { github, coordinator } = services;
  const ref = String(input.pull);
  const reviewers = loginNames.parse(input.reviewers ?? []).filter(Boolean);

  if (!reviewers.length) {
    throw new Refused("name the reviewers");
  }

  const { item, repository } = await reviewAccess(services, ref, c);

  for (const login of reviewers) {
    await github.requireRole(repository, login, "write");
  }

  await github.issueRequest(
    item.owner,
    item.repo,
    "POST",
    `/pulls/${item.number}/requested_reviewers`,
    { reviewers },
  );
  await coordinator.checkins.noteAction(
    ref,
    "request_review",
    reviewers.join(", "),
  );

  return { requested: reviewers, on: ref };
};
