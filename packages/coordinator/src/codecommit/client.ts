import type { FileChange } from "@kado/protocol";

/**
 * The CodeCommit calls Kado makes, named as the AWS API names them. The
 * host builds one from an IAM role the coordinator assumes; a worker is
 * never given it. Tests stand in for it.
 */
export interface CodeCommitClient {
  getRepository(
    repositoryName: string,
  ): Promise<{ cloneUrlHttp: string; defaultBranch?: string }>;
  /** The commit a branch points at; undefined when there is no such branch. */
  getBranch(
    repositoryName: string,
    branchName: string,
  ): Promise<{ commitId: string } | undefined>;
  /** A commit's message, so a retry can tell whether its change landed. */
  getCommit(
    repositoryName: string,
    commitId: string,
  ): Promise<{ message: string }>;
  createBranch(
    repositoryName: string,
    branchName: string,
    commitId: string,
  ): Promise<void>;
  /** One commit on a branch; returns the new commit's id. */
  createCommit(input: {
    repositoryName: string;
    branchName: string;
    parentCommitId: string;
    commitMessage: string;
    putFiles: ReadonlyArray<{
      filePath: string;
      fileMode: "NORMAL" | "EXECUTABLE" | "SYMLINK";
      fileContent: Buffer;
    }>;
    deleteFiles: ReadonlyArray<{ filePath: string }>;
  }): Promise<{ commitId: string }>;
  /** The open PR from a source branch, if there is one. */
  findOpenPullRequest(
    repositoryName: string,
    sourceBranch: string,
  ): Promise<
    { pullRequestId: string; destinationReference: string } | undefined
  >;
  createPullRequest(input: {
    repositoryName: string;
    title: string;
    description: string;
    sourceReference: string;
    destinationReference: string;
  }): Promise<{ pullRequestId: string }>;
}

const MODES = {
  "100644": "NORMAL",
  "100755": "EXECUTABLE",
  "120000": "SYMLINK",
} as const;

/** A run's file changes as CodeCommit's putFiles and deleteFiles. */
export const toCommitFiles = (files: ReadonlyArray<FileChange>) => {
  const putFiles: Array<{
    filePath: string;
    fileMode: "NORMAL" | "EXECUTABLE" | "SYMLINK";
    fileContent: Buffer;
  }> = [];
  const deleteFiles: Array<{ filePath: string }> = [];
  for (const file of files) {
    if ("deleted" in file) deleteFiles.push({ filePath: file.path });
    else {
      putFiles.push({
        filePath: file.path,
        fileMode: MODES[file.mode],
        fileContent: Buffer.from(file.contentBase64, "base64"),
      });
    }
  }
  return { putFiles, deleteFiles };
};
