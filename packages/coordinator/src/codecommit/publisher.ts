import type { FileChange } from "@kado/protocol";
import { isValidName } from "./checkout";
import { assertValidRegion } from "./connector";
import { toCommitFiles, type CodeCommitClient } from "./client";

export interface CodeCommitChange {
  readonly repositoryName: string;
  readonly defaultBranch: string;
  /** The branch the PR comes from; the same name on a retry. */
  readonly branch: string;
  readonly title: string;
  readonly description: string;
  readonly message: string;
  /** Unique to this attempt; recorded as a trailer so a retry is idempotent. */
  readonly attemptId: string;
  readonly files: ReadonlyArray<FileChange>;
}

export interface CodeCommitPullRequest {
  readonly pullRequestId: string;
  readonly url: string;
  readonly commitId?: string;
}

/**
 * Publishes a run's changes as a branch and PR on CodeCommit. Only the
 * coordinator holds the client; a worker uploads its changes and never
 * pushes. Safe to retry: an existing branch, its commit and the open PR are reused.
 */
/** Every branch Kado publishes lives under this prefix. */
export const BRANCH_PREFIX = "kado/";

const isValidBranch = (branch: string) =>
  branch.startsWith(BRANCH_PREFIX) &&
  branch.length <= 200 &&
  /^[\w./-]+$/.test(branch) &&
  !branch.includes("..") &&
  !branch.endsWith(".lock") &&
  // No empty components (so no "//" or trailing "/") and none starting with ".".
  branch.split("/").every((part) => part !== "" && !part.startsWith("."));

/** The id of the last `Kado-Attempt:` trailer line in a commit message. */
const lastAttempt = (message: string): string | undefined => {
  const lines = message.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^Kado-Attempt: (.*)$/.exec(lines[i]!.trimEnd());
    if (m) return m[1];
  }
  return undefined;
};

const isNoChange = (error: unknown) =>
  error instanceof Error && error.name === "NoChangeException";

export class CodeCommitPublisher {
  public constructor(
    private readonly client: CodeCommitClient,
    private readonly region: string,
    /** The repositories this organization connected; nothing else is touched. */
    private readonly allowedRepositories: ReadonlyArray<string>,
  ) {
    assertValidRegion(region);
  }

  public async publish(
    change: CodeCommitChange,
  ): Promise<CodeCommitPullRequest> {
    const { repositoryName: repo, branch } = change;
    if (!isValidName(repo) || !this.allowedRepositories.includes(repo)) {
      throw new Error(`${repo} is not a connected CodeCommit repository`);
    }
    if (!isValidBranch(branch) || branch === change.defaultBranch) {
      throw new Error(`refusing to publish to branch ${branch}`);
    }
    if (change.files.length === 0) {
      throw new Error("a change needs at least one file");
    }
    if (!change.attemptId) throw new Error("a change needs an attemptId");
    const trailer = `Kado-Attempt: ${change.attemptId}`;
    const message = `${change.message}\n\n${trailer}`;
    const base = await this.client.getBranch(repo, change.defaultBranch);
    if (!base) {
      throw new Error(`${repo} has no branch ${change.defaultBranch}`);
    }
    let head = (await this.client.getBranch(repo, branch))?.commitId;
    if (!head) {
      await this.client.createBranch(repo, branch, base.commitId);
      head = base.commitId;
    }
    // Idempotent by attempt: the change has landed when the branch head
    // carries this attempt's trailer. Otherwise commit on top of the head,
    // so a failed commit or a follow-up run on the same branch is never
    // dropped, even with an identical message.
    let commitId: string | undefined;
    const landed =
      head !== base.commitId &&
      lastAttempt((await this.client.getCommit(repo, head)).message) ===
        change.attemptId;
    if (!landed) {
      const { putFiles, deleteFiles } = toCommitFiles(change.files);
      try {
        commitId = (
          await this.client.createCommit({
            repositoryName: repo,
            branchName: branch,
            parentCommitId: head,
            commitMessage: message,
            putFiles,
            deleteFiles,
          })
        ).commitId;
      } catch (error) {
        // A retry whose first attempt landed unseen has nothing left to
        // commit; with nothing on the branch yet there is no PR to open.
        if (!isNoChange(error) || head === base.commitId) throw error;
      }
    }
    const existing = await this.client.findOpenPullRequest(repo, branch);
    if (existing && existing.destinationReference !== change.defaultBranch) {
      throw new Error(
        `open PR ${existing.pullRequestId} from ${branch} targets ${existing.destinationReference}, not ${change.defaultBranch}`,
      );
    }
    const { pullRequestId } =
      existing ??
      (await this.client.createPullRequest({
        repositoryName: repo,
        title: change.title,
        description: change.description,
        sourceReference: branch,
        destinationReference: change.defaultBranch,
      }));
    return {
      pullRequestId,
      url: `https://${this.region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repo)}/pull-requests/${pullRequestId}`,
      ...(commitId ? { commitId } : {}),
    };
  }
}
