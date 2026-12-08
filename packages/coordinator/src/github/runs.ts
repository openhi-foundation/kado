import { fenceUntrusted } from "@kado/protocol";
import type { SourceRef } from "../coordinator";

/**
 * A run on one of a task's PRs: the first run's context, moved to the PR's
 * own repository when it's one of the workspace's others. That repository
 * has no issue of the task's, so the issue fields go.
 */
export const contextForPull = (
  source: SourceRef,
  repository: string,
  installationId: number,
  extra: Record<string, string | number>,
): Record<string, string | number> => {
  const c = source.context ?? {};
  const [owner, repo] = repository.split("/");
  const same =
    String(c.owner).toLowerCase() === owner.toLowerCase() &&
    String(c.repo).toLowerCase() === repo.toLowerCase();
  const { issueNumber: _n, issueNodeId: _i, conversation: _c, ...rest } = c;
  return {
    ...(same ? c : rest),
    owner,
    repo,
    installationId,
    ...extra,
  };
};

/**
 * For a run on a PR: other workspace repositories are there to read, since
 * only the PR's own repository's changes are pushed.
 */
export const onlyThisRepository = (repository: string): string =>
  `This run only changes \`${repository}\`, the PR's repository. Any other repositories in the workspace (see WORKSPACE.md) are there to read, such as code this one is built on or synced from; their notes say how to use them. Changes to them aren't kept.`;

/** The PR's description without the provenance Kado adds under it. */
export const describedAs = (body: string | null | undefined): string =>
  (body ?? "").split("<details><summary>Provenance</summary>")[0].trim();

/**
 * For a run on a PR: how to correct the PR's description, which otherwise
 * stays as the first run wrote it. The run sees the description it would
 * replace, so it can write a whole one rather than only the part it changed.
 */
export const prDescription = (current: string | null | undefined): string => {
  const text = describedAs(current);
  return [
    "If your change makes the PR's description wrong, end your final message with a `PR description:` line and the whole corrected description after it, written like the original. Kado replaces the PR's description with everything after that line, so write only the description there: no note about it before it, and no code fence around it. Kado replaces the PR's title too if you also give a `PR title:` line. Leave both out when the description still fits.",
    "",
    text
      ? fenceUntrusted(text, "the PR's current description")
      : "(The PR has no description yet.)",
  ].join("\n");
};
