import { GitHubError, type GitHubApp } from "./app";

/**
 * Where a PR stands against the tip of its base branch:
 * - "current": it has every base commit;
 * - "updating": it was behind and GitHub is merging the base in now;
 * - "conflicts": it is behind and the base can't merge in cleanly.
 */
export type BaseSync =
  | { readonly state: "current" }
  | { readonly state: "updating" }
  | { readonly state: "conflicts"; readonly baseSha: string };

/**
 * Bring a PR up to date with its base branch, as a person would before
 * asking for review: merge the base's latest commits in when that merges
 * cleanly, and say so when it doesn't. GitHub's own `mergeable` only flags
 * conflicts, so a PR that is merely behind would otherwise be reviewed,
 * fixed and followed up on against an old base.
 */
export const syncWithBase = async (
  app: GitHubApp,
  installationId: number,
  repository: string,
  pr: { number: number; baseRef: string; headSha: string },
): Promise<BaseSync> => {
  const repo = repository.split("/")[1];
  const call = <T>(method: string, path: string, body?: unknown) =>
    app.request<T>(
      installationId,
      method,
      `/repos/${repository}${path}`,
      body,
      repo,
    );
  const branch = await call<{ commit: { sha: string } }>(
    "GET",
    `/branches/${encodeURIComponent(pr.baseRef)}`,
  );
  const baseSha = branch.commit.sha;
  const compare = await call<{ behind_by: number }>(
    "GET",
    `/compare/${baseSha}...${pr.headSha}`,
  );
  if (compare.behind_by === 0) return { state: "current" };
  try {
    await call("PUT", `/pulls/${pr.number}/update-branch`, {
      expected_head_sha: pr.headSha,
    });
    return { state: "updating" };
  } catch (error) {
    // 422: the base doesn't merge in cleanly, or the head just moved.
    if (error instanceof GitHubError && error.status === 422) {
      return { state: "conflicts", baseSha };
    }
    throw error;
  }
};

/** Whether the repository runs a merge queue on `branch`. */
export const hasMergeQueue = async (
  app: GitHubApp,
  installationId: number,
  repository: string,
  branch: string,
): Promise<boolean> => {
  const [owner, name] = repository.split("/");
  const data = await app.graphql<{
    repository: { mergeQueue: { id: string } | null } | null;
  }>(
    installationId,
    `query($owner: String!, $name: String!, $branch: String!) {
      repository(owner: $owner, name: $name) {
        mergeQueue(branch: $branch) { id }
      }
    }`,
    { owner, name, branch },
  );
  return Boolean(data.repository?.mergeQueue);
};

/**
 * Whether a PR's branch should take the base in now. Being behind is not
 * enough, and each merge to the base would otherwise rebuild every open PR
 * for nothing. It does when a required check failed and its log names a
 * file the base changed since the PR branched, so the failure looks like
 * it comes from the base. Never in a repository with a merge queue, which
 * tests the PR against the base itself.
 */
export const failureFromBase = async (
  app: GitHubApp,
  installationId: number,
  repository: string,
  pr: { baseRef: string; headSha: string },
  failed: ReadonlyArray<{ jobId?: number }>,
): Promise<boolean> => {
  const jobs = failed.flatMap((f) => (f.jobId ? [f.jobId] : []));
  if (jobs.length === 0) return false;
  const repo = repository.split("/")[1];
  if (await hasMergeQueue(app, installationId, repository, pr.baseRef)) {
    return false;
  }
  const compare = await app.request<{
    behind_by: number;
    files?: Array<{ filename: string }>;
  }>(
    installationId,
    "GET",
    `/repos/${repository}/compare/${pr.headSha}...${encodeURIComponent(pr.baseRef)}`,
    undefined,
    repo,
  );
  const changed = (compare.files ?? []).map((f) => f.filename);
  if (compare.behind_by === 0 || changed.length === 0) return false;
  for (const job of jobs) {
    const log = await app
      .requestText(
        installationId,
        `/repos/${repository}/actions/jobs/${job}/logs`,
        repo,
      )
      .catch(() => "");
    if (changed.some((file) => log.includes(file))) return true;
  }
  return false;
};
